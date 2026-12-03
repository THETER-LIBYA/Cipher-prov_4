import crypto from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import fs from 'fs';
import path from 'path';
import { DEFAULT_EARLY_WEIGHTS, normalizeEarlyWeights } from '../../shared/cx-engine/early-entry';
import {
  DEFAULT_CLASSIC_WEIGHTS,
  normalizeClassicWeights,
  resolveTelemetryMode,
} from '../../shared/cx-engine/analytics';
import type {
  AppNotification,
  BotSettings,
  ClassicFactorWeights,
  EarlyEntryWeights,
  EngineLogEntry,
  PaperPosition,
  PaperWallet,
  SignalTelemetryRecord,
  StrategyWeightSnapshot,
  WalletLedgerEntry,
  WorkerStatusRecord,
} from '../../shared/cx-engine/types';

export const SYSTEM_WORKER_USER_ID = 'system-worker';

const DATA_DIR =
  process.env.VERCEL === '1'
    ? path.join('/tmp', '.cipher-data')
    : path.join(process.cwd(), '.data');
const STORE_FILE = path.join(DATA_DIR, 'cipher-state.json');

function assertUserId(userId: string): string {
  if (!userId || typeof userId !== 'string' || !userId.trim() || userId.length > 128) {
    throw new Error('INVALID_USER_ID');
  }
  return userId.trim();
}

function assertSupabaseOk(
  op: string,
  error: { code?: string; message?: string } | null | undefined
): boolean {
  if (!error) return true;
  if (String(error.message || '') === 'non_lock_table_stub') return false;
  throw new Error(`[supabase:${op}] ${error.message || error.code || 'WRITE_FAILED'}`);
}

export interface PushSubscriptionRecord {
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: string;
}

export interface WorkerLockLease {
  acquired: true;
  lockKey: string;
  ownerId: string;
  workerId: string;
  fencingToken: number;
  expiresAtMs: number;
}

interface LocalStoreSchema {
  wallets: Record<string, PaperWallet>;
  ledger: WalletLedgerEntry[];
  trades: PaperPosition[];
  settings: Record<string, BotSettings>;
  notifications: AppNotification[];
  pushSubscriptions: PushSubscriptionRecord[];
  signals: Record<string, any>;
  engineState: Record<string, WorkerStatusRecord>;
  engineLogs: EngineLogEntry[];
  signalAnalytics: SignalTelemetryRecord[];
  strategyWeights: StrategyWeightSnapshot[];
}

const defaultWallet = (userId: string, initialUsdt = 10000): PaperWallet => ({
  userId,
  balanceUsdt: initialUsdt,
  lockedMarginUsdt: 0,
  realizedPnlUsdt: 0,
  totalFeesUsdt: 0,
  totalFundingUsdt: 0,
  dailyPnlUsdt: 0,
  dailyResetDate: new Date().toISOString().slice(0, 10),
  initialBalanceUsdt: initialUsdt,
  simulationRunId: 'run-1',
  resetAt: null,
  updatedAt: new Date().toISOString(),
});

export const defaultBotSettings = (userId: string): BotSettings => ({
  userId,
  autoTradeEnabled: false,
  executionMode: 'MANUAL',
  emergencyStopped: false,
  emergencyReason: null,
  mode: 'intraday',
  earlyTriggerTf: '15m',
  riskPct: 1,
  maxLeverage: 15,
  maxOpenPositions: 4,
  equalAllocationEnabled: true,
  cashReservePct: 10,
  maxPortfolioHeatPct: 6,
  maxSameSidePositions: 3,
  btcFilterEnabled: true,
  minVolumeUsdt: 25_000_000,
  maxSpreadBps: 8,
  dailyLossLimitUsdt: 500,
  dailyLossLimitPct: 5,
  minLiqSafetyPct: 25,
  allowedSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT'],
  minTier: 'GOOD',
  minScore: 70,
  strongScore: 80,
  watchScore: 62,
  takerFee: 0.0005,
  makerFee: 0.0002,
  slippage: 0.0002,
  tpPcts: [40, 35, 25],
  limitExpireBars: 8,
  cancelChasedAtr: 2.4,
  allowReentry: true,
  reentryCooldownBars: 6,
  trailingStopEnabled: true,
  liquidityRadarGate: true,
  filterFlags: {
    useFvg: true,
    useOb: true,
    useChochBos: true,
    useMomentum: true,
    useOrderFlow: true,
    btcShockBlock: true,
    liquidityRadarGate: true,
  },
  notifyPrefs: {
    browser: true,
    push: true,
    sound: true,
    onOpen: true,
    onClose: true,
    onRisk: true,
    onError: true,
  },
  earlyWeights: { ...DEFAULT_EARLY_WEIGHTS },
  classicWeights: { ...DEFAULT_CLASSIC_WEIGHTS },
  smartProfitShield: true,
  smartTakeProfitEnabled: true,
  smartTakeProfitMinR: 0.6,
  smartTakeProfitPartialPct: 50,
  smartTakeProfitSensitivity: 'balanced',
  updatedAt: new Date().toISOString(),
});

const defaultWorkerStatus = (userId: string): WorkerStatusRecord => ({
  userId,
  workerId: 'main-worker',
  workerStatus: 'STOPPED',
  executionMode: 'MANUAL',
  workerConnected: false,
  supabaseConnected: false,
  lastHeartbeatAt: null,
  lastScanAt: null,
  lastSignalEvalAt: null,
  lastTradeExecAt: null,
  startedAt: null,
  uptimeSec: 0,
  symbolsScanned: 0,
  activeSignalsCount: 0,
  openPositionsCount: 0,
  pendingOrdersCount: 0,
  tradesToday: 0,
  cyclesCompleted: 0,
  lastError: null,
  consecutiveErrors: 0,
  paperTradingStatus: 'جاهز (Paper Trading)',
  updatedAt: new Date().toISOString(),
});

function getSupabaseConfig() {
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const anonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
  const hasUrl = Boolean(url && !url.includes('YOUR_PROJECT_ID'));
  const hasServiceKey = Boolean(serviceKey && !serviceKey.includes('YOUR_SUPABASE_SERVICE_ROLE_KEY'));
  const hasAnonKey = Boolean(anonKey && !anonKey.includes('YOUR_SUPABASE_ANON_KEY'));
  return { url, serviceKey, hasUrl, hasServiceKey, hasAnonKey };
}

let customSupabaseForTests: SupabaseClient | null | undefined;
export function __setSupabaseAdminForTests(client: SupabaseClient | null | undefined) {
  customSupabaseForTests = client;
}

function getSupabaseAdmin(): SupabaseClient | null {
  if (customSupabaseForTests !== undefined) return customSupabaseForTests;
  const cfg = getSupabaseConfig();
  if (!cfg.hasUrl || !cfg.hasServiceKey) return null;
  return createClient(cfg.url, cfg.serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function isDistributedLockRequired(): boolean {
  return (
    process.env.NODE_ENV === 'production' ||
    process.env.REQUIRE_DISTRIBUTED_LOCK === 'true' ||
    getSupabaseConfig().hasUrl ||
    customSupabaseForTests !== undefined
  );
}

export function hasDistributedLockBackend(): boolean {
  return getSupabaseAdmin() !== null;
}

export interface DistributedLockFailureInfo {
  fnName: string;
  code: string;
  message: string;
  missingRpc: boolean;
  at: number;
}

let lastLockFailure: DistributedLockFailureInfo | null = null;
const lockWarnCooldown: Record<string, number> = {};

function recordLockRpcFailure(fnName: string, err: unknown): DistributedLockFailureInfo {
  const code = String((err as { code?: string })?.code || '');
  const message = String((err as { message?: string })?.message || err || 'Unknown lock error');
  const missingRpc =
    code === '42883' ||
    code === 'PGRST202' ||
    /Could not find the function|does not exist|schema cache/i.test(message);
  lastLockFailure = { fnName, code, message, missingRpc, at: Date.now() };
  const key = `${fnName}:${code || 'ERR'}:${missingRpc ? 'missing' : 'err'}`;
  const now = Date.now();
  if (!lockWarnCooldown[key] || now - lockWarnCooldown[key] >= 300_000) {
    lockWarnCooldown[key] = now;
    console.warn(`[repo] Supabase ${fnName} RPC unavailable (fail-closed): ${message}`);
  }
  return lastLockFailure;
}

function loadLocalStore(): LocalStoreSchema {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(STORE_FILE)) {
      const raw = fs.readFileSync(STORE_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        wallets: parsed.wallets || {},
        ledger: parsed.ledger || [],
        trades: parsed.trades || [],
        settings: parsed.settings || {},
        notifications: parsed.notifications || [],
        pushSubscriptions: parsed.pushSubscriptions || [],
        signals: parsed.signals || {},
        engineState: parsed.engineState || {},
        engineLogs: parsed.engineLogs || [],
        signalAnalytics: parsed.signalAnalytics || [],
        strategyWeights: parsed.strategyWeights || [],
      };
    }
  } catch {
    // fallback fresh store
  }
  return {
    wallets: {},
    ledger: [],
    trades: [],
    settings: {},
    notifications: [],
    pushSubscriptions: [],
    signals: {},
    engineState: {},
    engineLogs: [],
    signalAnalytics: [],
    strategyWeights: [],
  };
}

let writeQueue = Promise.resolve();
function saveLocalStore(store: LocalStoreSchema) {
  writeQueue = writeQueue.then(async () => {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = `${STORE_FILE}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
      fs.renameSync(tmp, STORE_FILE);
    } catch (e) {
      console.error('[repo] saveLocalStore error:', e);
    }
  });
}

const g = globalThis as unknown as { __cipherLocalStore?: LocalStoreSchema };
function getLocal(): LocalStoreSchema {
  if (!g.__cipherLocalStore) {
    g.__cipherLocalStore = loadLocalStore();
  }
  return g.__cipherLocalStore;
}

export async function __resetLocalStoreForTests() {
  await writeQueue.catch(() => undefined);
  g.__cipherLocalStore = undefined;
}

const mapWalletRow = (r: any, localFallback?: PaperWallet): PaperWallet => ({
  userId: r.user_id,
  balanceUsdt: Number(r.balance_usdt),
  lockedMarginUsdt: Number(r.locked_margin_usdt),
  realizedPnlUsdt: Number(r.realized_pnl_usdt),
  totalFeesUsdt: Number(r.total_fees_usdt),
  totalFundingUsdt: Number(r.total_funding_usdt),
  dailyPnlUsdt: Number(r.daily_pnl_usdt),
  dailyResetDate: String(r.daily_reset_date),
  initialBalanceUsdt: Number(r.initial_balance_usdt),
  simulationRunId: r.simulation_run_id || localFallback?.simulationRunId || 'run-1',
  resetAt: r.reset_at ? String(r.reset_at) : (localFallback?.resetAt ?? null),
  updatedAt: String(r.updated_at),
});

const mapTradeRow = (r: any): PaperPosition => ({
  id: r.id,
  userId: r.user_id,
  idempotencyKey: r.idempotency_key,
  symbol: r.symbol,
  side: r.side,
  orderType: r.order_type,
  status: r.status,
  score: Number(r.score),
  tier: r.tier,
  mode: r.mode,
  entryKind: r.entry_kind || r.meta_json?.entryKind || 'CONFIRMED_ENTRY',
  simulationRunId: r.simulation_run_id || r.meta_json?.simulationRunId || 'run-1',
  archivedAt: r.archived_at ? String(r.archived_at) : (r.meta_json?.archivedAt ?? null),
  entryPrice: Number(r.entry_price),
  stopLoss: Number(r.stop_loss),
  stopCurrent: Number(r.stop_current),
  liqPrice: Number(r.liq_price),
  markPriceLast: Number(r.mark_price_last ?? r.entry_price),
  maintenanceMarginRate: Number(r.maintenance_margin_rate),
  maintenanceMarginUsdt: Number(r.maintenance_margin_usdt),
  leverage: Number(r.leverage),
  qty: Number(r.qty),
  remainingQty: Number(r.remaining_qty),
  notionalUsdt: Number(r.notional_usdt),
  marginUsdt: Number(r.margin_usdt),
  tps: Array.isArray(r.tps_json) ? r.tps_json : [],
  feesUsdt: Number(r.fees_usdt),
  slippageUsdt: Number(r.slippage_usdt),
  fundingUsdt: Number(r.funding_usdt),
  realizedPnlUsdt: Number(r.realized_pnl_usdt),
  netPnlUsdt: Number(r.net_pnl_usdt),
  rMultiple: r.r_multiple != null ? Number(r.r_multiple) : null,
  outcome: r.outcome ?? null,
  exitPrice: r.exit_price != null ? Number(r.exit_price) : null,
  lastFundingTs: Number(r.last_funding_ts || 0),
  safetyBufferPct: Number(r.safety_buffer_pct || 0),
  liqWarningSent: Boolean(r.liq_warning_sent ?? r.meta_json?.liqWarningSent),
  openedAt: String(r.opened_at),
  filledAt: r.filled_at ? String(r.filled_at) : null,
  closedAt: r.closed_at ? String(r.closed_at) : null,
  expiresAt: r.expires_at ? String(r.expires_at) : (r.meta_json?.expiresAt ?? null),
  meta: r.meta_json || {},
});

const mapSettingsRow = (r: any, localFallback?: BotSettings): BotSettings => {
  const autoTradeEnabled = Boolean(r.auto_trade_enabled);
  return {
    userId: r.user_id,
    autoTradeEnabled,
    executionMode:
      r.execution_mode === 'AUTO' || r.execution_mode === 'MANUAL'
        ? r.execution_mode
        : localFallback?.executionMode || (autoTradeEnabled ? 'AUTO' : 'MANUAL'),
    emergencyStopped: Boolean(r.emergency_stopped),
    emergencyReason: r.emergency_reason ?? null,
    mode: r.mode || localFallback?.mode || 'intraday',
    earlyTriggerTf: r.early_trigger_tf || localFallback?.earlyTriggerTf || '15m',
    riskPct: Number(r.risk_pct),
    maxLeverage: Number(r.max_leverage),
    maxOpenPositions: Number(r.max_open_positions),
    equalAllocationEnabled:
      r.equal_allocation_enabled != null
        ? Boolean(r.equal_allocation_enabled)
        : (localFallback?.equalAllocationEnabled ?? true),
    cashReservePct:
      r.cash_reserve_pct != null
        ? Number(r.cash_reserve_pct)
        : (localFallback?.cashReservePct ?? 10),
    maxPortfolioHeatPct:
      r.max_portfolio_heat_pct != null
        ? Number(r.max_portfolio_heat_pct)
        : (localFallback?.maxPortfolioHeatPct ?? 6),
    maxSameSidePositions:
      r.max_same_side_positions != null
        ? Number(r.max_same_side_positions)
        : (localFallback?.maxSameSidePositions ?? 3),
    btcFilterEnabled:
      r.btc_filter_enabled != null
        ? Boolean(r.btc_filter_enabled)
        : (localFallback?.btcFilterEnabled ?? true),
    minVolumeUsdt:
      r.min_volume_usdt != null
        ? Number(r.min_volume_usdt)
        : (localFallback?.minVolumeUsdt ?? 25_000_000),
    maxSpreadBps:
      r.max_spread_bps != null
        ? Number(r.max_spread_bps)
        : (localFallback?.maxSpreadBps ?? 8),
    dailyLossLimitUsdt: Number(r.daily_loss_limit_usdt),
    dailyLossLimitPct: Number(r.daily_loss_limit_pct),
    minLiqSafetyPct: Number(r.min_liq_safety_pct),
    allowedSymbols: Array.isArray(r.allowed_symbols) ? r.allowed_symbols : [],
    minTier: r.min_tier || 'GOOD',
    minScore: Number(r.min_score),
    strongScore: Number(r.strong_score),
    watchScore: Number(r.watch_score),
    takerFee: Number(r.taker_fee),
    makerFee: Number(r.maker_fee),
    slippage: Number(r.slippage),
    tpPcts: Array.isArray(r.tp_pcts_json) && r.tp_pcts_json.length === 3
      ? [Number(r.tp_pcts_json[0]), Number(r.tp_pcts_json[1]), Number(r.tp_pcts_json[2])]
      : (localFallback?.tpPcts ?? [40, 35, 25]),
    limitExpireBars:
      r.limit_expire_bars != null
        ? Number(r.limit_expire_bars)
        : (localFallback?.limitExpireBars ?? 8),
    cancelChasedAtr:
      r.cancel_chased_atr != null
        ? Number(r.cancel_chased_atr)
        : (localFallback?.cancelChasedAtr ?? 2.4),
    allowReentry:
      r.allow_reentry != null
        ? Boolean(r.allow_reentry)
        : (localFallback?.allowReentry ?? true),
    reentryCooldownBars:
      r.reentry_cooldown_bars != null
        ? Number(r.reentry_cooldown_bars)
        : (localFallback?.reentryCooldownBars ?? 6),
    trailingStopEnabled:
      r.trailing_stop_enabled != null
        ? Boolean(r.trailing_stop_enabled)
        : (localFallback?.trailingStopEnabled ?? true),
    liquidityRadarGate: (() => {
      const raw = (r.filter_flags_json && typeof r.filter_flags_json === 'object') ? r.filter_flags_json : {};
      if (typeof raw.__liquidityRadarGate === 'boolean') return raw.__liquidityRadarGate;
      if (typeof raw.liquidityRadarGate === 'boolean') return raw.liquidityRadarGate;
      return localFallback?.liquidityRadarGate ?? true;
    })(),
    filterFlags: (() => {
      const defaults = defaultBotSettings(r.user_id).filterFlags;
      const raw = (r.filter_flags_json && typeof r.filter_flags_json === 'object') ? r.filter_flags_json : {};
      const { __liquidityRadarGate, __classicWeights, ...cleanRaw } = raw;
      const radar =
        typeof __liquidityRadarGate === 'boolean'
          ? __liquidityRadarGate
          : typeof cleanRaw.liquidityRadarGate === 'boolean'
            ? cleanRaw.liquidityRadarGate
            : (localFallback?.liquidityRadarGate ?? true);
      return {
        ...defaults,
        ...(localFallback?.filterFlags || {}),
        ...cleanRaw,
        liquidityRadarGate: radar,
      };
    })(),
    notifyPrefs: r.notify_prefs_json || localFallback?.notifyPrefs || defaultBotSettings(r.user_id).notifyPrefs,
    earlyWeights: normalizeEarlyWeights(r.early_weights_json || localFallback?.earlyWeights || DEFAULT_EARLY_WEIGHTS),
    classicWeights: (() => {
      const raw = (r.filter_flags_json && typeof r.filter_flags_json === 'object') ? r.filter_flags_json : {};
      return normalizeClassicWeights(
        raw.__classicWeights || localFallback?.classicWeights || DEFAULT_CLASSIC_WEIGHTS
      );
    })(),
    smartProfitShield:
      r.smart_profit_shield != null
        ? Boolean(r.smart_profit_shield)
        : (localFallback?.smartProfitShield ?? true),
    smartTakeProfitEnabled:
      r.smart_tp_enabled != null
        ? Boolean(r.smart_tp_enabled)
        : (localFallback?.smartTakeProfitEnabled ?? true),
    smartTakeProfitMinR:
      r.smart_tp_min_r != null
        ? Number(r.smart_tp_min_r)
        : (localFallback?.smartTakeProfitMinR ?? 0.6),
    smartTakeProfitPartialPct:
      r.smart_tp_partial_pct != null
        ? Number(r.smart_tp_partial_pct)
        : (localFallback?.smartTakeProfitPartialPct ?? 50),
    smartTakeProfitSensitivity:
      r.smart_tp_sensitivity || localFallback?.smartTakeProfitSensitivity || 'balanced',
    updatedAt: String(r.updated_at),
  };
};

export const repo = {
  isSupabaseConfigured(): boolean {
    return getSupabaseAdmin() !== null;
  },

  isDistributedLockRequired(): boolean {
    return isDistributedLockRequired();
  },

  hasDistributedLockBackend(): boolean {
    return hasDistributedLockBackend();
  },

  getLastDistributedLockFailure(): DistributedLockFailureInfo | null {
    return lastLockFailure;
  },

  async inspectSupabase() {
    const cfg = getSupabaseConfig();
    const sb = getSupabaseAdmin();
    if (!sb) {
      const missingServiceKey = cfg.hasUrl && !cfg.hasServiceKey;
      return {
        configured: false,
        serviceRoleConfigured: cfg.hasServiceKey,
        missingServiceKey,
        connected: false,
        schemaReady: false,
        mode: 'local-persistent-store',
        tables: {},
        pendingV3Schema: false,
        pendingV4Schema: false,
        message: missingServiceKey
          ? 'تم إدخال رابط Supabase لكن مفتاح SUPABASE_SERVICE_ROLE_KEY مفقود — يلزم إضافته في بيئة الخادم لمنع تعارض RLS.'
          : 'لم يتم إدخال مفاتيح Supabase في متغيرات البيئة بعد — يعمل النظام حالياً بالتخزين المحلي الآمن.',
      };
    }

    const coreTables = [
      'cx_wallets',
      'cx_wallet_ledger',
      'cx_paper_trades',
      'cx_bot_settings',
      'cx_notifications',
      'cx_push_subscriptions',
      'cx_signals',
    ];
    const v3Tables = [
      'cx_engine_state',
      'cx_engine_logs',
      'cx_signal_analytics',
      'cx_strategy_weights',
    ];

    const tables: Record<string, { exists: boolean; error?: string }> = {};
    let coreOk = true;
    let v3Ok = true;

    for (const tbl of coreTables) {
      const { error } = await sb.from(tbl).select('*', { head: true, count: 'exact' });
      tables[tbl] = error ? { exists: false, error: error.message } : { exists: true };
      if (error) coreOk = false;
    }

    for (const tbl of v3Tables) {
      const { error } = await sb.from(tbl).select('*', { head: true, count: 'exact' });
      tables[tbl] = error ? { exists: false, error: error.message } : { exists: true };
      if (error) v3Ok = false;
    }

    let extraColsReady = true;
    const columnProbes: Array<{ table: string; cols: string; criticalV3: boolean }> = [
      {
        table: 'cx_wallets',
        cols: 'user_id, balance_usdt, locked_margin_usdt, initial_balance_usdt, simulation_run_id, reset_at',
        criticalV3: true,
      },
      {
        table: 'cx_paper_trades',
        cols: 'id, entry_kind, simulation_run_id, archived_at, expires_at',
        criticalV3: true,
      },
      {
        table: 'cx_bot_settings',
        cols: 'user_id, execution_mode, equal_allocation_enabled, cash_reserve_pct, early_trigger_tf, tp_pcts_json, smart_profit_shield, smart_tp_enabled, max_portfolio_heat_pct',
        criticalV3: true,
      },
    ];
    for (const probe of columnProbes) {
      if (tables[probe.table]?.exists) {
        const { error: colErr } = await sb.from(probe.table).select(probe.cols).limit(1);
        if (colErr) {
          extraColsReady = false;
          if (probe.criticalV3) v3Ok = false;
          tables[`${probe.table}_columns`] = { exists: false, error: colErr.message };
        }
      }
    }

    const v4TablesList = [
      'cx_profiles',
      'cx_subscription_plans',
      'cx_activation_codes',
      'cx_subscriptions',
      'cx_activation_events',
      'cx_exchange_connections',
      'cx_live_settings',
      'cx_live_account_snapshots',
      'cx_live_positions',
      'cx_live_orders',
      'cx_payment_records',
      'cx_audit_logs',
    ];

    let v4Ok = true;
    for (const tbl of [...v4TablesList, 'cx_worker_locks']) {
      const { error } = await sb.from(tbl).select('*', { head: true, count: 'exact' });
      tables[tbl] = error ? { exists: false, error: error.message } : { exists: true };
      if (error) v4Ok = false;
    }

    const v4ColumnProbes = [
      {
        table: 'cx_live_positions',
        cols: 'id, protected_qty, tp_order_ids_json, funding_fees_usdt, reconciliation_status, reconciliation_note, fee_unknown, protection_status',
      },
      {
        table: 'cx_live_orders',
        cols: 'id, filled_avg_price, fee_unknown, expires_at',
      },
    ];
    for (const probe of v4ColumnProbes) {
      if (tables[probe.table]?.exists) {
        const { error: colErr } = await sb.from(probe.table).select(probe.cols).limit(1);
        if (colErr) {
          v4Ok = false;
          tables[`${probe.table}_columns`] = { exists: false, error: colErr.message };
        }
      }
    }

    // Probe cx_apply_wallet_op without mutating any row (invalid op triggers early validation if RPC exists)
    const { error: walletRpcErr } = await sb.rpc('cx_apply_wallet_op', {
      p_user_id: '__schema_probe__',
      p_idempotency_key: '__schema_probe__',
      p_op_type: '__SCHEMA_PROBE__',
      p_symbol: null,
      p_position_id: null,
      p_balance_delta: 0,
      p_margin_delta: 0,
      p_realized_delta: 0,
      p_fee_delta: 0,
      p_funding_delta: 0,
      p_note: 'probe',
    });
    const walletRpcMissing = Boolean(
      walletRpcErr &&
        (String((walletRpcErr as { code?: string }).code || '') === '42883' ||
          String((walletRpcErr as { code?: string }).code || '') === 'PGRST202' ||
          /Could not find the function|does not exist|schema cache/i.test(String(walletRpcErr.message || '')))
    );
    tables.cx_apply_wallet_op = walletRpcMissing
      ? { exists: false, error: walletRpcErr?.message }
      : { exists: true };
    if (walletRpcMissing) coreOk = false;

    const { error: rpcProbeErr } = await sb.rpc('cx_verify_worker_lock', {
      p_lock_key: '__schema_probe__',
      p_owner_id: '__probe__',
      p_fencing_token: 1,
    });
    tables.cx_worker_lock_rpcs = rpcProbeErr
      ? { exists: false, error: rpcProbeErr.message }
      : { exists: true };
    if (rpcProbeErr) v4Ok = false;

    const allOk = coreOk && v3Ok && extraColsReady;
    const allV4Ok = allOk && v4Ok;
    return {
      configured: true,
      serviceRoleConfigured: true,
      missingServiceKey: false,
      connected: coreOk,
      schemaReady: allV4Ok,
      pendingV3Schema: !v3Ok || !extraColsReady,
      pendingV4Schema: !v4Ok,
      mode: allV4Ok
        ? 'supabase-v4'
        : allOk
          ? 'supabase-v4-migration-pending'
          : coreOk
            ? 'supabase-v3-migration-pending'
            : 'supabase-schema-pending',
      tables,
      message: allV4Ok
        ? 'متصل بـ Supabase عبر Service Role وجميع جداول المنصة (24 جدولاً) والأعمدة والدوال جاهزة وتعمل.'
        : allOk
          ? 'جداول v1–v3 متصلة وتعمل، وتوجد جداول أو أعمدة المنصة v4 في supabase/schema.sql يُنصح بتنفيذها في SQL Editor.'
          : coreOk
            ? 'الجداول الأساسية متصلة وتعمل، وتوجد جداول أو أعمدة v3/v4 في supabase/schema.sql يُنصح بتنفيذها في SQL Editor.'
            : 'تم الاتصال بـ Supabase لكن بعض الجداول أو الأعمدة غير محدثة — نفّذ ملف supabase/schema.sql في SQL Editor.',
    };
  },

  async getWallet(userId: string): Promise<PaperWallet> {
    userId = assertUserId(userId);
    const store = getLocal();
    const localFallback = store.wallets[userId];
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb
        .from('cx_wallets')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle();
      if (assertSupabaseOk('getWallet.select', error)) {
        if (data) {
          const w = mapWalletRow(data, localFallback);
          const today = new Date().toISOString().slice(0, 10);
          if (w.dailyResetDate !== today) {
            const { error: resetErr } = await sb
              .from('cx_wallets')
              .update({ daily_pnl_usdt: 0, daily_reset_date: today })
              .eq('user_id', userId);
            assertSupabaseOk('getWallet.dailyReset', resetErr);
            w.dailyPnlUsdt = 0;
            w.dailyResetDate = today;
          }
          store.wallets[userId] = w;
          return w;
        }
        const fresh = defaultWallet(userId);
        const { error: insErr } = await sb.from('cx_wallets').upsert({ user_id: userId });
        assertSupabaseOk('getWallet.init', insErr);
        store.wallets[userId] = fresh;
        saveLocalStore(store);
        return fresh;
      }
    }

    if (!store.wallets[userId]) {
      store.wallets[userId] = defaultWallet(userId);
      store.ledger.unshift({
        id: `init-${Date.now()}`,
        userId,
        idempotencyKey: `init:${userId}`,
        opType: 'INIT',
        symbol: null,
        positionId: null,
        amountUsdt: 10000,
        balanceAfterUsdt: 10000,
        note: 'تهيئة المحفظة التجريبية برصيد 10,000 USDT',
        createdAt: new Date().toISOString(),
      });
      saveLocalStore(store);
    }
    const w = store.wallets[userId];
    const today = new Date().toISOString().slice(0, 10);
    if (w.dailyResetDate !== today) {
      w.dailyPnlUsdt = 0;
      w.dailyResetDate = today;
      saveLocalStore(store);
    }
    return w;
  },

  async applyWalletOp(params: {
    userId: string;
    idempotencyKey: string;
    opType: string;
    symbol?: string | null;
    positionId?: string | null;
    balanceDelta: number;
    marginDelta: number;
    realizedDelta: number;
    feeDelta: number;
    fundingDelta: number;
    note: string;
  }): Promise<{ applied: boolean; duplicate: boolean; wallet: PaperWallet }> {
    const ALLOWED_WALLET_OPS = new Set([
      'INIT',
      'SET_CAPITAL',
      'RESET_WALLET',
      'RESET_SIMULATION',
      'OPEN_TRADE',
      'MARGIN_LOCK',
      'OPEN_FEE',
      'PARTIAL_TP',
      'SMART_TP',
      'CLOSE_PNL',
      'LIQUIDATION',
      'MARGIN_RELEASE',
      'FUNDING',
    ]);
    const UNBACKED_EXEMPT_OPS = new Set(['CLOSE_PNL', 'LIQUIDATION', 'FUNDING', 'OPEN_FEE', 'SMART_TP']);

    if (!params.userId || !params.userId.trim() || params.userId.length > 128) {
      throw new Error('INVALID_USER_ID');
    }
    if (!params.idempotencyKey || !params.idempotencyKey.trim() || params.idempotencyKey.length > 256) {
      throw new Error('INVALID_IDEMPOTENCY_KEY');
    }
    if (!ALLOWED_WALLET_OPS.has(params.opType)) {
      throw new Error('INVALID_OP_TYPE');
    }
    const numericDeltas = [
      params.balanceDelta,
      params.marginDelta,
      params.realizedDelta,
      params.feeDelta,
      params.fundingDelta,
    ];
    if (numericDeltas.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
      throw new Error('INVALID_NUMERIC_DELTA');
    }

    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb.rpc('cx_apply_wallet_op', {
        p_user_id: params.userId,
        p_idempotency_key: params.idempotencyKey,
        p_op_type: params.opType,
        p_symbol: params.symbol ?? null,
        p_position_id: params.positionId ?? null,
        p_balance_delta: params.balanceDelta,
        p_margin_delta: params.marginDelta,
        p_realized_delta: params.realizedDelta,
        p_fee_delta: params.feeDelta,
        p_funding_delta: params.fundingDelta,
        p_note: params.note,
      });
      if (error) {
        const msg = String(error.message || '');
        if (/INSUFFICIENT_|INVALID_/.test(msg)) {
          throw new Error(msg);
        }
        if (msg !== 'non_lock_table_stub') {
          throw new Error(`[supabase:applyWalletOp] ${msg || error.code || 'RPC_FAILED'}`);
        }
      } else if (data) {
        const wallet = await this.getWallet(params.userId);
        return { applied: Boolean(data.applied), duplicate: Boolean(data.duplicate), wallet };
      }
    }

    const store = getLocal();
    const wallet = await this.getWallet(params.userId);
    const exists = store.ledger.some(
      (e) => e.userId === params.userId && e.idempotencyKey === params.idempotencyKey
    );
    if (exists) {
      return { applied: false, duplicate: true, wallet };
    }

    const today = new Date().toISOString().slice(0, 10);
    if (wallet.dailyResetDate < today) {
      wallet.dailyPnlUsdt = 0;
      wallet.dailyResetDate = today;
    }

    if (wallet.balanceUsdt + params.balanceDelta < -0.01 && !UNBACKED_EXEMPT_OPS.has(params.opType)) {
      throw new Error('INSUFFICIENT_BALANCE');
    }

    const nextBalance = Math.max(0, +(wallet.balanceUsdt + params.balanceDelta).toFixed(6));
    const nextMargin = Math.max(0, +(wallet.lockedMarginUsdt + params.marginDelta).toFixed(6));

    if ((params.opType === 'OPEN_TRADE' || params.opType === 'MARGIN_LOCK') && nextMargin > nextBalance + 0.01) {
      throw new Error('INSUFFICIENT_AVAILABLE_MARGIN');
    }

    wallet.balanceUsdt = nextBalance;
    wallet.lockedMarginUsdt = nextMargin;
    wallet.realizedPnlUsdt = +(wallet.realizedPnlUsdt + params.realizedDelta).toFixed(6);
    wallet.dailyPnlUsdt = +(wallet.dailyPnlUsdt + params.realizedDelta).toFixed(6);
    wallet.totalFeesUsdt = +(wallet.totalFeesUsdt + params.feeDelta).toFixed(6);
    wallet.totalFundingUsdt = +(wallet.totalFundingUsdt + params.fundingDelta).toFixed(6);
    wallet.updatedAt = new Date().toISOString();

    store.ledger.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      userId: params.userId,
      idempotencyKey: params.idempotencyKey,
      opType: params.opType,
      symbol: params.symbol ?? null,
      positionId: params.positionId ?? null,
      amountUsdt: params.balanceDelta,
      balanceAfterUsdt: wallet.balanceUsdt,
      note: params.note,
      createdAt: new Date().toISOString(),
    });
    if (store.ledger.length > 500) store.ledger.length = 500;
    saveLocalStore(store);

    return { applied: true, duplicate: false, wallet };
  },

  /**
   * Adjusts Paper Trading Capital safely WITHOUT erasing or corrupting closed trade history.
   */
  async setInitialCapital(
    userId: string,
    newCapitalUsdt: number
  ): Promise<PaperWallet> {
    userId = assertUserId(userId);
    const cleanCap = Math.max(10, Math.min(100_000_000, Number(newCapitalUsdt) || 10000));
    const current = await this.getWallet(userId);
    const oldInitial = current.initialBalanceUsdt || 10000;
    const oldBalance = current.balanceUsdt ?? oldInitial;
    const capitalDelta = +(cleanCap - oldBalance).toFixed(6);
    // Set active wallet balance cleanly to the chosen capital (preserving any locked margin on live positions)
    // and reset session PnL/fee/funding/daily counters so daily loss limits & equity match the new capital
    // without deleting or archiving closed trade history.
    const nextBalance = Math.max(current.lockedMarginUsdt || 0, +cleanCap.toFixed(6));
    const nowIso = new Date().toISOString();
    const today = nowIso.slice(0, 10);
    const idem = `setcap:${userId}:${cleanCap}:${Date.now()}`;

    const sb = getSupabaseAdmin();
    if (sb) {
      const { error: wErr } = await sb
        .from('cx_wallets')
        .upsert(
          {
            user_id: userId,
            balance_usdt: nextBalance,
            initial_balance_usdt: cleanCap,
            realized_pnl_usdt: 0,
            total_fees_usdt: 0,
            total_funding_usdt: 0,
            daily_pnl_usdt: 0,
            daily_reset_date: today,
            updated_at: nowIso,
          },
          { onConflict: 'user_id' }
        );
      assertSupabaseOk('setInitialCapital.upsertWallet', wErr);
      const { error: lErr } = await sb.from('cx_wallet_ledger').insert({
        user_id: userId,
        idempotency_key: idem,
        op_type: 'SET_CAPITAL',
        symbol: null,
        position_id: null,
        amount_usdt: capitalDelta,
        balance_after_usdt: nextBalance,
        note: `ضبط رصيد المحفظة من ${oldBalance.toFixed(2)}$ إلى ${nextBalance.toFixed(2)}$ (رأس المال ${cleanCap.toFixed(2)}$، مع الحفاظ على سجل الصفقات)`,
      });
      assertSupabaseOk('setInitialCapital.insertLedger', lErr);
    }

    const store = getLocal();
    const w = await this.getWallet(userId);
    w.initialBalanceUsdt = cleanCap;
    w.balanceUsdt = nextBalance;
    w.realizedPnlUsdt = 0;
    w.totalFeesUsdt = 0;
    w.totalFundingUsdt = 0;
    w.dailyPnlUsdt = 0;
    w.dailyResetDate = today;
    w.updatedAt = nowIso;
    store.wallets[userId] = w;
    store.ledger.unshift({
      id: `cap-${Date.now()}`,
      userId,
      idempotencyKey: idem,
      opType: 'SET_CAPITAL',
      symbol: null,
      positionId: null,
      amountUsdt: capitalDelta,
      balanceAfterUsdt: nextBalance,
      note: `ضبط رصيد المحفظة من ${oldBalance.toFixed(2)}$ إلى ${nextBalance.toFixed(2)}$ (رأس المال ${cleanCap.toFixed(2)}$، مع الحفاظ على سجل الصفقات)`,
      createdAt: nowIso,
    });
    saveLocalStore(store);
    return w;
  },

  /**
   * Resets Paper Wallet cleanly for a fresh simulation run while archiving previous history.
   */
  async resetSimulation(
    userId: string,
    opts?: { archiveHistory?: boolean; newInitialCapital?: number }
  ): Promise<PaperWallet> {
    userId = assertUserId(userId);
    const archiveHistory = opts?.archiveHistory !== false;
    const current = await this.getWallet(userId);
    const targetCapital = Math.max(
      10,
      Math.min(100_000_000, Number(opts?.newInitialCapital ?? current.initialBalanceUsdt ?? 10000))
    );
    const nowIso = new Date().toISOString();
    const today = nowIso.slice(0, 10);
    const newRunId = `run-${Date.now().toString(36)}`;
    const sb = getSupabaseAdmin();

    if (sb) {
      // Cancel open/pending positions
      const { error: cancelErr } = await sb
        .from('cx_paper_trades')
        .update({ status: 'CANCELLED', outcome: 'WALLET_RESET', closed_at: nowIso })
        .eq('user_id', userId)
        .in('status', ['OPEN', 'PENDING']);
      assertSupabaseOk('resetSimulation.cancelTrades', cancelErr);

      // Archive completed/previous trades if column exists
      if (archiveHistory) {
        const { error: archErr } = await sb
          .from('cx_paper_trades')
          .update({ archived_at: nowIso })
          .eq('user_id', userId)
          .is('archived_at', null);
        if (archErr && !/archived_at|42703/i.test(archErr.message)) {
          assertSupabaseOk('resetSimulation.archiveTrades', archErr);
        }
      }

      const walletRow: Record<string, any> = {
        user_id: userId,
        balance_usdt: targetCapital,
        locked_margin_usdt: 0,
        realized_pnl_usdt: 0,
        total_fees_usdt: 0,
        total_funding_usdt: 0,
        daily_pnl_usdt: 0,
        daily_reset_date: today,
        initial_balance_usdt: targetCapital,
        simulation_run_id: newRunId,
        reset_at: nowIso,
        updated_at: nowIso,
      };
      let { error } = await sb.from('cx_wallets').upsert(walletRow);
      if (error && /simulation_run_id|reset_at|42703/i.test(error.message)) {
        delete walletRow.simulation_run_id;
        delete walletRow.reset_at;
        ({ error } = await sb.from('cx_wallets').upsert(walletRow));
      }
      assertSupabaseOk('resetSimulation.upsertWallet', error);

      const { error: ledgerErr } = await sb.from('cx_wallet_ledger').insert({
        user_id: userId,
        idempotency_key: `reset:${userId}:${Date.now()}`,
        op_type: 'RESET_SIMULATION',
        symbol: null,
        position_id: null,
        amount_usdt: targetCapital,
        balance_after_usdt: targetCapital,
        note: `بدء محاكاة جديدة برصيد ${targetCapital.toFixed(2)} USDT (${archiveHistory ? 'مع أرشفة السجل السابق' : 'دون أرشفة'})`,
      });
      assertSupabaseOk('resetSimulation.insertLedger', ledgerErr);
    }

    const store = getLocal();
    for (const tr of store.trades) {
      if (tr.userId !== userId) continue;
      if (tr.status === 'OPEN' || tr.status === 'PENDING') {
        tr.status = 'CANCELLED';
        tr.outcome = 'WALLET_RESET';
        tr.closedAt = nowIso;
      }
      if (archiveHistory && !tr.archivedAt) {
        tr.archivedAt = nowIso;
      }
    }
    const fresh = defaultWallet(userId, targetCapital);
    fresh.simulationRunId = newRunId;
    fresh.resetAt = nowIso;
    store.wallets[userId] = fresh;
    store.ledger.unshift({
      id: `reset-${Date.now()}`,
      userId,
      idempotencyKey: `reset:${userId}:${Date.now()}`,
      opType: 'RESET_SIMULATION',
      symbol: null,
      positionId: null,
      amountUsdt: targetCapital,
      balanceAfterUsdt: targetCapital,
      note: `بدء محاكاة جديدة برصيد ${targetCapital.toFixed(2)} USDT (${archiveHistory ? 'مع أرشفة السجل السابق' : 'دون أرشفة'})`,
      createdAt: nowIso,
    });
    saveLocalStore(store);
    return fresh;
  },

  async resetPaperWallet(userId: string): Promise<PaperWallet> {
    userId = assertUserId(userId);
    return this.resetSimulation(userId, { archiveHistory: true });
  },

  async getLedger(userId: string, limit = 80): Promise<WalletLedgerEntry[]> {
    userId = assertUserId(userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb
        .from('cx_wallet_ledger')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(limit);
      if (assertSupabaseOk('getLedger', error) && data) {
        return data.map((r: any) => ({
          id: r.id,
          userId: r.user_id,
          idempotencyKey: r.idempotency_key,
          opType: r.op_type,
          symbol: r.symbol,
          positionId: r.position_id,
          amountUsdt: Number(r.amount_usdt),
          balanceAfterUsdt: Number(r.balance_after_usdt),
          note: r.note || '',
          createdAt: String(r.created_at),
        }));
      }
    }
    return getLocal().ledger.filter((x) => x.userId === userId).slice(0, limit);
  },

  async getTrades(userId: string, includeArchived = false): Promise<PaperPosition[]> {
    userId = assertUserId(userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb
        .from('cx_paper_trades')
        .select('*')
        .eq('user_id', userId)
        .order('opened_at', { ascending: false })
        .limit(250);
      if (assertSupabaseOk('getTrades', error) && data) {
        const mapped = data.map(mapTradeRow);
        return includeArchived ? mapped : mapped.filter((t) => !t.archivedAt);
      }
    }
    const localList = getLocal()
      .trades.filter((t) => t.userId === userId)
      .sort((a, b) => new Date(b.openedAt).getTime() - new Date(a.openedAt).getTime())
      .slice(0, 250);
    return includeArchived ? localList : localList.filter((t) => !t.archivedAt);
  },

  async upsertTrade(pos: PaperPosition): Promise<{ inserted: boolean; trade: PaperPosition }> {
    assertUserId(pos.userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data: existing, error: selErr } = await sb
        .from('cx_paper_trades')
        .select('id')
        .eq('user_id', pos.userId)
        .eq('idempotency_key', pos.idempotencyKey)
        .maybeSingle();
      assertSupabaseOk('upsertTrade.select', selErr);

      const baseRow: Record<string, any> = {
        id: pos.id,
        user_id: pos.userId,
        idempotency_key: pos.idempotencyKey,
        symbol: pos.symbol,
        side: pos.side,
        order_type: pos.orderType,
        status: pos.status,
        score: pos.score,
        tier: pos.tier,
        mode: pos.mode,
        entry_kind: pos.entryKind || 'CONFIRMED_ENTRY',
        simulation_run_id: pos.simulationRunId || 'run-1',
        archived_at: pos.archivedAt ?? null,
        entry_price: pos.entryPrice,
        stop_loss: pos.stopLoss,
        stop_current: pos.stopCurrent,
        liq_price: pos.liqPrice,
        mark_price_last: pos.markPriceLast,
        maintenance_margin_rate: pos.maintenanceMarginRate,
        maintenance_margin_usdt: pos.maintenanceMarginUsdt,
        leverage: pos.leverage,
        qty: pos.qty,
        remaining_qty: pos.remainingQty,
        notional_usdt: pos.notionalUsdt,
        margin_usdt: pos.marginUsdt,
        tps_json: pos.tps,
        fees_usdt: pos.feesUsdt,
        slippage_usdt: pos.slippageUsdt,
        funding_usdt: pos.fundingUsdt,
        realized_pnl_usdt: pos.realizedPnlUsdt,
        net_pnl_usdt: pos.netPnlUsdt,
        r_multiple: pos.rMultiple,
        outcome: pos.outcome,
        exit_price: pos.exitPrice,
        last_funding_ts: pos.lastFundingTs,
        safety_buffer_pct: pos.safetyBufferPct,
        liq_warning_sent: Boolean(pos.liqWarningSent),
        opened_at: pos.openedAt,
        filled_at: pos.filledAt,
        closed_at: pos.closedAt,
        expires_at: pos.expiresAt ?? null,
        meta_json: {
          ...(pos.meta || {}),
          liqWarningSent: Boolean(pos.liqWarningSent),
          expiresAt: pos.expiresAt ?? null,
          entryKind: pos.entryKind || 'CONFIRMED_ENTRY',
          simulationRunId: pos.simulationRunId || 'run-1',
          archivedAt: pos.archivedAt ?? null,
        },
      };
      let { error } = await sb.from('cx_paper_trades').upsert(baseRow, { onConflict: 'id' });
      if (error && /entry_kind|simulation_run_id|archived_at|expires_at|schema cache|42703/i.test(error.message)) {
        delete baseRow.entry_kind;
        delete baseRow.simulation_run_id;
        delete baseRow.archived_at;
        if (/expires_at/i.test(error.message)) delete baseRow.expires_at;
        ({ error } = await sb.from('cx_paper_trades').upsert(baseRow, { onConflict: 'id' }));
      }
      if (assertSupabaseOk('upsertTrade.upsert', error)) {
        return { inserted: !existing, trade: pos };
      }
    }

    const store = getLocal();
    const idx = store.trades.findIndex((t) => t.id === pos.id);
    if (idx >= 0) {
      store.trades[idx] = pos;
      saveLocalStore(store);
      return { inserted: false, trade: pos };
    }
    const dup = store.trades.find(
      (t) => t.userId === pos.userId && t.idempotencyKey === pos.idempotencyKey
    );
    if (dup) return { inserted: false, trade: dup };
    store.trades.unshift(pos);
    if (store.trades.length > 350) store.trades.length = 350;
    saveLocalStore(store);
    return { inserted: true, trade: pos };
  },

  async getBotSettings(userId: string): Promise<BotSettings> {
    userId = assertUserId(userId);
    const store = getLocal();
    const localFallback = store.settings[userId];
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb
        .from('cx_bot_settings')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle();
      if (assertSupabaseOk('getBotSettings', error)) {
        if (data) return mapSettingsRow(data, localFallback);
        const def = defaultBotSettings(userId);
        await this.saveBotSettings(def);
        return def;
      }
    }
    if (!store.settings[userId]) {
      store.settings[userId] = defaultBotSettings(userId);
      saveLocalStore(store);
    }
    return { ...defaultBotSettings(userId), ...store.settings[userId] };
  },

  async saveBotSettings(s: BotSettings): Promise<BotSettings> {
    assertUserId(s.userId);
    s.updatedAt = new Date().toISOString();
    const radar =
      typeof s.liquidityRadarGate === 'boolean'
        ? s.liquidityRadarGate
        : typeof s.filterFlags?.liquidityRadarGate === 'boolean'
          ? s.filterFlags.liquidityRadarGate
          : true;
    s.liquidityRadarGate = radar;
    const defFlags = defaultBotSettings(s.userId).filterFlags!;
    const rawFlags: Partial<NonNullable<BotSettings['filterFlags']>> = s.filterFlags || {};
    const cleanFlags: NonNullable<BotSettings['filterFlags']> = {
      useFvg: rawFlags.useFvg ?? defFlags.useFvg,
      useOb: rawFlags.useOb ?? defFlags.useOb,
      useChochBos: rawFlags.useChochBos ?? defFlags.useChochBos,
      useMomentum: rawFlags.useMomentum ?? defFlags.useMomentum,
      useOrderFlow: rawFlags.useOrderFlow ?? defFlags.useOrderFlow,
      btcShockBlock: rawFlags.btcShockBlock ?? defFlags.btcShockBlock,
      liquidityRadarGate: radar,
    };
    s.filterFlags = cleanFlags;
    s.classicWeights = normalizeClassicWeights(s.classicWeights || DEFAULT_CLASSIC_WEIGHTS);
    s.earlyWeights = normalizeEarlyWeights(s.earlyWeights || DEFAULT_EARLY_WEIGHTS);

    // Synchronize executionMode and autoTradeEnabled strictly
    if (s.executionMode === 'AUTO' || s.executionMode === 'MANUAL') {
      s.autoTradeEnabled = s.executionMode === 'AUTO';
    } else {
      s.executionMode = s.autoTradeEnabled ? 'AUTO' : 'MANUAL';
    }

    const sb = getSupabaseAdmin();
    if (sb) {
      const row: Record<string, any> = {
        user_id: s.userId,
        auto_trade_enabled: s.autoTradeEnabled,
        execution_mode: s.executionMode,
        emergency_stopped: s.emergencyStopped,
        emergency_reason: s.emergencyReason,
        mode: s.mode,
        early_trigger_tf: s.earlyTriggerTf || '15m',
        risk_pct: s.riskPct,
        max_leverage: s.maxLeverage,
        max_open_positions: s.maxOpenPositions,
        equal_allocation_enabled: s.equalAllocationEnabled !== false,
        cash_reserve_pct: s.cashReservePct ?? 10,
        max_portfolio_heat_pct: s.maxPortfolioHeatPct,
        max_same_side_positions: s.maxSameSidePositions,
        btc_filter_enabled: s.btcFilterEnabled,
        min_volume_usdt: s.minVolumeUsdt,
        max_spread_bps: s.maxSpreadBps,
        daily_loss_limit_usdt: s.dailyLossLimitUsdt,
        daily_loss_limit_pct: s.dailyLossLimitPct,
        min_liq_safety_pct: s.minLiqSafetyPct,
        allowed_symbols: s.allowedSymbols,
        min_tier: s.minTier,
        min_score: s.minScore,
        strong_score: s.strongScore,
        watch_score: s.watchScore,
        taker_fee: s.takerFee,
        maker_fee: s.makerFee,
        slippage: s.slippage,
        tp_pcts_json: s.tpPcts || [40, 35, 25],
        limit_expire_bars: s.limitExpireBars ?? 8,
        cancel_chased_atr: s.cancelChasedAtr ?? 2.4,
        allow_reentry: s.allowReentry !== false,
        reentry_cooldown_bars: s.reentryCooldownBars ?? 6,
        trailing_stop_enabled: s.trailingStopEnabled !== false,
        filter_flags_json: {
          ...cleanFlags,
          __liquidityRadarGate: radar,
          __classicWeights: s.classicWeights,
        },
        notify_prefs_json: s.notifyPrefs || defaultBotSettings(s.userId).notifyPrefs,
        early_weights_json: s.earlyWeights || DEFAULT_EARLY_WEIGHTS,
        smart_profit_shield: s.smartProfitShield !== false,
        smart_tp_enabled: s.smartTakeProfitEnabled !== false,
        smart_tp_min_r: s.smartTakeProfitMinR ?? 0.6,
        smart_tp_partial_pct: s.smartTakeProfitPartialPct ?? 50,
        smart_tp_sensitivity: s.smartTakeProfitSensitivity || 'balanced',
        updated_at: s.updatedAt,
      };
      let { error } = await sb.from('cx_bot_settings').upsert(row);
      if (error && /execution_mode|equal_allocation|cash_reserve|early_trigger|tp_pcts|schema cache|42703/i.test(error.message)) {
        delete row.execution_mode;
        delete row.equal_allocation_enabled;
        delete row.cash_reserve_pct;
        delete row.early_trigger_tf;
        delete row.tp_pcts_json;
        delete row.limit_expire_bars;
        delete row.cancel_chased_atr;
        delete row.allow_reentry;
        delete row.reentry_cooldown_bars;
        delete row.trailing_stop_enabled;
        delete row.filter_flags_json;
        delete row.notify_prefs_json;
        delete row.early_weights_json;
        ({ error } = await sb.from('cx_bot_settings').upsert(row));
      }
      if (error && /smart_profit_shield|smart_tp_|max_portfolio_heat_pct|schema cache|42703/i.test(error.message)) {
        delete row.smart_profit_shield;
        delete row.smart_tp_enabled;
        delete row.smart_tp_min_r;
        delete row.smart_tp_partial_pct;
        delete row.smart_tp_sensitivity;
        ({ error } = await sb.from('cx_bot_settings').upsert(row));
      }
      assertSupabaseOk('saveBotSettings', error);
    }

    const store = getLocal();
    store.settings[s.userId] = s;
    saveLocalStore(store);
    return s;
  },

  async listAllWallets(): Promise<PaperWallet[]> {
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb.from('cx_wallets').select('*').limit(1000);
      if (assertSupabaseOk('listAllWallets', error) && data) {
        const localWallets = getLocal().wallets;
        return data.map((r: any) => mapWalletRow(r, localWallets[String(r.user_id)]));
      }
    }
    return Object.values(getLocal().wallets);
  },

  async listAllTrades(includeArchived = false, limit = 1500): Promise<PaperPosition[]> {
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb
        .from('cx_paper_trades')
        .select('*')
        .order('opened_at', { ascending: false })
        .limit(limit);
      if (assertSupabaseOk('listAllTrades', error) && data) {
        const mapped = data.map(mapTradeRow);
        return includeArchived ? mapped : mapped.filter((t) => !t.archivedAt);
      }
    }
    const local = getLocal()
      .trades.filter((t) => (includeArchived ? true : !t.archivedAt))
      .sort((a, b) => (a.openedAt < b.openedAt ? 1 : -1));
    return local.slice(0, limit);
  },

  async listAllBotSettings(): Promise<BotSettings[]> {
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb.from('cx_bot_settings').select('*').limit(1000);
      if (assertSupabaseOk('listAllBotSettings', error) && data) {
        const localSettings = getLocal().settings;
        return data.map((r: any) => mapSettingsRow(r, localSettings[String(r.user_id)]));
      }
    }
    return Object.values(getLocal().settings);
  },

  async addNotification(n: AppNotification): Promise<void> {
    assertUserId(n.userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { error } = await sb.from('cx_notifications').upsert({
        id: n.id,
        user_id: n.userId,
        event_type: n.eventType,
        severity: n.severity,
        symbol: n.symbol,
        title: n.title,
        body: n.body,
        is_read: n.isRead,
        meta_json: n.meta || {},
        created_at: n.createdAt,
      });
      assertSupabaseOk('addNotification', error);
    }
    const store = getLocal();
    store.notifications.unshift(n);
    if (store.notifications.length > 250) store.notifications.length = 250;
    saveLocalStore(store);
  },

  async getNotifications(userId: string, limit = 80): Promise<AppNotification[]> {
    userId = assertUserId(userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb
        .from('cx_notifications')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(limit);
      if (assertSupabaseOk('getNotifications', error) && data) {
        return data.map((r: any) => ({
          id: r.id,
          userId: r.user_id,
          eventType: r.event_type,
          severity: r.severity,
          symbol: r.symbol,
          title: r.title,
          body: r.body,
          isRead: Boolean(r.is_read),
          meta: r.meta_json || {},
          createdAt: String(r.created_at),
        }));
      }
    }
    return getLocal().notifications.filter((n) => n.userId === userId).slice(0, limit);
  },

  async markNotificationsRead(userId: string): Promise<void> {
    userId = assertUserId(userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { error } = await sb.from('cx_notifications').update({ is_read: true }).eq('user_id', userId);
      assertSupabaseOk('markNotificationsRead', error);
    }
    const store = getLocal();
    for (const n of store.notifications) {
      if (n.userId === userId) n.isRead = true;
    }
    saveLocalStore(store);
  },

  async savePushSubscription(sub: PushSubscriptionRecord): Promise<void> {
    assertUserId(sub.userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { error } = await sb.from('cx_push_subscriptions').upsert(
        {
          user_id: sub.userId,
          endpoint: sub.endpoint,
          p256dh: sub.p256dh,
          auth: sub.auth,
        },
        { onConflict: 'endpoint' }
      );
      assertSupabaseOk('savePushSubscription', error);
    }
    const store = getLocal();
    const idx = store.pushSubscriptions.findIndex((s) => s.endpoint === sub.endpoint);
    if (idx >= 0) store.pushSubscriptions[idx] = sub;
    else store.pushSubscriptions.push(sub);
    saveLocalStore(store);
  },

  async getPushSubscriptions(userId: string): Promise<PushSubscriptionRecord[]> {
    userId = assertUserId(userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb
        .from('cx_push_subscriptions')
        .select('*')
        .eq('user_id', userId);
      if (assertSupabaseOk('getPushSubscriptions', error) && data) {
        return data.map((r: any) => ({
          userId: r.user_id,
          endpoint: r.endpoint,
          p256dh: r.p256dh,
          auth: r.auth,
          createdAt: String(r.created_at),
        }));
      }
    }
    return getLocal().pushSubscriptions.filter((s) => s.userId === userId);
  },

  async removePushSubscription(endpoint: string, userId?: string): Promise<void> {
    const cleanUid = userId ? assertUserId(userId) : undefined;
    const sb = getSupabaseAdmin();
    if (sb) {
      let query = sb.from('cx_push_subscriptions').delete().eq('endpoint', endpoint);
      if (cleanUid) {
        query = query.eq('user_id', cleanUid);
      }
      const { error } = await query;
      assertSupabaseOk('removePushSubscription', error);
    }
    const store = getLocal();
    store.pushSubscriptions = store.pushSubscriptions.filter(
      (s) => s.endpoint !== endpoint || (cleanUid ? s.userId !== cleanUid : false)
    );
    saveLocalStore(store);
  },

  async listPushSubscribedUserIds(): Promise<string[]> {
    const ids = new Set<string>();
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb
        .from('cx_push_subscriptions')
        .select('user_id')
        .limit(500);
      if (assertSupabaseOk('listPushSubscribedUserIds', error) && data) {
        for (const r of data) {
          const uid = String(r.user_id || '').trim();
          if (uid && uid !== SYSTEM_WORKER_USER_ID) ids.add(uid);
        }
        return [...ids];
      }
    }
    for (const s of getLocal().pushSubscriptions) {
      const uid = String(s.userId || '').trim();
      if (uid && uid !== SYSTEM_WORKER_USER_ID) ids.add(uid);
    }
    return [...ids];
  },

  async getSignals(userId: string, limit = 300): Promise<any[]> {
    userId = assertUserId(userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb
        .from('cx_signals')
        .select('payload')
        .eq('user_id', userId)
        .order('updated_at', { ascending: false })
        .limit(limit);
      if (assertSupabaseOk('getSignals', error) && data) {
        return data.map((r: any) => r.payload).filter(Boolean).reverse();
      }
    }
    const list = Object.values(getLocal().signals || {})
      .filter((s: any) => s.userId === userId)
      .sort((a: any, b: any) => Number(a.t0 || 0) - Number(b.t0 || 0));
    return list.slice(-limit);
  },

  async upsertSignals(userId: string, signals: any[]): Promise<void> {
    userId = assertUserId(userId);
    if (!Array.isArray(signals) || !signals.length) return;
    const nowIso = new Date().toISOString();
    const sb = getSupabaseAdmin();
    if (sb) {
      const rows = signals
        .filter((s) => s && s.id && s.sym)
        .map((s) => ({
          id: String(s.id),
          user_id: userId,
          symbol: String(s.sym),
          payload: s,
          status: String(s.status || 'OPEN'),
          created_at: s.t0 ? new Date(s.t0).toISOString() : nowIso,
          updated_at: nowIso,
        }));
      if (rows.length) {
        const { error } = await sb.from('cx_signals').upsert(rows, { onConflict: 'id' });
        assertSupabaseOk('upsertSignals', error);
      }
    }

    const store = getLocal();
    store.signals = store.signals || {};
    for (const s of signals) {
      if (s && s.id) {
        store.signals[String(s.id)] = { ...s, userId };
      }
    }
    const keys = Object.keys(store.signals);
    if (keys.length > 350) {
      const sorted = keys
        .map((k) => store.signals[k])
        .sort((a: any, b: any) => Number(a.t0 || 0) - Number(b.t0 || 0))
        .slice(-300);
      store.signals = {};
      for (const item of sorted) store.signals[String(item.id)] = item;
    }
    saveLocalStore(store);
  },

  async clearSignals(userId: string): Promise<void> {
    userId = assertUserId(userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { error } = await sb.from('cx_signals').delete().eq('user_id', userId);
      assertSupabaseOk('clearSignals', error);
    }
    const store = getLocal();
    for (const k of Object.keys(store.signals || {})) {
      const item = store.signals[k];
      if (item?.userId === userId) {
        delete store.signals[k];
      }
    }
    saveLocalStore(store);
  },

  async getAllActiveAutoUsers(): Promise<string[]> {
    const ids = new Set<string>();
    const sb = getSupabaseAdmin();
    if (sb) {
      const [autoRes, openTradesRes] = await Promise.all([
        sb
          .from('cx_bot_settings')
          .select('user_id')
          .eq('auto_trade_enabled', true)
          .eq('emergency_stopped', false),
        sb.from('cx_paper_trades').select('user_id').in('status', ['OPEN', 'PENDING']),
      ]);
      const okAuto = assertSupabaseOk('getAllActiveAutoUsers.settings', autoRes.error);
      const okTrades = assertSupabaseOk('getAllActiveAutoUsers.trades', openTradesRes.error);
      if (okAuto && autoRes.data) {
        for (const r of autoRes.data) ids.add(String(r.user_id));
      }
      if (okTrades && openTradesRes.data) {
        for (const r of openTradesRes.data) ids.add(String(r.user_id));
      }
      if (okAuto || okTrades) {
        return [...ids].filter((uid) => uid !== SYSTEM_WORKER_USER_ID);
      }
    }
    const store = getLocal();
    for (const [uid, s] of Object.entries(store.settings)) {
      if (uid !== SYSTEM_WORKER_USER_ID && s.autoTradeEnabled && !s.emergencyStopped) ids.add(uid);
    }
    for (const t of store.trades) {
      if ((t.status === 'OPEN' || t.status === 'PENDING') && t.userId && t.userId !== SYSTEM_WORKER_USER_ID) {
        ids.add(t.userId);
      }
    }
    if (ids.size === 0) {
      return Object.keys(store.settings).filter((uid) => uid !== SYSTEM_WORKER_USER_ID);
    }
    return [...ids];
  },

  async acquireWorkerLease(
    lockKey: string,
    workerId: string,
    ttlMs = 30_000,
    explicitOwnerId?: string
  ): Promise<WorkerLockLease | null> {
    if (!lockKey?.trim() || !workerId?.trim()) return null;
    const effectiveTtl = Math.max(250, Math.round(Number(ttlMs) || 30_000));
    const leaseOwnerId = explicitOwnerId || `${workerId}:${crypto.randomUUID()}`;
    const sb = getSupabaseAdmin();
    if (sb) {
      // Fail-closed when Supabase is configured: NEVER bypass RPCs with client queries or fall back to local disk
      try {
        const { data, error } = await sb.rpc('cx_acquire_worker_lock', {
          p_lock_key: lockKey,
          p_owner_id: leaseOwnerId,
          p_ttl_ms: effectiveTtl,
        });
        if (error) {
          recordLockRpcFailure('cx_acquire_worker_lock', error);
          return null;
        }
        lastLockFailure = null;
        if (data && typeof data === 'object') {
          const acquired = Boolean((data as any).acquired);
          if (!acquired) return null;
          const fencingToken = Number((data as any).fencing_token || 1);
          const expRaw = (data as any).expires_at;
          const expiresAtMs = expRaw ? new Date(String(expRaw)).getTime() : Date.now() + effectiveTtl;
          return {
            acquired: true,
            lockKey,
            ownerId: leaseOwnerId,
            workerId,
            fencingToken: Number.isFinite(fencingToken) && fencingToken > 0 ? fencingToken : 1,
            expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now() + effectiveTtl,
          };
        }
        if (data === true) {
          return {
            acquired: true,
            lockKey,
            ownerId: leaseOwnerId,
            workerId,
            fencingToken: 1,
            expiresAtMs: Date.now() + effectiveTtl,
          };
        }
        return null;
      } catch (err: any) {
        recordLockRpcFailure('cx_acquire_worker_lock', err);
        return null;
      }
    }

    if (isDistributedLockRequired()) {
      recordLockRpcFailure('cx_acquire_worker_lock', {
        code: 'NO_SERVICE_ROLE',
        message: 'Supabase Service Role is unavailable for distributed lock (fail-closed).',
      });
      return null;
    }
    lastLockFailure = null;

    // Local development single-host atomic OS lock (O_CREAT | O_EXCL via 'wx') + in-process mutex + monotonic fencing
    const safeKey = String(lockKey || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    const lockFile = path.join(DATA_DIR, `worker-${safeKey}.lock`);
    const seqFile = path.join(DATA_DIR, `worker-${safeKey}.seq`);
    const gLocks = globalThis as unknown as {
      __cxLocalLockBusy?: Record<string, boolean>;
      __cxLocalLeases?: Record<string, { ownerId: string; fencingToken: number; expiresAtMs: number }>;
    };
    gLocks.__cxLocalLockBusy = gLocks.__cxLocalLockBusy || {};
    gLocks.__cxLocalLeases = gLocks.__cxLocalLeases || {};

    if (gLocks.__cxLocalLockBusy[safeKey]) return null;
    gLocks.__cxLocalLockBusy[safeKey] = true;

    try {
      const now = Date.now();
      const memLease = gLocks.__cxLocalLeases[safeKey];
      if (memLease && memLease.expiresAtMs > now) {
        return null;
      }

      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      let lastToken = memLease?.fencingToken || 0;
      if (fs.existsSync(seqFile)) {
        const parsedSeq = Number(fs.readFileSync(seqFile, 'utf8').trim() || 0);
        if (Number.isFinite(parsedSeq) && parsedSeq > lastToken) lastToken = parsedSeq;
      }

      const nextTokenFrom = (existing: any) =>
        Math.max(lastToken, Number(existing?.fencingToken || 0)) + 1;

      const writeSeq = (tok: number) => {
        try {
          fs.writeFileSync(seqFile, String(tok), 'utf8');
        } catch {
          // ignore
        }
      };

      // Attempt atomic creation first
      const initialToken = lastToken + 1;
      const initialPayload = JSON.stringify({
        lockKey,
        ownerId: leaseOwnerId,
        workerId,
        fencingToken: initialToken,
        acquiredAt: new Date(now).toISOString(),
        expiresAtMs: now + effectiveTtl,
      });

      try {
        const fd = fs.openSync(lockFile, 'wx');
        try {
          fs.writeFileSync(fd, initialPayload, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        writeSeq(initialToken);
        gLocks.__cxLocalLeases[safeKey] = {
          ownerId: leaseOwnerId,
          fencingToken: initialToken,
          expiresAtMs: now + effectiveTtl,
        };
        return {
          acquired: true,
          lockKey,
          ownerId: leaseOwnerId,
          workerId,
          fencingToken: initialToken,
          expiresAtMs: now + effectiveTtl,
        };
      } catch (openErr: any) {
        if (openErr?.code !== 'EEXIST') return null;
      }

      // Lock file already exists -> inspect expiry (never allow same owner re-acquire before expiry!)
      let existing: any = null;
      try {
        existing = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      } catch {
        existing = null;
      }

      if (existing && Number(existing.expiresAtMs || 0) > now) {
        return null;
      }

      const nextToken = nextTokenFrom(existing);
      const takeoverPayload = JSON.stringify({
        lockKey,
        ownerId: leaseOwnerId,
        workerId,
        fencingToken: nextToken,
        acquiredAt: new Date(now).toISOString(),
        expiresAtMs: now + effectiveTtl,
      });

      // Stale/corrupt lock: remove and retry atomic 'wx' once
      try {
        if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
        const fd = fs.openSync(lockFile, 'wx');
        try {
          fs.writeFileSync(fd, takeoverPayload, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        writeSeq(nextToken);
        gLocks.__cxLocalLeases[safeKey] = {
          ownerId: leaseOwnerId,
          fencingToken: nextToken,
          expiresAtMs: now + effectiveTtl,
        };
        return {
          acquired: true,
          lockKey,
          ownerId: leaseOwnerId,
          workerId,
          fencingToken: nextToken,
          expiresAtMs: now + effectiveTtl,
        };
      } catch {
        return null;
      }
    } finally {
      gLocks.__cxLocalLockBusy[safeKey] = false;
    }
  },

  async acquireWorkerLock(lockKey: string, ownerId: string, ttlMs = 30_000): Promise<boolean> {
    const lease = await this.acquireWorkerLease(lockKey, ownerId, ttlMs, ownerId);
    return Boolean(lease?.acquired);
  },

  async renewWorkerLock(
    lockKey: string,
    ownerId: string,
    ttlMs = 30_000,
    fencingToken?: number
  ): Promise<boolean> {
    if (!lockKey?.trim() || !ownerId?.trim()) return false;
    const effectiveTtl = Math.max(250, Math.round(Number(ttlMs) || 30_000));
    const sb = getSupabaseAdmin();
    if (sb) {
      try {
        const { data, error } = await sb.rpc('cx_renew_worker_lock', {
          p_lock_key: lockKey,
          p_owner_id: ownerId,
          p_ttl_ms: effectiveTtl,
          p_fencing_token: fencingToken ?? null,
        });
        if (error) {
          recordLockRpcFailure('cx_renew_worker_lock', error);
          return false;
        }
        lastLockFailure = null;
        return Boolean(data);
      } catch (err: unknown) {
        recordLockRpcFailure('cx_renew_worker_lock', err);
        return false;
      }
    }

    if (isDistributedLockRequired()) {
      return false;
    }

    const safeKey = String(lockKey || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    const lockFile = path.join(DATA_DIR, `worker-${safeKey}.lock`);
    const gLocks = globalThis as unknown as {
      __cxLocalLeases?: Record<string, { ownerId: string; fencingToken: number; expiresAtMs: number }>;
    };
    gLocks.__cxLocalLeases = gLocks.__cxLocalLeases || {};

    try {
      if (!fs.existsSync(lockFile)) return false;
      const existing = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      const now = Date.now();
      if (existing?.ownerId !== ownerId) return false;
      if (!(Number(existing?.expiresAtMs || 0) > now)) return false;
      const tok = Number(existing?.fencingToken || 1);
      if (fencingToken != null && tok !== fencingToken) return false;

      const payload = JSON.stringify({
        lockKey,
        ownerId,
        workerId: existing.workerId || ownerId,
        fencingToken: tok,
        acquiredAt: existing.acquiredAt || new Date(now).toISOString(),
        expiresAtMs: now + effectiveTtl,
      });
      const tmp = `${lockFile}.${process.pid}.${Math.random().toString(36).slice(2, 6)}.renew.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, lockFile);
      gLocks.__cxLocalLeases[safeKey] = {
        ownerId,
        fencingToken: tok,
        expiresAtMs: now + effectiveTtl,
      };
      return true;
    } catch {
      return false;
    }
  },

  async verifyWorkerLease(
    lockKey: string,
    ownerId: string,
    fencingToken?: number
  ): Promise<boolean> {
    if (!lockKey?.trim() || !ownerId?.trim()) return false;
    const sb = getSupabaseAdmin();
    if (sb) {
      try {
        const { data, error } = await sb.rpc('cx_verify_worker_lock', {
          p_lock_key: lockKey,
          p_owner_id: ownerId,
          p_fencing_token: fencingToken ?? null,
        });
        if (error) {
          recordLockRpcFailure('cx_verify_worker_lock', error);
          return false;
        }
        lastLockFailure = null;
        return Boolean(data);
      } catch (err: unknown) {
        recordLockRpcFailure('cx_verify_worker_lock', err);
        return false;
      }
    }

    if (isDistributedLockRequired()) {
      return false;
    }

    const safeKey = String(lockKey || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    const lockFile = path.join(DATA_DIR, `worker-${safeKey}.lock`);
    try {
      if (!fs.existsSync(lockFile)) return false;
      const existing = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      const now = Date.now();
      if (existing?.ownerId !== ownerId) return false;
      if (!(Number(existing?.expiresAtMs || 0) > now)) return false;
      const tok = Number(existing?.fencingToken || 1);
      if (fencingToken != null && tok !== fencingToken) return false;
      return true;
    } catch {
      return false;
    }
  },

  async releaseWorkerLock(
    lockKey: string,
    ownerId: string,
    fencingToken?: number
  ): Promise<boolean> {
    if (!lockKey?.trim() || !ownerId?.trim()) return false;
    const sb = getSupabaseAdmin();
    if (sb) {
      try {
        const { data, error } = await sb.rpc('cx_release_worker_lock', {
          p_lock_key: lockKey,
          p_owner_id: ownerId,
          p_fencing_token: fencingToken ?? null,
        });
        if (error) {
          recordLockRpcFailure('cx_release_worker_lock', error);
          return false;
        }
        lastLockFailure = null;
        return Boolean(data);
      } catch (err: unknown) {
        recordLockRpcFailure('cx_release_worker_lock', err);
        return false;
      }
    }

    if (isDistributedLockRequired()) {
      return false;
    }

    const safeKey = String(lockKey || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    const lockFile = path.join(DATA_DIR, `worker-${safeKey}.lock`);
    const gLocks = globalThis as unknown as {
      __cxLocalLeases?: Record<string, { ownerId: string; fencingToken: number; expiresAtMs: number }>;
    };
    let released = false;
    try {
      const mem = gLocks.__cxLocalLeases?.[safeKey];
      if (mem?.ownerId === ownerId && (fencingToken == null || mem.fencingToken === fencingToken)) {
        delete gLocks.__cxLocalLeases![safeKey];
      }
      if (fs.existsSync(lockFile)) {
        const raw = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        const rawTok = Number(raw?.fencingToken || 1);
        if (raw?.ownerId === ownerId && (fencingToken == null || rawTok === fencingToken)) {
          fs.unlinkSync(lockFile);
          released = true;
        }
      }
    } catch {
      // ignore
    }
    return released;
  },

  // ---------- Worker State & Heartbeat Persistence ----------
  async getEngineState(userId: string): Promise<WorkerStatusRecord> {
    userId = assertUserId(userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb
        .from('cx_engine_state')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle();
      if (assertSupabaseOk('getEngineState', error) && data) {
        const started = data.started_at ? new Date(data.started_at).getTime() : 0;
        const lastHb = data.last_heartbeat_at ? new Date(data.last_heartbeat_at).getTime() : 0;
        const freshHb = lastHb > 0 && Date.now() - lastHb < 90_000;
        return {
          userId: data.user_id,
          workerId: data.worker_id || 'main-worker',
          workerStatus: data.worker_status || 'STOPPED',
          executionMode: data.execution_mode === 'AUTO' ? 'AUTO' : 'MANUAL',
          workerConnected: freshHb && data.worker_status === 'RUNNING',
          supabaseConnected: true,
          lastHeartbeatAt: data.last_heartbeat_at ? String(data.last_heartbeat_at) : null,
          lastScanAt: data.last_scan_at ? String(data.last_scan_at) : null,
          lastSignalEvalAt: data.last_signal_eval_at ? String(data.last_signal_eval_at) : null,
          lastTradeExecAt: data.last_trade_exec_at ? String(data.last_trade_exec_at) : null,
          startedAt: data.started_at ? String(data.started_at) : null,
          uptimeSec: started > 0 && data.worker_status === 'RUNNING' ? Math.max(0, Math.floor((Date.now() - started) / 1000)) : 0,
          symbolsScanned: Number(data.symbols_scanned || 0),
          activeSignalsCount: Number(data.active_signals_count || 0),
          openPositionsCount: Number(data.open_positions_count || 0),
          pendingOrdersCount: Number(data.pending_orders_count || 0),
          tradesToday: Number(data.trades_today || 0),
          cyclesCompleted: Number(data.cycles_completed || 0),
          lastError: data.last_error || null,
          consecutiveErrors: Number(data.consecutive_errors || 0),
          paperTradingStatus: data.worker_status === 'RUNNING' ? 'محرك نشط (Paper Trading)' : 'متوقف',
          updatedAt: String(data.updated_at),
        };
      }
    }
    const store = getLocal();
    const cur = store.engineState[userId] || defaultWorkerStatus(userId);
    const lastHb = cur.lastHeartbeatAt ? new Date(cur.lastHeartbeatAt).getTime() : 0;
    const started = cur.startedAt ? new Date(cur.startedAt).getTime() : 0;
    return {
      ...cur,
      supabaseConnected: sb !== null,
      workerConnected: lastHb > 0 && Date.now() - lastHb < 90_000 && cur.workerStatus === 'RUNNING',
      uptimeSec: started > 0 && cur.workerStatus === 'RUNNING' ? Math.max(0, Math.floor((Date.now() - started) / 1000)) : 0,
    };
  },

  async saveEngineState(st: WorkerStatusRecord): Promise<void> {
    assertUserId(st.userId);
    const nowIso = new Date().toISOString();
    st.updatedAt = nowIso;
    const sb = getSupabaseAdmin();
    if (sb) {
      const { error } = await sb.from('cx_engine_state').upsert({
        user_id: st.userId,
        worker_id: st.workerId,
        worker_status: st.workerStatus,
        execution_mode: st.executionMode,
        last_heartbeat_at: st.lastHeartbeatAt,
        last_scan_at: st.lastScanAt,
        last_signal_eval_at: st.lastSignalEvalAt,
        last_trade_exec_at: st.lastTradeExecAt,
        started_at: st.startedAt,
        symbols_scanned: st.symbolsScanned,
        active_signals_count: st.activeSignalsCount,
        open_positions_count: st.openPositionsCount,
        pending_orders_count: st.pendingOrdersCount,
        trades_today: st.tradesToday,
        cycles_completed: st.cyclesCompleted,
        last_error: st.lastError,
        consecutive_errors: st.consecutiveErrors,
        updated_at: nowIso,
      });
      assertSupabaseOk('saveEngineState', error);
    }
    const store = getLocal();
    store.engineState[st.userId] = st;
    saveLocalStore(store);
  },

  // ---------- Backend Decision & Diagnostic Logs ----------
  async appendEngineLog(entry: Omit<EngineLogEntry, 'id' | 'createdAt'>): Promise<EngineLogEntry> {
    assertUserId(entry.userId);
    const item: EngineLogEntry = {
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      createdAt: new Date().toISOString(),
      ...entry,
    };
    const sb = getSupabaseAdmin();
    if (sb) {
      const { error } = await sb.from('cx_engine_logs').insert({
        id: item.id,
        user_id: item.userId,
        level: item.level,
        category: item.category,
        symbol: item.symbol,
        message: item.message,
        details_json: item.details || {},
        created_at: item.createdAt,
      });
      assertSupabaseOk('appendEngineLog', error);
    }
    const store = getLocal();
    store.engineLogs.unshift(item);
    if (store.engineLogs.length > 300) store.engineLogs.length = 300;
    saveLocalStore(store);
    return item;
  },

  async getEngineLogs(userId: string, limit = 80): Promise<EngineLogEntry[]> {
    userId = assertUserId(userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb
        .from('cx_engine_logs')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(limit);
      if (assertSupabaseOk('getEngineLogs', error) && data) {
        return data.map((r: any) => ({
          id: r.id,
          userId: r.user_id,
          level: r.level,
          category: r.category,
          symbol: r.symbol ?? null,
          message: r.message,
          details: r.details_json || {},
          createdAt: String(r.created_at),
        }));
      }
    }
    return getLocal().engineLogs.filter((l) => l.userId === userId).slice(0, limit);
  },

  // ---------- Signal Analytics & Adaptive Strategy Weights ----------
  async upsertSignalAnalytics(rec: SignalTelemetryRecord): Promise<void> {
    assertUserId(rec.userId);
    const modeResolved = resolveTelemetryMode(rec);
    const normalizedRec: SignalTelemetryRecord = {
      ...rec,
      tradingMode: modeResolved,
    };
    const packedBreakdown: Record<string, any> = {
      ...(rec.scoreBreakdown || {}),
      __meta: {
        ...((rec.scoreBreakdown as any)?.__meta || {}),
        tradingMode: modeResolved,
      },
    };
    const sb = getSupabaseAdmin();
    if (sb) {
      const { error } = await sb.from('cx_signal_analytics').upsert({
        id: normalizedRec.id,
        user_id: normalizedRec.userId,
        symbol: normalizedRec.symbol,
        side: normalizedRec.side,
        strategy_mode: normalizedRec.strategyMode,
        entry_kind: normalizedRec.entryKind,
        entry_status: normalizedRec.entryStatus,
        timeframe: normalizedRec.timeframe,
        regime: normalizedRec.regime,
        score: normalizedRec.score,
        raw_score: normalizedRec.rawScore,
        signal_price: normalizedRec.signalPrice,
        entry_price: normalizedRec.entryPrice,
        fill_price: normalizedRec.fillPrice ?? null,
        distance_moved_pct: normalizedRec.distanceMovedPct,
        delay_ms: normalizedRec.delayMs ?? null,
        still_valid: normalizedRec.stillValid,
        early_reason: normalizedRec.earlyReason,
        confirm_factors_json: normalizedRec.confirmFactors || [],
        missing_confirmations_json: normalizedRec.missingConfirmations || [],
        score_breakdown_json: packedBreakdown,
        taken_by_user_or_auto: normalizedRec.takenByUserOrAuto,
        position_id: normalizedRec.positionId ?? null,
        outcome: normalizedRec.outcome ?? null,
        close_reason: normalizedRec.closeReason ?? null,
        net_r: normalizedRec.netR ?? null,
        net_pnl_usdt: normalizedRec.netPnlUsdt ?? null,
        mfe_r: normalizedRec.mfeR ?? null,
        mae_r: normalizedRec.maeR ?? null,
        tp1_hit: Boolean(normalizedRec.tp1Hit),
        tp2_hit: Boolean(normalizedRec.tp2Hit),
        tp3_hit: Boolean(normalizedRec.tp3Hit),
        was_late_entry: Boolean(normalizedRec.wasLateEntry),
        missed_opportunity: Boolean(normalizedRec.missedOpportunity),
        simulation_run_id: normalizedRec.simulationRunId ?? null,
        created_at: normalizedRec.createdAt,
        closed_at: normalizedRec.closedAt ?? null,
      });
      assertSupabaseOk('upsertSignalAnalytics', error);
    }
    const store = getLocal();
    const idx = store.signalAnalytics.findIndex(
      (x) => x.id === normalizedRec.id || (normalizedRec.positionId && x.positionId === normalizedRec.positionId)
    );
    if (idx >= 0) store.signalAnalytics[idx] = { ...store.signalAnalytics[idx], ...normalizedRec };
    else store.signalAnalytics.unshift(normalizedRec);
    if (store.signalAnalytics.length > 600) store.signalAnalytics.length = 600;
    saveLocalStore(store);
  },

  async getSignalAnalytics(userId: string, limit = 400): Promise<SignalTelemetryRecord[]> {
    userId = assertUserId(userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb
        .from('cx_signal_analytics')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(limit);
      if (assertSupabaseOk('getSignalAnalytics', error) && data) {
        return data.map((r: any) => {
          const rawBreakdown = r.score_breakdown_json || {};
          const { __meta, ...cleanBreakdown } = typeof rawBreakdown === 'object' && rawBreakdown ? rawBreakdown : {};
          const partial: SignalTelemetryRecord = {
            id: r.id,
            userId: r.user_id,
            symbol: r.symbol,
            side: r.side,
            strategyMode: r.strategy_mode,
            entryKind: r.entry_kind,
            entryStatus: r.entry_status,
            timeframe: r.timeframe,
            regime: r.regime,
            score: Number(r.score),
            rawScore: Number(r.raw_score),
            signalPrice: Number(r.signal_price),
            entryPrice: Number(r.entry_price),
            fillPrice: r.fill_price != null ? Number(r.fill_price) : null,
            distanceMovedPct: Number(r.distance_moved_pct || 0),
            delayMs: r.delay_ms != null ? Number(r.delay_ms) : null,
            stillValid: Boolean(r.still_valid),
            earlyReason: r.early_reason || '',
            confirmFactors: Array.isArray(r.confirm_factors_json) ? r.confirm_factors_json : [],
            missingConfirmations: Array.isArray(r.missing_confirmations_json) ? r.missing_confirmations_json : [],
            scoreBreakdown: cleanBreakdown,
            takenByUserOrAuto: Boolean(r.taken_by_user_or_auto),
            positionId: r.position_id ?? null,
            outcome: r.outcome ?? null,
            closeReason: r.close_reason ?? null,
            netR: r.net_r != null ? Number(r.net_r) : null,
            netPnlUsdt: r.net_pnl_usdt != null ? Number(r.net_pnl_usdt) : null,
            mfeR: r.mfe_r != null ? Number(r.mfe_r) : null,
            maeR: r.mae_r != null ? Number(r.mae_r) : null,
            tp1Hit: Boolean(r.tp1_hit),
            tp2Hit: Boolean(r.tp2_hit),
            tp3Hit: Boolean(r.tp3_hit),
            wasLateEntry: Boolean(r.was_late_entry),
            missedOpportunity: Boolean(r.missed_opportunity),
            simulationRunId: r.simulation_run_id ?? null,
            tradingMode: __meta?.tradingMode === 'LIVE' || __meta?.tradingMode === 'PAPER' ? __meta.tradingMode : undefined,
            createdAt: String(r.created_at),
            closedAt: r.closed_at ? String(r.closed_at) : null,
          };
          partial.tradingMode = resolveTelemetryMode(partial);
          return partial;
        });
      }
    }
    return getLocal()
      .signalAnalytics.filter((x) => x.userId === userId)
      .slice(0, limit)
      .map((x) => ({ ...x, tradingMode: resolveTelemetryMode(x) }));
  },

  async getStrategyWeightHistory(userId: string): Promise<StrategyWeightSnapshot[]> {
    userId = assertUserId(userId);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data, error } = await sb
        .from('cx_strategy_weights')
        .select('*')
        .eq('user_id', userId)
        .order('version', { ascending: false })
        .limit(30);
      if (assertSupabaseOk('getStrategyWeightHistory', error) && data && data.length > 0) {
        return data.map((r: any) => ({
          id: r.id,
          userId: r.user_id,
          version: Number(r.version),
          strategyMode: 'early',
          weights: normalizeEarlyWeights(r.weights_json),
          note: r.note || '',
          proposalId: r.proposal_id ?? null,
          metricsSummary: r.metrics_summary_json || {},
          isActive: Boolean(r.is_active),
          createdAt: String(r.created_at),
        }));
      }
    }
    const list = getLocal()
      .strategyWeights.filter((x) => x.userId === userId)
      .sort((a, b) => b.version - a.version);
    if (list.length === 0) {
      return [
        {
          id: `w-${userId}-v1`,
          userId,
          version: 1,
          strategyMode: 'early',
          weights: { ...DEFAULT_EARLY_WEIGHTS },
          note: 'الأوزان المبدئية المرجعية لاستراتيجية الدخول المبكر',
          isActive: true,
          createdAt: new Date().toISOString(),
        },
      ];
    }
    return list;
  },

  async saveStrategyWeightSnapshot(params: {
    userId: string;
    weights: EarlyEntryWeights;
    note: string;
    proposalId?: string | null;
    metricsSummary?: Record<string, any>;
  }): Promise<StrategyWeightSnapshot> {
    assertUserId(params.userId);
    const hist = await this.getStrategyWeightHistory(params.userId);
    const nextVersion = hist.length > 0 ? Math.max(...hist.map((h) => h.version)) + 1 : 2;
    const snap: StrategyWeightSnapshot = {
      id: `w-${params.userId}-v${nextVersion}-${Date.now().toString(36)}`,
      userId: params.userId,
      version: nextVersion,
      strategyMode: 'early',
      weights: normalizeEarlyWeights(params.weights),
      note: params.note,
      proposalId: params.proposalId ?? null,
      metricsSummary: params.metricsSummary || {},
      isActive: true,
      createdAt: new Date().toISOString(),
    };

    const sb = getSupabaseAdmin();
    if (sb) {
      const { error: updErr } = await sb
        .from('cx_strategy_weights')
        .update({ is_active: false })
        .eq('user_id', params.userId);
      assertSupabaseOk('saveStrategyWeightSnapshot.deactivate', updErr);
      const { error: insErr } = await sb.from('cx_strategy_weights').insert({
        id: snap.id,
        user_id: snap.userId,
        version: snap.version,
        strategy_mode: snap.strategyMode,
        weights_json: snap.weights,
        note: snap.note,
        proposal_id: snap.proposalId,
        metrics_summary_json: snap.metricsSummary || {},
        is_active: true,
        created_at: snap.createdAt,
      });
      assertSupabaseOk('saveStrategyWeightSnapshot.insert', insErr);
    }

    const store = getLocal();
    for (const item of store.strategyWeights) {
      if (item.userId === params.userId) item.isActive = false;
    }
    store.strategyWeights.unshift(snap);
    saveLocalStore(store);

    // Sync active earlyWeights into bot settings
    const settings = await this.getBotSettings(params.userId);
    settings.earlyWeights = snap.weights;
    await this.saveBotSettings(settings);

    return snap;
  },
};
