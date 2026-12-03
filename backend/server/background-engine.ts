import crypto from 'crypto';
import {
  buildAdaptiveIntelligenceProfile,
  computeCandidatePriority as computeQuantCandidatePriority,
  DEFAULT_CLASSIC_WEIGHTS,
} from '../../shared/cx-engine/analytics';
import { buildBtcContext, prepare, resolveModeConfig } from '../../shared/cx-engine/analyzer';
import { newTrade, step as btStep } from '../../shared/cx-engine/backtest';
import { TF_MS } from '../../shared/cx-engine/indicators';
import { evaluate, headline } from '../../shared/cx-engine/planner';
import {
  isLivePositionActive,
  type AdaptiveIntelligenceProfile,
  type BotSettings,
  type BtcContext,
  type Candle,
  type DerivData,
  type LiveTradingSettings,
  type ModeConfig,
  type OrderBookAnalysis,
  type SignalEvaluation,
  type SimulatedTrade,
  type SymbolMeta,
} from '../../shared/cx-engine/types';
import { fetchExchangeMarketContext } from './exchange-market-data';
import { binanceServer } from './binance-client';
import { liveEngine, type IsolatedLivePriceEntry } from './live-engine';
import { platformRepo } from './platform-repo';
import {
  computeEqualAllocationPlan,
  evaluateSmartProfitShieldExit,
  monitorPositionWithMarket,
  openPaperTrade,
  reconcilePositionIntrabar,
} from './portfolio-guard';
import { emitAlert } from './push-service';
import { repo, SYSTEM_WORKER_USER_ID, type WorkerLockLease } from './repository';
import { checkPaperOperationAllowed, getUserAccessState } from './subscription-service';

const RANK: Record<string, number> = { NONE: 0, WATCH: 1, GOOD: 2, STRONG: 3 };

export interface AutoCandidate {
  symbol: string;
  evaluation: SignalEvaluation;
  meta: Partial<SymbolMeta>;
  markPrice: number;
  feedTs?: number;
  priceSource?: string;
  vol24h?: number;
  spreadBps?: number;
  book?: OrderBookAnalysis | null;
  trigMs: number;
  priorityScore: number;
}

export function computeCandidatePriority(
  R: SignalEvaluation,
  symbol?: string,
  adaptiveProfile?: AdaptiveIntelligenceProfile | null
): number {
  if (adaptiveProfile && symbol) {
    return computeQuantCandidatePriority(R, symbol, adaptiveProfile);
  }
  const rr1 = Number(R.plan?.rr1 || 1);
  const earlyBonus = R.earlyEntry?.entryKind === 'EARLY_ENTRY' ? 4 : 0;
  const distPenalty = Number(R.earlyEntry?.distanceMovedPct || 0) * 3;
  return R.score + rr1 * 6 + earlyBonus - distPenalty;
}

export function rankAutoTradeCandidates<T extends { evaluation: SignalEvaluation; priorityScore?: number }>(
  candidates: T[]
): T[] {
  return [...candidates].sort((a, b) => {
    const pa = a.priorityScore ?? computeCandidatePriority(a.evaluation);
    const pb = b.priorityScore ?? computeCandidatePriority(b.evaluation);
    return pb - pa;
  });
}

export function isFreshExecutableSignal(params: {
  evaluation: SignalEvaluation;
  minTier: 'GOOD' | 'STRONG';
  nowMs: number;
  trigMs: number;
}): { eligible: boolean; reason?: string } {
  const { evaluation: R, minTier, nowMs, trigMs } = params;
  if (!R || !R.plan || !R.plan.ok || !R.dir) {
    return { eligible: false, reason: 'لا توجد خطة تنفيذ صالحة' };
  }
  if (RANK[R.tier] < RANK[minTier]) {
    return { eligible: false, reason: `مستوى الإشارة (${R.tier}) أقل من الحد المطلوب (${minTier})` };
  }
  if (R.earlyEntry && (!R.earlyEntry.stillValid || R.earlyEntry.entryStatus === 'CANCELLED')) {
    return { eligible: false, reason: 'الإشارة أصبحت ملغاة أو مُطاردة للسعر (Anti-FOMO)' };
  }
  if (nowMs - R.tClose > 2 * trigMs) {
    return { eligible: false, reason: 'إشارة قديمة متجاوزة للإطار الزمني الحالي' };
  }
  return { eligible: true };
}

export interface EngineStatusSnapshot {
  workerId: string;
  started: boolean;
  startedAt: string | null;
  runningCycle: boolean;
  lastHeartbeatAt: string | null;
  lastScanAt: string | null;
  lastSignalEvalAt: string | null;
  lastTradeExecAt: string | null;
  lastError: string | null;
  consecutiveErrors: number;
  cyclesCompleted: number;
  activeSignalsCount: number;
  monitoredSymbols: string[];
  latestMarkPrices: Record<string, { mark: number; index: number; funding: number; next: number }>;
  btcContext?: BtcContext | null;
}

export class BackgroundTradingEngine {
  private started = false;
  private runningCycle = false;
  private monitoringPositions = false;
  private metaCache: Record<string, SymbolMeta> = {};
  private metaLoadedAt = 0;
  private lastBarScanned: Record<string, number> = {};
  private lastModeScanned: Record<string, string> = {};
  private lastPosMonitorTs: Record<string, number> = {};
  private last1mCheckTs: Record<string, number> = {};
  private lastShieldCheckTs: Record<string, number> = {};
  private lastStatePersistAt: Record<string, number> = {};
  private notifiedSignalIds = new Set<string>();
  private notifiedSignalEvents = new Set<string>();
  private lastSignalReconcileTs: Record<string, number> = {};
  private lastLiveAccountSyncByUser: Record<string, number> = {};
  private lastErrorAlertAt = 0;
  private nextAllowedRunAt = 0;
  private readonly monitorLockKey = 'worker-monitor';
  private readonly scanLockKey = 'worker-scan';
  private readonly monitorLockTtlMs: number;
  private readonly scanLockTtlMs: number;
  private readonly renewIntervalMs: number;
  private activeMonitorLease: WorkerLockLease | null = null;
  private activeScanLease: WorkerLockLease | null = null;
  private monitorTimer: ReturnType<typeof setInterval> | null = null;
  private scanTimer: ReturnType<typeof setInterval> | null = null;
  private initMonitorTimer: ReturnType<typeof setTimeout> | null = null;
  private initScanTimer: ReturnType<typeof setTimeout> | null = null;

  public status: EngineStatusSnapshot;

  constructor(options?: {
    workerId?: string;
    monitorLockTtlMs?: number;
    scanLockTtlMs?: number;
    renewIntervalMs?: number;
  }) {
    this.monitorLockTtlMs = Math.max(250, options?.monitorLockTtlMs ?? 25_000);
    this.scanLockTtlMs = Math.max(250, options?.scanLockTtlMs ?? 45_000);
    this.renewIntervalMs = Math.max(100, options?.renewIntervalMs ?? 15_000);
    this.status = {
      workerId: options?.workerId || `worker-${crypto.randomUUID()}`,
      started: false,
      startedAt: null,
      runningCycle: false,
      lastHeartbeatAt: null,
      lastScanAt: null,
      lastSignalEvalAt: null,
      lastTradeExecAt: null,
      lastError: null,
      consecutiveErrors: 0,
      cyclesCompleted: 0,
      activeSignalsCount: 0,
      monitoredSymbols: [],
      latestMarkPrices: {},
      btcContext: null,
    };
  }

  ensureStarted() {
    if (
      this.started ||
      process.env.NEXT_PHASE === 'phase-production-build' ||
      process.env.npm_lifecycle_event === 'build'
    ) {
      return;
    }
    if (repo.isDistributedLockRequired() && !repo.hasDistributedLockBackend()) {
      const msg = 'بيئة الإنتاج تتطلب توفر Supabase Service Role لتشغيل القفل الموزع قبل بدء العامل الخلفي (Fail-Closed).';
      this.status.lastError = msg;
      repo
        .appendEngineLog({
          userId: SYSTEM_WORKER_USER_ID,
          level: 'ERROR',
          category: 'WORKER',
          symbol: null,
          message: msg,
          details: { workerId: this.status.workerId },
        })
        .catch(() => undefined);
      return;
    }

    this.started = true;
    this.status.started = true;
    this.status.startedAt = this.status.startedAt || new Date().toISOString();

    // Crash/Restart recovery log
    repo
      .appendEngineLog({
        userId: SYSTEM_WORKER_USER_ID,
        level: 'INFO',
        category: 'WORKER',
        symbol: null,
        message: 'تشغيل محرك المراقبة والتداول الخلفي واستعادة الحالة من قاعدة البيانات.',
        details: { workerId: this.status.workerId },
      })
      .catch(() => undefined);

    const bunMain = String((globalThis as { Bun?: { main?: string } }).Bun?.main || '');
    const isTestRunner =
      process.env.NODE_ENV === 'test' ||
      process.env.BUN_ENV === 'test' ||
      process.env.VITEST === 'true' ||
      process.env.JEST_WORKER_ID !== undefined ||
      process.env.npm_lifecycle_event === 'test' ||
      /\.test\.[cm]?[jt]sx?$/i.test(bunMain) ||
      process.argv.some((a) => /(?:^|[\\/])test$|\.test\.[cm]?[jt]sx?$/i.test(String(a)));
    if (isTestRunner) {
      return;
    }

    this.monitorTimer = setInterval(() => {
      this.monitorLoop().catch((e) => console.error('[bg-engine] monitorLoop:', e));
    }, 5000);

    this.scanTimer = setInterval(() => {
      this.scanLoop(false).catch((e) => console.error('[bg-engine] scanLoop:', e));
    }, 20_000);

    this.initMonitorTimer = setTimeout(() => {
      this.monitorLoop().catch(() => undefined);
    }, 1500);

    this.initScanTimer = setTimeout(() => {
      this.scanLoop(false).catch(() => undefined);
    }, 4000);
  }

  private async ensureMeta() {
    if (Object.keys(this.metaCache).length && Date.now() - this.metaLoadedAt < 3600_000) {
      return this.metaCache;
    }
    await binanceServer.syncTime();
    this.metaCache = await binanceServer.exchangeInfo();
    this.metaLoadedAt = Date.now();
    return this.metaCache;
  }

  private async persistHeartbeat(userId: string, force = false) {
    const now = Date.now();
    if (!force && now - (this.lastStatePersistAt[userId] || 0) < 12_000) return;
    this.lastStatePersistAt[userId] = now;
    try {
      const [settings, trades] = await Promise.all([
        repo.getBotSettings(userId),
        repo.getTrades(userId),
      ]);
      const openPositionsCount = trades.filter((t) => t.status === 'OPEN').length;
      const pendingOrdersCount = trades.filter((t) => t.status === 'PENDING').length;
      const todayPrefix = new Date().toISOString().slice(0, 10);
      const tradesToday = trades.filter((t) => t.openedAt.startsWith(todayPrefix)).length;
      const startedMs = this.status.startedAt ? new Date(this.status.startedAt).getTime() : now;

      await repo.saveEngineState({
        userId,
        workerId: this.status.workerId,
        workerStatus: this.status.started ? (this.status.consecutiveErrors >= 5 ? 'ERROR' : 'RUNNING') : 'STOPPED',
        executionMode: settings.autoTradeEnabled && settings.executionMode !== 'MANUAL' ? 'AUTO' : 'MANUAL',
        workerConnected: this.status.started,
        supabaseConnected: repo.isSupabaseConfigured(),
        lastHeartbeatAt: this.status.lastHeartbeatAt || new Date().toISOString(),
        lastScanAt: this.status.lastScanAt,
        lastSignalEvalAt: this.status.lastSignalEvalAt,
        lastTradeExecAt: this.status.lastTradeExecAt,
        startedAt: this.status.startedAt,
        uptimeSec: Math.max(0, Math.floor((now - startedMs) / 1000)),
        symbolsScanned: this.status.monitoredSymbols.length,
        activeSignalsCount: this.status.activeSignalsCount,
        openPositionsCount,
        pendingOrdersCount,
        tradesToday,
        cyclesCompleted: this.status.cyclesCompleted,
        lastError: this.status.lastError,
        consecutiveErrors: this.status.consecutiveErrors,
        paperTradingStatus: settings.emergencyStopped
          ? 'متوقف طارئاً'
          : settings.autoTradeEnabled
            ? 'آلي نشط (Paper Trading)'
            : 'يدوي + حماية المراكز المفتوحة',
        updatedAt: new Date().toISOString(),
      });
    } catch {
      // ignore transient state persistence error
    }
  }

  async monitorLoop() {
    if (this.monitoringPositions) return;
    if (Date.now() < this.nextAllowedRunAt) return;
    this.monitoringPositions = true;
    let lease: WorkerLockLease | null = null;
    let leaseLost = false;
    let renewTimer: ReturnType<typeof setInterval> | null = null;
    let renewInFlight: Promise<boolean> | null = null;

    const verifyMonitorLease = async (stage: string, forceRenew = false): Promise<boolean> => {
      if (!lease || leaseLost) return false;
      if (!forceRenew && Date.now() < lease.expiresAtMs - Math.floor(this.monitorLockTtlMs / 2)) {
        return true;
      }
      if (renewInFlight) {
        const res = await renewInFlight;
        if (!res) leaseLost = true;
        return res;
      }
      renewInFlight = (async () => {
        try {
          const ok = await repo.renewWorkerLock(
            this.monitorLockKey,
            lease!.ownerId,
            this.monitorLockTtlMs,
            lease!.fencingToken
          );
          if (!ok) {
            leaseLost = true;
            await repo
              .appendEngineLog({
                userId: SYSTEM_WORKER_USER_ID,
                level: 'ERROR',
                category: 'WORKER',
                symbol: null,
                message: `فقدان قفل المراقبة (${stage}) — إيقاف دورة monitorLoop فوراً.`,
                details: { workerId: this.status.workerId, fencingToken: lease!.fencingToken },
              })
              .catch(() => undefined);
            return false;
          }
          lease!.expiresAtMs = Date.now() + this.monitorLockTtlMs;
          return true;
        } catch {
          leaseLost = true;
          return false;
        } finally {
          renewInFlight = null;
        }
      })();
      return renewInFlight;
    };

    try {
      lease = await repo.acquireWorkerLease(
        this.monitorLockKey,
        this.status.workerId,
        this.monitorLockTtlMs
      );
      if (!lease) {
        const lockFail = repo.getLastDistributedLockFailure();
        if (lockFail?.missingRpc) {
          this.nextAllowedRunAt = Date.now() + 120_000;
          this.status.lastError =
            'دوال القفل الموزع غير مثبتة في Supabase (cx_acquire_worker_lock) — نفّذ supabase/schema.sql في SQL Editor ثم أعد المحاولة.';
        }
        return;
      }
      this.activeMonitorLease = lease;

      const monitorRenewEvery = Math.max(100, Math.min(this.renewIntervalMs, Math.floor(this.monitorLockTtlMs / 3)));
      renewTimer = setInterval(() => {
        verifyMonitorLease('monitor_interval', true).catch(() => {
          leaseLost = true;
        });
      }, monitorRenewEvery);

      const userIds = await repo.getAllActiveAutoUsers();
      const [liveUserList, subscribedUsers, pushUserIds] = await Promise.all([
        platformRepo.listAllLiveAutoUsers().catch(() => [] as string[]),
        platformRepo.listActiveSubscribedUserIds().catch(() => [] as string[]),
        repo.listPushSubscribedUserIds().catch(() => [] as string[]),
      ]);
      for (const uid of [...liveUserList, ...subscribedUsers, ...pushUserIds]) {
        if (uid && uid !== SYSTEM_WORKER_USER_ID && !userIds.includes(uid)) {
          userIds.push(uid);
        }
      }

      let anyOpen = false;
      let anyActiveSignal = false;
      const openByUser: Record<string, Awaited<ReturnType<typeof repo.getTrades>>> = {};
      const activeSignalsByUser: Record<string, any[]> = {};
      for (const uid of userIds) {
        if (leaseLost) return;
        const [trades, sigs] = await Promise.all([
          repo.getTrades(uid),
          repo.getSignals(uid, 120).catch(() => []),
        ]);
        const live = trades.filter((t) => t.status === 'OPEN' || t.status === 'PENDING');
        const actSigs = sigs.filter((s: any) => s && (s.status === 'OPEN' || s.status === 'PENDING'));
        openByUser[uid] = live;
        activeSignalsByUser[uid] = actSigs;
        if (live.length > 0) anyOpen = true;
        if (actSigs.length > 0) anyActiveSignal = true;
      }

      if (leaseLost) return;

      const [pm, tk] =
        anyOpen || anyActiveSignal
          ? await Promise.all([binanceServer.premium(), binanceServer.tickers()])
          : [{}, {}];

      if (leaseLost) return;

      if (anyOpen) {
        this.status.latestMarkPrices = pm;
      }
      this.status.lastHeartbeatAt = new Date().toISOString();
      this.status.consecutiveErrors = 0;
      this.status.lastError = null;
      this.nextAllowedRunAt = 0;

      const now = Date.now();
      for (const uid of userIds) {
        if (!(await verifyMonitorLease('monitor_paper_user'))) return;
        const userCfg = openByUser[uid].length ? await repo.getBotSettings(uid) : null;
        for (const pos of openByUser[uid]) {
          if (!(await verifyMonitorLease('monitor_paper_pos'))) return;
          const pInfo = pm[pos.symbol];
          const tInfo = tk[pos.symbol];
          if (!pInfo && !tInfo) continue;

          const liveMark = pInfo?.mark ?? tInfo?.price ?? pos.markPriceLast;
          const liveLast = tInfo?.price ?? pInfo?.mark ?? pos.markPriceLast;

          const lastMon = this.lastPosMonitorTs[pos.id] || new Date(pos.filledAt || pos.openedAt).getTime();
          const last1m = this.last1mCheckTs[pos.id] || 0;
          const nearTargetOrStop =
            liveLast > 0 &&
            (Math.abs(liveLast - pos.stopCurrent) / liveLast <= 0.008 ||
              pos.tps.some((t) => !t.hit && Math.abs(liveLast - t.p) / liveLast <= 0.008) ||
              (pos.status === 'PENDING' && Math.abs(liveLast - pos.entryPrice) / liveLast <= 0.008));
          const needGapBackfill = now - lastMon > 75_000 && now - lastMon < 6 * 3600_000;
          const needPeriodic1m = now - last1m >= 15_000 || (nearTargetOrStop && now - last1m >= 4_500);

          if (needGapBackfill || needPeriodic1m) {
            try {
              const mins = needGapBackfill ? Math.min(240, Math.ceil((now - lastMon) / 60_000) + 2) : 5;
              const c1m = await binanceServer.klines(pos.symbol, '1m', mins);
              if (leaseLost) return;
              const floorMs = needGapBackfill ? lastMon - 60_000 : now - 5 * 60_000;
              const relevant = c1m.filter((c) => (c.T ?? c.t + 60_000) >= floorMs);
              this.last1mCheckTs[pos.id] = now;
              if (relevant.length) {
                await reconcilePositionIntrabar({
                  userId: uid,
                  pos,
                  candles1m: relevant,
                  fundingRate: pInfo?.funding,
                  nextFundingTime: pInfo?.next,
                });
              }
            } catch {
              // continue with live tick
            }
          }
          this.lastPosMonitorTs[pos.id] = now;

          if (leaseLost) return;
          if (pos.status === 'OPEN' || pos.status === 'PENDING') {
            await monitorPositionWithMarket({
              userId: uid,
              pos,
              markPrice: liveMark,
              lastPrice: liveLast,
              fundingRate: pInfo?.funding,
              nextFundingTime: pInfo?.next,
            });
          }

          // Smart Take Profit & Profit Shield active in BOTH Auto & Manual modes for open positions
          const useSmartTp = userCfg?.smartTakeProfitEnabled !== false;
          const useShield = userCfg?.smartProfitShield !== false;
          if (
            !leaseLost &&
            pos.status === 'OPEN' &&
            (useSmartTp || useShield) &&
            now - (this.lastShieldCheckTs[pos.id] || 0) >= 15_000
          ) {
            const riskDist = Math.abs(pos.entryPrice - pos.stopLoss);
            const dir = pos.side === 'LONG' ? 1 : -1;
            const curFavR = riskDist > 0 ? (dir * (liveLast - pos.entryPrice)) / riskDist : 0;
            const peakFavR = Math.max(Number(pos.meta?.peakFavR || 0), curFavR);
            const tp1Hit = Boolean(pos.tps[0]?.hit);
            const minSmartR = userCfg?.smartTakeProfitMinR ?? 0.6;
            const smartEligible = useSmartTp && (curFavR >= minSmartR || (peakFavR >= 1.5 && curFavR >= 0.45));
            const shieldEligible = useShield && ((tp1Hit && curFavR >= 0.65) || (peakFavR >= 1.6 && curFavR >= 0.8));

            if (smartEligible || shieldEligible) {
              this.lastShieldCheckTs[pos.id] = now;
              try {
                const [c1mRes, c5mRes, dpRes] = await Promise.allSettled([
                  binanceServer.klines(pos.symbol, '1m', 40),
                  binanceServer.klines(pos.symbol, '5m', 30),
                  binanceServer.depth(pos.symbol, 50),
                ]);
                if (leaseLost) return;
                const c1m = c1mRes.status === 'fulfilled' ? c1mRes.value : [];
                const c5m = c5mRes.status === 'fulfilled' ? c5mRes.value : [];
                const book = dpRes.status === 'fulfilled' ? binanceServer.bookAnalysis(dpRes.value) : null;
                if (c1m.length || c5m.length) {
                  await evaluateSmartProfitShieldExit({
                    userId: uid,
                    pos,
                    livePrice: liveLast,
                    microCandles1m: c1m,
                    microCandles5m: c5m,
                    book,
                  });
                }
              } catch {
                // ignore transient orderflow fetch failure
              }
            }
          }
        }
        // Reconcile & auto-expire active server signals cleanly 24/7 before browser loads
        const userSignals = activeSignalsByUser[uid] || [];
        if (!leaseLost && userSignals.length > 0) {
          const sigCfg = userCfg || (await repo.getBotSettings(uid));
          const updatedSigs: any[] = [];
          const activeLiveForUser = await platformRepo.listLivePositions(uid).catch(() => []);
          const pushSigEvent = async (sig: any, evKey: string, title: string, body: string, eventType: 'TRADE_OPEN' | 'TP_HIT' | 'SL_HIT' | 'TRADE_CLOSE' | 'INFO', severity: 'success' | 'info' | 'warning' | 'danger') => {
            const hasActivePaper = openByUser[uid].some((p) => p.symbol === sig.sym);
            const hasActiveLive = activeLiveForUser.some(
              (lp) => lp.symbol === sig.sym && isLivePositionActive(lp.status)
            );
            if (hasActivePaper || hasActiveLive) return;
            const dedupeKey = `${sig.id}:${evKey}`;
            if (this.notifiedSignalEvents.has(dedupeKey)) return;
            this.notifiedSignalEvents.add(dedupeKey);
            if (this.notifiedSignalEvents.size > 2000) {
              const first = this.notifiedSignalEvents.values().next().value;
              if (first) this.notifiedSignalEvents.delete(first);
            }
            await emitAlert({
              userId: uid,
              eventType,
              severity,
              symbol: sig.sym,
              title,
              body,
            }).catch(() => undefined);
          };

          for (const sig of userSignals) {
            if (!(await verifyMonitorLease('monitor_signal'))) return;
            const tInfo = tk[sig.sym];
            const pInfo = pm[sig.sym];
            const px = tInfo?.price ?? pInfo?.mark ?? 0;

            // Fast expiry check for PENDING limit signals before network fetch
            if (sig.status === 'PENDING' && sig.expireAt && now >= sig.expireAt) {
              sig.status = 'CANCELLED';
              sig.outcome = 'EXPIRED';
              sig.tEnd = now;
              updatedSigs.push(sig);
              await pushSigEvent(
                sig,
                'EXPIRED',
                `انتهاء إشارة معلقة — ${sig.sym}`,
                `انتهت صلاحية أمر LIMIT للإشارة عند ${sig.entry} دون تنفيذ.`,
                'INFO',
                'warning'
              );
              continue;
            }

            if (!(now - (this.lastSignalReconcileTs[sig.id] || 0) >= 20_000)) {
              if (px > 0) {
                const tickBar = { t: now, o: px, h: px, l: px, c: px };
                const prevStatus = sig.status;
                const prevOutcome = sig.outcome;
                const prevTpHits = Array.isArray(sig.tps) ? sig.tps.map((t: any) => Boolean(t?.hit)) : [];
                btStep(sig as SimulatedTrade, tickBar, {
                  fundingRate: pInfo?.funding ?? 0,
                  trailingStopEnabled: sigCfg.trailingStopEnabled !== false,
                  smartProfitShield: sigCfg.smartProfitShield !== false,
                  smartTakeProfitEnabled: sigCfg.smartTakeProfitEnabled !== false,
                  smartTakeProfitMinR: sigCfg.smartTakeProfitMinR,
                  smartTakeProfitPartialPct: sigCfg.smartTakeProfitPartialPct,
                  smartTakeProfitSensitivity: sigCfg.smartTakeProfitSensitivity,
                });
                const nextTpHits = Array.isArray(sig.tps) ? sig.tps.map((t: any) => Boolean(t?.hit)) : [];
                if (prevStatus === 'PENDING' && sig.status === 'OPEN') {
                  await pushSigEvent(
                    sig,
                    'FILLED',
                    `تفعيل إشارة ${sig.dir > 0 ? 'شراء' : 'بيع'} — ${sig.sym}`,
                    `تم الدخول عند ${sig.entry} · الوقف ${sig.stop}`,
                    'TRADE_OPEN',
                    'success'
                  );
                }
                for (let k = 0; k < nextTpHits.length; k++) {
                  if (!prevTpHits[k] && nextTpHits[k]) {
                    await pushSigEvent(
                      sig,
                      `TP${k + 1}`,
                      `تحقق هدف الإشارة TP${k + 1} — ${sig.sym}`,
                      `وصل السعر إلى TP${k + 1} (${sig.tps[k]?.p})`,
                      'TP_HIT',
                      'success'
                    );
                  }
                }
                if (sig.status === 'CLOSED' && prevStatus !== 'CLOSED') {
                  const isSl = sig.outcome === 'SL';
                  await pushSigEvent(
                    sig,
                    `CLOSED:${sig.outcome || 'DONE'}`,
                    isSl ? `وقف خسارة الإشارة — ${sig.sym}` : `إغلاق الإشارة (${sig.outcome}) — ${sig.sym}`,
                    `العائد الصافي: ${sig.R != null ? `${Number(sig.R) >= 0 ? '+' : ''}${Number(sig.R).toFixed(2)}R` : 'مكتمل'}`,
                    isSl ? 'SL_HIT' : 'TRADE_CLOSE',
                    isSl || (sig.R != null && Number(sig.R) < 0) ? 'danger' : 'success'
                  );
                } else if (sig.status === 'CANCELLED' && prevStatus !== 'CANCELLED') {
                  await pushSigEvent(
                    sig,
                    `CANCELLED:${sig.outcome || 'EXP'}`,
                    `إلغاء إشارة معلقة — ${sig.sym}`,
                    `انتهت أو ابتعدت الإشارة (${sig.outcome || 'EXPIRED'}) دون تنفيذ.`,
                    'INFO',
                    'warning'
                  );
                }
                if (sig.status !== prevStatus || sig.outcome !== prevOutcome) {
                  updatedSigs.push(sig);
                }
              }
              continue;
            }

            this.lastSignalReconcileTs[sig.id] = now;
            try {
              const lastT = Number(sig.lastT || sig.t0 || now - 3600_000);
              const mins = Math.min(240, Math.max(5, Math.ceil((now - lastT) / 60_000) + 2));
              const c1m = await binanceServer.klines(sig.sym, '1m', mins);
              if (leaseLost) return;
              const prevStatus = sig.status;
              const prevOutcome = sig.outcome;
              const prevRem = sig.remaining;
              const prevTpHits = Array.isArray(sig.tps) ? sig.tps.map((t: any) => Boolean(t?.hit)) : [];
              for (const c of c1m) {
                const ct = c.T ?? c.t + 60_000;
                if (ct <= Number(sig.lastT || sig.t0 || 0)) continue;
                btStep(sig as SimulatedTrade, c, {
                  fundingRate: pInfo?.funding ?? 0,
                  trailingStopEnabled: sigCfg.trailingStopEnabled !== false,
                  smartProfitShield: sigCfg.smartProfitShield !== false,
                  smartTakeProfitEnabled: sigCfg.smartTakeProfitEnabled !== false,
                  smartTakeProfitMinR: sigCfg.smartTakeProfitMinR,
                  smartTakeProfitPartialPct: sigCfg.smartTakeProfitPartialPct,
                  smartTakeProfitSensitivity: sigCfg.smartTakeProfitSensitivity,
                  candlesWindow: c1m,
                });
                if (sig.status === 'CLOSED' || sig.status === 'CANCELLED') break;
              }
              const nextTpHits = Array.isArray(sig.tps) ? sig.tps.map((t: any) => Boolean(t?.hit)) : [];
              if (prevStatus === 'PENDING' && sig.status === 'OPEN') {
                await pushSigEvent(
                  sig,
                  'FILLED',
                  `تفعيل إشارة ${sig.dir > 0 ? 'شراء' : 'بيع'} — ${sig.sym}`,
                  `تم الدخول عند ${sig.entry} · الوقف ${sig.stop}`,
                  'TRADE_OPEN',
                  'success'
                );
              }
              for (let k = 0; k < nextTpHits.length; k++) {
                if (!prevTpHits[k] && nextTpHits[k]) {
                  await pushSigEvent(
                    sig,
                    `TP${k + 1}`,
                    `تحقق هدف الإشارة TP${k + 1} — ${sig.sym}`,
                    `وصل السعر إلى TP${k + 1} (${sig.tps[k]?.p})`,
                    'TP_HIT',
                    'success'
                  );
                }
              }
              if (sig.status === 'CLOSED' && prevStatus !== 'CLOSED') {
                const isSl = sig.outcome === 'SL';
                await pushSigEvent(
                  sig,
                  `CLOSED:${sig.outcome || 'DONE'}`,
                  isSl ? `وقف خسارة الإشارة — ${sig.sym}` : `إغلاق الإشارة (${sig.outcome}) — ${sig.sym}`,
                  `العائد الصافي: ${sig.R != null ? `${Number(sig.R) >= 0 ? '+' : ''}${Number(sig.R).toFixed(2)}R` : 'مكتمل'}`,
                  isSl ? 'SL_HIT' : 'TRADE_CLOSE',
                  isSl || (sig.R != null && Number(sig.R) < 0) ? 'danger' : 'success'
                );
              } else if (sig.status === 'CANCELLED' && prevStatus !== 'CANCELLED') {
                await pushSigEvent(
                  sig,
                  `CANCELLED:${sig.outcome || 'EXP'}`,
                  `إلغاء إشارة معلقة — ${sig.sym}`,
                  `انتهت أو ابتعدت الإشارة (${sig.outcome || 'EXPIRED'}) دون تنفيذ.`,
                  'INFO',
                  'warning'
                );
              }
              if (sig.status !== prevStatus || sig.outcome !== prevOutcome || sig.remaining !== prevRem) {
                updatedSigs.push(sig);
              }
            } catch {
              // ignore transient 1m fetch failure for signal tracking
            }
          }
          if (updatedSigs.length > 0 && !leaseLost) {
            await repo.upsertSignals(uid, updatedSigs).catch(() => undefined);
          }
        }

        if (leaseLost) return;
        await this.persistHeartbeat(uid);
      }
      if (userIds.length === 0 && !leaseLost) {
        this.status.lastHeartbeatAt = new Date().toISOString();
        this.status.consecutiveErrors = 0;
        this.status.lastError = null;
        this.nextAllowedRunAt = 0;
        await this.persistHeartbeat(SYSTEM_WORKER_USER_ID);
      }

      // Reconcile pending live orders & monitor open LIVE positions separately with strict exchange isolation
      const liveUserIds = await platformRepo.listUsersWithOpenLiveState();
      if (liveUserIds.length > 0 && !leaseLost) {
        const { resolveExchangeAdapter } = await import('./adapters');
        for (const lUid of liveUserIds) {
          if (!(await verifyMonitorLease('monitor_live_user', true))) return;
          await liveEngine.syncOpenOrdersAndPositions(lUid).catch(() => undefined);
          if (leaseLost) return;
          const userLivePos = (await platformRepo.listLivePositions(lUid)).filter((p) =>
            isLivePositionActive(p.status)
          );
          if (!userLivePos.length) continue;

          const priceMap: Record<string, IsolatedLivePriceEntry> = {};
          const uniqueTargets = new Map<string, (typeof userLivePos)[number]>();
          for (const p of userLivePos) {
            uniqueTargets.set(`${p.exchange}:${p.marketType}:${p.isTestnet ? '1' : '0'}:${p.symbol}`, p);
          }

          for (const p of uniqueTargets.values()) {
            if (leaseLost) return;
            const exactKey = `${p.exchange}:${p.marketType}:${p.symbol}`;
            const adapter = resolveExchangeAdapter(p.exchange, p.marketType);
            const tick = adapter.fetchMarketPrice
              ? await adapter.fetchMarketPrice({ isTestnet: p.isTestnet }, p.symbol).catch(() => null)
              : null;
            if (tick && tick.price > 0) {
              priceMap[exactKey] = {
                mark: tick.markPrice ?? tick.price,
                price: tick.price,
                ts: tick.ts,
                source: tick.source,
              };
            } else if (p.exchange === 'binance' && p.marketType === 'futures' && !p.isTestnet) {
              const bPm = Object.keys(this.status.latestMarkPrices || {}).length
                ? this.status.latestMarkPrices
                : await binanceServer.premium().catch(() => ({} as Record<string, any>));
              if (bPm[p.symbol]?.mark > 0) {
                priceMap[exactKey] = {
                  mark: bPm[p.symbol].mark,
                  price: bPm[p.symbol].mark,
                  ts: Date.now(),
                  source: 'binance:futures',
                };
              }
            }
          }

          if (!(await verifyMonitorLease('pre_monitor_live_positions', true))) return;
          await liveEngine.monitorLivePositions(lUid, priceMap).catch(() => undefined);
          if (Date.now() - (this.lastLiveAccountSyncByUser[lUid] || 0) >= 12_000 && !leaseLost) {
            this.lastLiveAccountSyncByUser[lUid] = Date.now();
            await liveEngine.syncLiveAccount(lUid).catch(() => undefined);
          }
        }
      }
    } catch (err: any) {
      this.handleEngineError(err);
    } finally {
      if (renewTimer) clearInterval(renewTimer);
      this.activeMonitorLease = null;
      if (lease && !leaseLost) {
        await repo
          .releaseWorkerLock(this.monitorLockKey, lease.ownerId, lease.fencingToken)
          .catch(() => undefined);
      }
      this.monitoringPositions = false;
    }
  }

  async scanLoop(forceNow = false, targetUserId?: string) {
    if (this.runningCycle) return { skipped: true };
    if (!forceNow && Date.now() < this.nextAllowedRunAt) {
      return { skipped: true, reason: 'backoff' };
    }
    this.runningCycle = true;
    this.status.runningCycle = true;
    let lease: WorkerLockLease | null = null;
    let leaseLost = false;
    let renewTimer: ReturnType<typeof setInterval> | null = null;
    let renewInFlight: Promise<boolean> | null = null;

    const verifyScanLease = async (stage: string, forceRenew = false): Promise<boolean> => {
      if (!lease || leaseLost) return false;
      if (!forceRenew && Date.now() < lease.expiresAtMs - Math.floor(this.scanLockTtlMs / 2)) {
        return true;
      }
      if (renewInFlight) {
        const r = await renewInFlight;
        if (!r) leaseLost = true;
        return r;
      }
      renewInFlight = (async () => {
        try {
          const ok = await repo.renewWorkerLock(
            this.scanLockKey,
            lease!.ownerId,
            this.scanLockTtlMs,
            lease!.fencingToken
          );
          if (!ok) {
            leaseLost = true;
            await repo
              .appendEngineLog({
                userId: SYSTEM_WORKER_USER_ID,
                level: 'ERROR',
                category: 'WORKER',
                symbol: null,
                message: `فقدان قفل المسح والتنفيذ (${stage}) — إجهاض الدورة ومنع أي صفقات جديدة.`,
                details: { workerId: this.status.workerId, fencingToken: lease!.fencingToken, stage },
              })
              .catch(() => undefined);
            return false;
          }
          lease!.expiresAtMs = Date.now() + this.scanLockTtlMs;
          return true;
        } catch {
          leaseLost = true;
          return false;
        } finally {
          renewInFlight = null;
        }
      })();
      return renewInFlight;
    };

    try {
      lease = await repo.acquireWorkerLease(
        this.scanLockKey,
        this.status.workerId,
        this.scanLockTtlMs
      );
      if (!lease) {
        const lockFail = repo.getLastDistributedLockFailure();
        if (lockFail?.missingRpc) {
          this.nextAllowedRunAt = Date.now() + 120_000;
          this.status.lastError =
            'دوال القفل الموزع غير مثبتة في Supabase (cx_acquire_worker_lock) — نفّذ supabase/schema.sql في SQL Editor ثم أعد المحاولة.';
          return { skipped: true, reason: 'distributed_lock_schema_missing' };
        }
        return { skipped: true, reason: 'locked_by_another_worker' };
      }
      this.activeScanLease = lease;

      const scanRenewEvery = Math.max(100, Math.min(this.renewIntervalMs, Math.floor(this.scanLockTtlMs / 3)));
      renewTimer = setInterval(() => {
        verifyScanLease('scan_interval', true).catch(() => {
          leaseLost = true;
        });
      }, scanRenewEvery);

      const userIds = await repo.getAllActiveAutoUsers();
      if (targetUserId && !userIds.includes(targetUserId)) {
        userIds.push(targetUserId);
      }

      const [liveAutoUserIds, subscribedUserIds, pushUserIds] = await Promise.all([
        platformRepo.listAllLiveAutoUsers().catch(() => [] as string[]),
        platformRepo.listActiveSubscribedUserIds().catch(() => [] as string[]),
        repo.listPushSubscribedUserIds().catch(() => [] as string[]),
      ]);
      for (const uid of [...liveAutoUserIds, ...subscribedUserIds, ...pushUserIds]) {
        if (uid && uid !== SYSTEM_WORKER_USER_ID && !userIds.includes(uid)) {
          userIds.push(uid);
        }
      }

      const activeConfigs: BotSettings[] = [];
      for (const uid of userIds) {
        if (leaseLost) return { skipped: true, reason: 'lease_lost', abortedTrades: true };
        const [cfg, liveCfg, access] = await Promise.all([
          repo.getBotSettings(uid),
          platformRepo.getLiveSettings(uid),
          getUserAccessState(uid),
        ]);
        const isLiveMode =
          liveCfg.tradingMode === 'LIVE' &&
          Boolean(liveCfg.liveConfirmedAt) &&
          !liveCfg.liveEmergencyStopped &&
          access.hasAccess &&
          access.capabilities.allowLive;
        const canScanLive = isLiveMode;
        const canScanPaper = !isLiveMode && !cfg.emergencyStopped && access.hasAccess;
        if (canScanLive || canScanPaper || (forceNow && targetUserId === uid)) {
          activeConfigs.push(cfg);
        }
      }

      if (!activeConfigs.length && !(forceNow && targetUserId)) {
        if (!(await verifyScanLease('idle_heartbeat', true))) {
          return { skipped: true, reason: 'lease_lost', abortedTrades: true };
        }
        this.status.lastHeartbeatAt = new Date().toISOString();
        this.status.lastError = null;
        this.nextAllowedRunAt = 0;
        await this.persistHeartbeat(targetUserId || SYSTEM_WORKER_USER_ID);
        return { skipped: true, reason: 'manual_or_paused' };
      }

      const meta = await this.ensureMeta();
      const [pm, tkAll] = await Promise.all([binanceServer.premium(), binanceServer.tickers()]);
      this.status.latestMarkPrices = pm;

      const targetConfigs = activeConfigs.length
        ? activeConfigs
        : targetUserId
          ? [await repo.getBotSettings(targetUserId)]
          : [];

      const allSymbols = new Set<string>();
      for (const cfg of targetConfigs) {
        for (const sym of cfg.allowedSymbols) {
          if (meta[sym]) allSymbols.add(sym);
        }
      }
      this.status.monitoredSymbols = [...allSymbols];

      for (const cfg of targetConfigs) {
        const [liveCfg, access] = await Promise.all([
          platformRepo.getLiveSettings(cfg.userId),
          getUserAccessState(cfg.userId),
        ]);
        const isLiveMode =
          liveCfg.tradingMode === 'LIVE' &&
          Boolean(liveCfg.liveConfirmedAt) &&
          !liveCfg.liveEmergencyStopped &&
          access.hasAccess &&
          access.capabilities.allowLive;
        const isLiveAuto = isLiveMode && liveCfg.autoTradeEnabled;
        const paperAccess = await checkPaperOperationAllowed(cfg.userId);
        const isPaperScan = !isLiveMode && !cfg.emergencyStopped && paperAccess.allowed;
        const isPaperAuto =
          isPaperScan && Boolean(cfg.autoTradeEnabled && cfg.executionMode !== 'MANUAL');
        if (!isLiveMode && !isPaperScan && !forceNow) continue;

        const tfs = resolveModeConfig(cfg.mode, cfg.earlyTriggerTf);
        const trigMs = TF_MS[tfs.trigger] || 900e3;
        const barBucket = Math.floor(binanceServer.now() / trigMs);
        const modeSig = `${cfg.mode}:${tfs.trigger}`;

        if (this.lastModeScanned[cfg.userId] !== modeSig) {
          delete this.lastBarScanned[cfg.userId];
          this.lastModeScanned[cfg.userId] = modeSig;
        }

        if (!forceNow && this.lastBarScanned[cfg.userId] === barBucket) {
          continue;
        }

        const [wallet, existingTrades, userTelemetry] = await Promise.all([
          repo.getWallet(cfg.userId),
          repo.getTrades(cfg.userId),
          repo.getSignalAnalytics(cfg.userId, 200).catch(() => []),
        ]);
        const adaptiveProfile = buildAdaptiveIntelligenceProfile(
          userTelemetry,
          cfg.earlyWeights,
          cfg.classicWeights || DEFAULT_CLASSIC_WEIGHTS
        );
        const openTrades = existingTrades.filter((t) => t.status === 'OPEN' || t.status === 'PENDING');
        const allocPlan = computeEqualAllocationPlan({
          wallet,
          settings: cfg,
          openTradesCount: openTrades.length,
        });

        const tfList = [...new Set([tfs.trigger, tfs.setup, tfs.trend, tfs.htf].filter(Boolean) as string[])];

        // Compute shared BTC Macro Context once per scan cycle
        let btcContext: BtcContext | null = null;
        try {
          const btcRaw = await Promise.all(
            tfList.map((tf) => binanceServer.klines('BTCUSDT', tf, tf === tfs.htf ? 120 : 280))
          );
          const btcMap: Record<string, Candle[]> = {};
          tfList.forEach((tf, idx) => {
            btcMap[tf] = btcRaw[idx].filter((c) => c.x !== false);
          });
          const btcPrepared = prepare(btcMap, tfs, meta.BTCUSDT);
          btcContext = buildBtcContext(btcPrepared);
          this.status.btcContext = btcContext;
        } catch {
          btcContext = this.status.btcContext || null;
        }

        const candidates: AutoCandidate[] = [];
        let evaluatedCount = 0;

        const activeLiveConn =
          isLiveMode && liveCfg.activeConnectionId
            ? await platformRepo.getPublicConnection(cfg.userId, liveCfg.activeConnectionId)
            : null;
        const activeLiveSnap =
          isLiveMode && liveCfg.activeConnectionId
            ? await platformRepo.getLiveSnapshot(cfg.userId, liveCfg.activeConnectionId).catch(() => null)
            : null;
        const liveEquityUsdt =
          activeLiveSnap && activeLiveSnap.totalBalanceUsdt > 0
            ? activeLiveSnap.totalBalanceUsdt
            : liveCfg.maxPositionSizeUsdt || wallet.balanceUsdt;
        const useIsolatedExchangeFeed = Boolean(
          isLiveMode &&
            activeLiveConn &&
            (activeLiveConn.exchange !== 'binance' ||
              activeLiveConn.marketType !== 'futures' ||
              activeLiveConn.isTestnet)
        );
        const radarGateEnabled =
          cfg.liquidityRadarGate ?? cfg.filterFlags?.liquidityRadarGate ?? true;
        const btcFilterEnabled = cfg.btcFilterEnabled !== false;
        const btcShockBlock = cfg.filterFlags?.btcShockBlock ?? true;

        const scanSymbols =
          isLiveMode && liveCfg.allowedSymbols.length > 0
            ? liveCfg.allowedSymbols
            : cfg.allowedSymbols;

        for (const sym of scanSymbols) {
          if (leaseLost || !(await verifyScanLease('symbol_scan'))) {
            return { skipped: true, reason: 'lease_lost', abortedTrades: true };
          }
          if (!useIsolatedExchangeFeed && !meta[sym]) continue;

          if (useIsolatedExchangeFeed && activeLiveConn) {
            try {
              const exCtx = await fetchExchangeMarketContext({
                exchange: activeLiveConn.exchange,
                marketType: activeLiveConn.marketType,
                isTestnet: activeLiveConn.isTestnet,
                symbol: sym,
                tfList,
                htfTf: tfs.htf ?? undefined,
              });
              if (leaseLost) return { skipped: true, reason: 'lease_lost', abortedTrades: true };
              if (!exCtx.ok || !(exCtx.lastPrice > 0)) continue;
              const vol24h = exCtx.vol24h;
              if (vol24h != null && (liveCfg.minVolumeUsdt || 0) > 0 && vol24h < liveCfg.minVolumeUsdt) {
                continue;
              }
              const ctx = prepare(exCtx.candlesMap, tfs, exCtx.meta, {
                mode: cfg.mode,
                earlyTriggerTf: cfg.earlyTriggerTf,
                minScore: cfg.minScore,
                strongScore: cfg.strongScore,
                watchScore: cfg.watchScore,
                equity: liveEquityUsdt,
                riskPct: liveCfg.riskPct,
                maxLev: liveCfg.maxLeverage,
                takerFee: cfg.takerFee,
                makerFee: cfg.makerFee,
                slip: cfg.slippage,
                minLiqSafetyPct: liveCfg.minLiqSafetyPct,
                minVolumeUsdt: liveCfg.minVolumeUsdt,
                maxSpreadBps: liveCfg.maxSpreadBps,
                tpPcts: cfg.tpPcts,
                limitExpireBars: cfg.limitExpireBars,
                cancelChasedAtr: cfg.cancelChasedAtr,
                useFvgFilter: cfg.filterFlags?.useFvg ?? true,
                useObFilter: cfg.filterFlags?.useOb ?? true,
                useChochBosFilter: cfg.filterFlags?.useChochBos ?? true,
                useMomentumFilter: cfg.filterFlags?.useMomentum ?? true,
                useOrderFlowFilter: cfg.filterFlags?.useOrderFlow ?? true,
                btcFilterEnabled,
                btcShockBlock,
                liquidityRadarGate: radarGateEnabled,
                earlyWeights: cfg.earlyWeights,
                classicWeights: cfg.classicWeights || DEFAULT_CLASSIC_WEIGHTS,
                adaptiveProfile,
              });
              const T = ctx.B.trigger;
              if (!T || T.n < 80) continue;
              const book = exCtx.book;
              const nowMs = Date.now();
              const R = evaluate(ctx, T.n - 1, {
                sym,
                price: exCtx.lastPrice,
                deriv: exCtx.deriv,
                book,
                btcContext: sym === 'BTCUSDT' ? null : btcContext,
                microCandles: exCtx.microCandles,
                vol24h,
                minVolumeUsdt: liveCfg.minVolumeUsdt,
                maxSpreadBps: liveCfg.maxSpreadBps,
                now: nowMs,
              });
              evaluatedCount++;
              this.status.lastSignalEvalAt = new Date().toISOString();
              if (!R || !R.dir) continue;
              const freshness = isFreshExecutableSignal({
                evaluation: R,
                minTier: cfg.minTier,
                nowMs,
                trigMs,
              });
              if (freshness.eligible && R.plan?.ok) {
                candidates.push({
                  symbol: sym,
                  evaluation: R,
                  meta: exCtx.meta,
                  markPrice: exCtx.markPrice || exCtx.lastPrice,
                  feedTs: exCtx.feedTs,
                  priceSource: exCtx.priceSource,
                  vol24h,
                  spreadBps: exCtx.spreadBps ?? book?.spreadBps,
                  book,
                  trigMs,
                  priorityScore: computeCandidatePriority(R, sym, adaptiveProfile),
                });
              } else if (R.score >= cfg.watchScore) {
                await repo.upsertSignalAnalytics({
                  id: `sig-eval-${sym}-${R.t}-${cfg.mode}-live`,
                  userId: cfg.userId,
                  symbol: sym,
                  side: R.dir > 0 ? 'LONG' : 'SHORT',
                  strategyMode: cfg.mode,
                  entryKind: R.earlyEntry?.entryKind || 'CONFIRMED_ENTRY',
                  entryStatus: R.earlyEntry?.entryStatus || 'SKIPPED',
                  timeframe: tfs.trigger,
                  regime: R.regime?.type || 'range',
                  score: R.score,
                  rawScore: R.rawScore,
                  signalPrice: R.price,
                  entryPrice: R.plan?.entry || R.price,
                  distanceMovedPct: R.earlyEntry?.distanceMovedPct ?? 0,
                  stillValid: Boolean(R.earlyEntry?.stillValid),
                  earlyReason: freshness.reason || R.earlyEntry?.earlyReason || '',
                  confirmFactors: R.earlyEntry?.confirmFactors || [],
                  missingConfirmations: R.earlyEntry?.missingConfirmations || [],
                  scoreBreakdown: R.earlyEntry?.breakdown || {},
                  takenByUserOrAuto: false,
                  wasLateEntry: Boolean(R.earlyEntry?.fomoChasing),
                  tradingMode: 'LIVE',
                  createdAt: new Date().toISOString(),
                });
              }
            } catch (symErr) {
              console.error(`[bg-engine] isolated ${activeLiveConn.exchange} ${sym} error:`, symErr);
            }
            continue;
          }

          const tInfo = tkAll[sym];
          if (tInfo && (cfg.minVolumeUsdt || 0) > 0 && tInfo.vol < cfg.minVolumeUsdt) {
            continue;
          }

          try {
            const candlesMap: Record<string, Candle[]> = {};
            const klineResults = await Promise.all(
              tfList.map((tf) => binanceServer.klines(sym, tf, tf === tfs.htf ? 120 : 400))
            );
            if (leaseLost) return { skipped: true, reason: 'lease_lost', abortedTrades: true };
            tfList.forEach((tf, idx) => {
              candlesMap[tf] = klineResults[idx].filter((c) => c.x !== false);
            });

              const effCtxMeta =
                isLiveMode && activeLiveConn?.marketType === 'spot'
                  ? { ...meta[sym], marketType: 'spot' as const, maxLeverage: 1, takerFee: 0.001, makerFee: 0.001 }
                  : meta[sym];
              const ctx = prepare(candlesMap, tfs, effCtxMeta, {
              mode: cfg.mode,
              earlyTriggerTf: cfg.earlyTriggerTf,
              minScore: cfg.minScore,
              strongScore: cfg.strongScore,
              watchScore: cfg.watchScore,
              equity: isLiveMode ? liveEquityUsdt : wallet.balanceUsdt,
              riskPct: isLiveMode ? liveCfg.riskPct : cfg.riskPct,
              maxLev: isLiveMode ? liveCfg.maxLeverage : cfg.maxLeverage,
              takerFee: effCtxMeta?.takerFee ?? cfg.takerFee,
              makerFee: effCtxMeta?.makerFee ?? cfg.makerFee,
              slip: cfg.slippage,
              minLiqSafetyPct: isLiveMode ? liveCfg.minLiqSafetyPct : cfg.minLiqSafetyPct,
              minVolumeUsdt: isLiveMode ? liveCfg.minVolumeUsdt : cfg.minVolumeUsdt,
              maxSpreadBps: isLiveMode ? liveCfg.maxSpreadBps : cfg.maxSpreadBps,
              tpPcts: cfg.tpPcts,
              limitExpireBars: cfg.limitExpireBars,
              cancelChasedAtr: cfg.cancelChasedAtr,
              useFvgFilter: cfg.filterFlags?.useFvg ?? true,
              useObFilter: cfg.filterFlags?.useOb ?? true,
              useChochBosFilter: cfg.filterFlags?.useChochBos ?? true,
              useMomentumFilter: cfg.filterFlags?.useMomentum ?? true,
              useOrderFlowFilter: cfg.filterFlags?.useOrderFlow ?? true,
              btcFilterEnabled,
              btcShockBlock,
              liquidityRadarGate: radarGateEnabled,
              earlyWeights: cfg.earlyWeights,
              classicWeights: cfg.classicWeights || DEFAULT_CLASSIC_WEIGHTS,
              adaptiveProfile,
            });

            const T = ctx.B.trigger;
            if (!T || T.n < 80) continue;

            const pInfo = pm[sym];
            const deriv: DerivData = {};
            if (pInfo) {
              deriv.funding = pInfo.funding;
              deriv.fundingMs = pInfo.next;
              if (pInfo.index > 0) deriv.basisBps = (1e4 * (pInfo.mark - pInfo.index)) / pInfo.index;
            }
            let book = null;
            const microCandles: Record<string, Candle[]> = {};
            if (candlesMap['5m']?.length) microCandles['5m'] = candlesMap['5m'].slice(-90);
            try {
              const [oi, ls, top, tk, dp, c1m, c5m] = await Promise.allSettled([
                binanceServer.oiHist(sym, '15m', 20),
                binanceServer.lsGlobal(sym, '15m', 1),
                binanceServer.lsTop(sym, '15m', 1),
                binanceServer.taker(sym, '15m', 4),
                binanceServer.depth(sym, 100),
                binanceServer.klines(sym, '1m', 90),
                microCandles['5m'] ? Promise.resolve(microCandles['5m']) : binanceServer.klines(sym, '5m', 90),
              ]);
              if (oi.status === 'fulfilled' && Array.isArray(oi.value) && oi.value.length >= 17) {
                const arr = oi.value.map((x: any) => Number(x.sumOpenInterestValue || x.sumOpenInterest));
                const n = arr.length;
                deriv.oiChg1h = 100 * (arr[n - 1] / arr[n - 5] - 1);
                deriv.oiChg4h = 100 * (arr[n - 1] / arr[n - 17] - 1);
                deriv.oiUsd = arr[n - 1];
              }
              if (ls.status === 'fulfilled' && ls.value?.[0]) {
                deriv.lsRatio = Number(ls.value[0].longShortRatio);
                deriv.lsLongPct = Number(ls.value[0].longAccount) * 100;
              }
              if (top.status === 'fulfilled' && top.value?.[0]) {
                deriv.topLongPct = Number(top.value[0].longAccount) * 100;
              }
              if (tk.status === 'fulfilled' && Array.isArray(tk.value) && tk.value.length) {
                let b = 0;
                let s = 0;
                for (const x of tk.value) {
                  b += Number(x.buyVol);
                  s += Number(x.sellVol);
                }
                if (s > 0) deriv.takerRatio = b / s;
              }
              if (dp.status === 'fulfilled') {
                book = binanceServer.bookAnalysis(dp.value);
              }
              if (c1m.status === 'fulfilled' && Array.isArray(c1m.value)) {
                microCandles['1m'] = c1m.value;
              }
              if (c5m.status === 'fulfilled' && Array.isArray(c5m.value) && !microCandles['5m']) {
                microCandles['5m'] = c5m.value;
              }
            } catch {
              // continue with partial derivs
            }

            const livePx = tInfo?.price ?? (await binanceServer.tickerPrice(sym).catch(() => T.c[T.n - 1]));
            const nowMs = binanceServer.now();
            const R = evaluate(ctx, T.n - 1, {
              sym,
              price: livePx,
              deriv,
              book,
              btcContext: sym === 'BTCUSDT' ? null : btcContext,
              microCandles,
              vol24h: tInfo?.vol,
              minVolumeUsdt: isLiveMode ? liveCfg.minVolumeUsdt : cfg.minVolumeUsdt,
              maxSpreadBps: isLiveMode ? liveCfg.maxSpreadBps : cfg.maxSpreadBps,
              now: nowMs,
            });
            evaluatedCount++;
            this.status.lastSignalEvalAt = new Date().toISOString();

            if (!R || !R.dir) continue;

            const freshness = isFreshExecutableSignal({
              evaluation: R,
              minTier: cfg.minTier,
              nowMs,
              trigMs,
            });

            if (freshness.eligible && R.plan?.ok) {
              candidates.push({
                symbol: sym,
                evaluation: R,
                meta: effCtxMeta,
                markPrice: pInfo?.mark ?? livePx,
                feedTs: Date.now(),
                priceSource: activeLiveConn ? `${activeLiveConn.exchange}:${activeLiveConn.marketType}` : 'binance:futures',
                vol24h: tInfo?.vol,
                spreadBps: book?.spreadBps,
                book,
                trigMs,
                priorityScore: computeCandidatePriority(R, sym, adaptiveProfile),
              });
            } else if (R.score >= cfg.watchScore) {
              // Record non-executed signal telemetry for missed/late analysis
              await repo.upsertSignalAnalytics({
                id: `sig-eval-${sym}-${R.t}-${cfg.mode}`,
                userId: cfg.userId,
                symbol: sym,
                side: R.dir > 0 ? 'LONG' : 'SHORT',
                strategyMode: cfg.mode,
                entryKind: R.earlyEntry?.entryKind || 'CONFIRMED_ENTRY',
                entryStatus: R.earlyEntry?.entryStatus || 'SKIPPED',
                timeframe: tfs.trigger,
                regime: R.regime?.type || 'range',
                score: R.score,
                rawScore: R.rawScore,
                signalPrice: R.price,
                entryPrice: R.plan?.entry || R.price,
                distanceMovedPct: R.earlyEntry?.distanceMovedPct ?? 0,
                stillValid: Boolean(R.earlyEntry?.stillValid),
                earlyReason: freshness.reason || R.earlyEntry?.earlyReason || '',
                confirmFactors: R.earlyEntry?.confirmFactors || [],
                missingConfirmations: R.earlyEntry?.missingConfirmations || [],
                scoreBreakdown: R.earlyEntry?.breakdown || {},
                takenByUserOrAuto: false,
                wasLateEntry: Boolean(R.earlyEntry?.fomoChasing),
                simulationRunId: wallet.simulationRunId || 'run-1',
                tradingMode: isLiveAuto ? 'LIVE' : 'PAPER',
                createdAt: new Date().toISOString(),
              });
            }
          } catch (symErr) {
            console.error(`[bg-engine] symbol ${sym} error:`, symErr);
          }
        }

        if (leaseLost) return { skipped: true, reason: 'lease_lost', abortedTrades: true };

        // Rank ALL eligible opportunities by composite quality instead of executing blind symbol order
        const ranked = rankAutoTradeCandidates(candidates);
        this.status.activeSignalsCount = ranked.length;

        // Persist canonical server signals 24/7 for BOTH MANUAL and AUTO users + emit Web Push once per signal
        if (ranked.length > 0 && !leaseLost) {
          const existingSigs = await repo.getSignals(cfg.userId, 200).catch(() => []);
          const existingIds = new Set(existingSigs.map((s: any) => String(s?.id || '')));
          const newSignalsToPersist: any[] = [];
          const equityForPlan = isLiveMode ? liveEquityUsdt : wallet.balanceUsdt;
          const riskForPlan = isLiveMode ? liveCfg.riskPct : cfg.riskPct;
          const exLabel = activeLiveConn ? activeLiveConn.exchange : 'binance';
          const mktLabel = activeLiveConn ? activeLiveConn.marketType : 'futures';

          for (const cand of ranked.slice(0, 12)) {
            const R = cand.evaluation;
            const modeTag = isLiveMode ? 'LIVE' : 'PAPER';
            const sigId = `${cand.symbol}-${R.t}-${cfg.mode}-${isLiveMode ? 'live' : 'paper'}`;
            if (existingIds.has(sigId)) continue;

            const tr = newTrade(R.plan!, {
              id: sigId,
              sym: cand.symbol,
              t: R.t,
              tier: R.tier,
              score: R.score,
              tfMs: cand.trigMs,
              meta: {
                modeTag,
                exchange: exLabel,
                marketType: mktLabel,
                serverGenerated: true,
                slippageBps: R.plan?.slippageBps,
              },
            });

            const posParts = (R.parts || [])
              .filter((p) => Math.sign(p.raw) === R.dir && Math.abs(p.raw) > 0.15)
              .sort((a, b) => Math.abs(b.raw * (b.wEff || 1)) - Math.abs(a.raw * (a.wEff || 1)));
            const posReasons = posParts.slice(0, 5).map((p) => ({
              label: String(p.label || 'Factor'),
              raw: Number(Number(p.raw ?? 0).toFixed(2)),
              detail: String(p.detail || ''),
            }));
            const oppReasons = (R.parts || [])
              .filter((p) => Math.sign(p.raw) === -R.dir && Math.abs(p.raw) >= 0.3)
              .map((p) => ({
                label: String(p.label || 'Opposing Factor'),
                detail: String(p.detail || ''),
              }));
            const planTps = Array.isArray(R.plan?.tps) ? R.plan!.tps : [];
            const fallbackZone = {
              lo: Number(R.plan?.entry ?? R.price ?? 0),
              hi: Number(R.plan?.entry ?? R.price ?? 0),
              labels: [] as string[],
              kinds: [] as string[],
              n: 0,
            };

            const persistedSig = {
              ...tr,
              headline: headline(R, cand.symbol),
              grade: R.grade,
              aligned: R.aligned,
              mode: cfg.mode,
              strategyMode: cfg.mode,
              earlyEntry: R.earlyEntry || null,
              tfs,
              price0: R.price,
              atr: R.atr,
              riskATR: Number.isFinite(Number(R.plan?.riskATR)) ? Number(R.plan?.riskATR) : 0,
              rr: [
                Number(R.plan?.rr1 ?? planTps[0]?.r ?? 0),
                Number(R.plan?.rr2 ?? planTps[1]?.r ?? 0),
                Number(R.plan?.rr3 ?? planTps[2]?.r ?? 0),
              ] as [number, number, number],
              zone:
                R.plan?.zone &&
                Number.isFinite(Number(R.plan.zone.lo)) &&
                Number.isFinite(Number(R.plan.zone.hi))
                  ? {
                      ...R.plan.zone,
                      labels: Array.isArray(R.plan.zone.labels) ? R.plan.zone.labels : [],
                      kinds: Array.isArray(R.plan.zone.kinds) ? R.plan.zone.kinds : [],
                      n: Number(R.plan.zone.n ?? 0),
                    }
                  : fallbackZone,
              stopRef: R.plan?.stopRef ?? 'Swing',
              checks: Array.isArray(R.plan?.checks) ? R.plan!.checks : [],
              warnings: Array.isArray(R.plan?.warnings)
                ? R.plan!.warnings
                : Array.isArray(R.warns)
                  ? R.warns
                  : [],
              size: R.plan?.size,
              confirmBits: Array.isArray(R.plan?.confirmBits) ? R.plan!.confirmBits : [],
              reasons: posReasons,
              against: oppReasons,
              gates: Array.isArray(R.gates) ? R.gates : [],
              regime: R.regime?.type || 'range',
              tick: cand.meta?.tick || 0,
              equity: equityForPlan,
              riskPct: riskForPlan,
              hasDeriv: Boolean(R.deriv),
              modeTag,
              exchange: exLabel,
              marketType: mktLabel,
              serverGenerated: true,
            };
            newSignalsToPersist.push(persistedSig);

            if (
              !this.notifiedSignalIds.has(sigId) &&
              (R.tier === 'STRONG' || R.tier === 'GOOD') &&
              cfg.notifyPrefs?.push !== false
            ) {
              this.notifiedSignalIds.add(sigId);
              if (this.notifiedSignalIds.size > 1500) {
                const first = this.notifiedSignalIds.values().next().value;
                if (first) this.notifiedSignalIds.delete(first);
              }
              await emitAlert({
                userId: cfg.userId,
                eventType: 'SIGNAL_NEW',
                severity: R.tier === 'STRONG' ? 'success' : 'info',
                symbol: cand.symbol,
                title: `إشارة ${R.tier === 'STRONG' ? 'قوية' : 'جيدة'} — ${cand.symbol} (${R.dir > 0 ? 'LONG' : 'SHORT'})`,
                body: `الدرجة ${R.score}/100 · ${modeTag} (${exLabel.toUpperCase()}) · دخول ${R.plan?.entry ?? R.price} · R:R ${(R.plan?.rr1 || 1).toFixed(2)}`,
              }).catch(() => undefined);
            }
          }

          if (newSignalsToPersist.length > 0) {
            await repo.upsertSignals(cfg.userId, newSignalsToPersist).catch(() => undefined);
          }
        }

        await repo.appendEngineLog({
          userId: cfg.userId,
          level: 'INFO',
          category: 'SCAN',
          symbol: null,
          message: `اكتمل مسح ${evaluatedCount} عملة (${cfg.mode} · ${tfs.trigger}): ${ranked.length} إشارات مؤهلة · ${
            isLiveAuto ? 'LIVE AUTO' : isLiveMode ? 'LIVE RADAR (MANUAL)' : isPaperAuto ? 'PAPER AUTO' : 'PAPER RADAR (MANUAL)'
          }`,
          details: { topSymbols: ranked.slice(0, 4).map((c) => `${c.symbol}:${c.evaluation.score}`) },
        });

        if (isLiveAuto && ranked.length > 0) {
          const existingOpenLive = (await platformRepo.listLivePositions(cfg.userId))
            .filter((p) => p.status === 'OPEN' || p.status === 'CLOSING' || p.status === 'PARTIALLY_CLOSED' || p.status === 'CLOSE_FAILED' || p.status === 'EMERGENCY')
            .length;
          let liveSlotsLeft = Math.max(0, liveCfg.maxOpenPositions - existingOpenLive);
          for (const cand of ranked) {
            if (liveSlotsLeft <= 0) break;
            if (liveCfg.allowedSymbols.length && !liveCfg.allowedSymbols.includes(cand.symbol)) continue;
            if (!(await verifyScanLease('pre_live_trade', true))) {
              return { skipped: true, reason: 'lease_lost', abortedTrades: true };
            }
            const liveRes = await liveEngine.executeLiveSignal({
              userId: cfg.userId,
              symbol: cand.symbol,
              evaluation: cand.evaluation,
              markPrice: cand.markPrice,
              feedTs: cand.feedTs ?? Date.now(),
              priceSource:
                cand.priceSource ||
                (activeLiveConn ? `${activeLiveConn.exchange}:${activeLiveConn.marketType}` : 'binance:futures'),
              vol24h: cand.vol24h,
              spreadBps: cand.spreadBps,
              book: cand.book,
              atrPct: cand.evaluation.atrp,
              adaptiveRiskMultiplier: adaptiveProfile.riskMultiplier,
              clientOrderId: `cx_auto_${cand.symbol}_${cand.evaluation.t}`,
              trigMs: cand.trigMs,
              source: 'AUTO',
              workerLease: {
                lockKey: this.scanLockKey,
                ownerId: lease.ownerId,
                fencingToken: lease.fencingToken,
                ttlMs: this.scanLockTtlMs,
              },
            });
            if (liveRes.ok) {
              liveSlotsLeft--;
              this.status.lastTradeExecAt = new Date().toISOString();
            } else if (liveRes.reason) {
              await repo.appendEngineLog({
                userId: cfg.userId,
                level: 'WARN',
                category: 'EXECUTE',
                symbol: cand.symbol,
                message: `[LIVE GUARD] رفض فتح ${cand.symbol}: ${liveRes.reason}`,
              });
              if (
                liveRes.reason.includes('الحد الأقصى للصفقات') ||
                liveRes.reason.includes('حد الخسارة اليومي') ||
                liveRes.reason.includes('إيقاف التداول الحقيقي')
              ) {
                break;
              }
            }
          }
        } else if (isPaperAuto && ranked.length > 0 && allocPlan.availableSleevesCount > 0) {
          let sleevesLeft = allocPlan.availableSleevesCount;
          for (const cand of ranked) {
            if (sleevesLeft <= 0) break;
            if (!(await verifyScanLease('pre_paper_trade', true))) {
              return { skipped: true, reason: 'lease_lost', abortedTrades: true };
            }
            const res = await openPaperTrade({
              userId: cfg.userId,
              symbol: cand.symbol,
              evaluation: cand.evaluation,
              meta: cand.meta,
              markPrice: cand.markPrice,
              lastFundingTs: Date.now(),
              vol24h: cand.vol24h,
              spreadBps: cand.spreadBps,
              book: cand.book,
              btcContext: cand.symbol === 'BTCUSDT' ? null : btcContext,
              expireBars: cand.evaluation.plan?.expireBars,
              triggerMs: cand.trigMs,
              adaptiveRiskMultiplier: adaptiveProfile.riskMultiplier,
              source: 'AUTO',
            });
            if (res.ok) {
              sleevesLeft--;
              this.status.lastTradeExecAt = new Date().toISOString();
            } else if (res.reason) {
              await repo.appendEngineLog({
                userId: cfg.userId,
                level: 'WARN',
                category: 'EXECUTE',
                symbol: cand.symbol,
                message: `رفض فتح ${cand.symbol}: ${res.reason}`,
              });
            }
          }
        }

        if (leaseLost) return { skipped: true, reason: 'lease_lost', abortedTrades: true };
        this.lastBarScanned[cfg.userId] = barBucket;
        await this.persistHeartbeat(cfg.userId, true);
      }

      if (!(await verifyScanLease('cycle_finalize', true))) {
        return { skipped: true, reason: 'lease_lost', abortedTrades: true };
      }

      this.status.cyclesCompleted++;
      this.status.lastScanAt = new Date().toISOString();
      this.status.lastHeartbeatAt = new Date().toISOString();
      this.status.consecutiveErrors = 0;
      this.status.lastError = null;
      this.nextAllowedRunAt = 0;
      await this.persistHeartbeat(targetUserId || SYSTEM_WORKER_USER_ID, true);

      return { skipped: false, cyclesCompleted: this.status.cyclesCompleted };
    } catch (err: any) {
      this.handleEngineError(err);
      return { skipped: false, error: String(err?.message || err) };
    } finally {
      if (renewTimer) clearInterval(renewTimer);
      this.activeScanLease = null;
      if (lease && !leaseLost) {
        await repo
          .releaseWorkerLock(this.scanLockKey, lease.ownerId, lease.fencingToken)
          .catch(() => undefined);
      }
      this.runningCycle = false;
      this.status.runningCycle = false;
    }
  }

  async shutdown() {
    try {
      this.started = false;
      this.status.started = false;
      if (this.monitorTimer) {
        clearInterval(this.monitorTimer);
        this.monitorTimer = null;
      }
      if (this.scanTimer) {
        clearInterval(this.scanTimer);
        this.scanTimer = null;
      }
      if (this.initMonitorTimer) {
        clearTimeout(this.initMonitorTimer);
        this.initMonitorTimer = null;
      }
      if (this.initScanTimer) {
        clearTimeout(this.initScanTimer);
        this.initScanTimer = null;
      }
      const userIds = await repo.getAllActiveAutoUsers().catch(() => [SYSTEM_WORKER_USER_ID]);
      if (!userIds.includes(SYSTEM_WORKER_USER_ID)) userIds.push(SYSTEM_WORKER_USER_ID);
      for (const uid of userIds) {
        const cur = await repo.getEngineState(uid).catch(() => null);
        if (cur) {
          await repo
            .saveEngineState({
              ...cur,
              workerStatus: 'STOPPED',
              workerConnected: false,
              updatedAt: new Date().toISOString(),
            })
            .catch(() => undefined);
        }
      }
      const releases: Promise<unknown>[] = [];
      if (this.activeMonitorLease) {
        releases.push(
          repo.releaseWorkerLock(
            this.monitorLockKey,
            this.activeMonitorLease.ownerId,
            this.activeMonitorLease.fencingToken
          )
        );
      }
      if (this.activeScanLease) {
        releases.push(
          repo.releaseWorkerLock(
            this.scanLockKey,
            this.activeScanLease.ownerId,
            this.activeScanLease.fencingToken
          )
        );
      }
      await Promise.allSettled(releases);
    } catch {
      // ignore
    }
  }

  private handleEngineError(err: any) {
    const msg = String(err?.message || err);
    this.status.consecutiveErrors++;
    this.status.lastError = msg;
    const backoffMs = Math.min(300_000, 10_000 * Math.pow(2, Math.min(5, this.status.consecutiveErrors - 1)));
    this.nextAllowedRunAt = Date.now() + backoffMs;
    console.error(`[bg-engine] error (backoff ${Math.round(backoffMs / 1000)}s):`, msg);
    repo
      .appendEngineLog({
        userId: SYSTEM_WORKER_USER_ID,
        level: 'ERROR',
        category: 'WORKER',
        symbol: null,
        message: `خطأ في المحرك الخلفي: ${msg.slice(0, 140)}`,
      })
      .catch(() => undefined);

    if (this.status.consecutiveErrors >= 3 && Date.now() - this.lastErrorAlertAt > 15 * 60_000) {
      this.lastErrorAlertAt = Date.now();
      emitAlert({
        userId: SYSTEM_WORKER_USER_ID,
        eventType: 'ENGINE_ERROR',
        severity: 'danger',
        title: 'تعطل مؤقت في محرك التداول الخلفي',
        body: `تعذر جلب بيانات السوق (${msg.slice(0, 100)}). يعاود المحرك المحاولة تلقائياً.`,
      }).catch(() => undefined);
    }
  }
}

const g = globalThis as unknown as { __cipherBgEngine?: BackgroundTradingEngine };
export function getBackgroundEngine(): BackgroundTradingEngine {
  if (!g.__cipherBgEngine) {
    g.__cipherBgEngine = new BackgroundTradingEngine();
  }
  g.__cipherBgEngine.ensureStarted();
  return g.__cipherBgEngine;
}
