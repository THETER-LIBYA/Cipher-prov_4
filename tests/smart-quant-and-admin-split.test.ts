import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';

delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

import { adminService } from '../backend/server/admin-service';
import { __resetPlatformLocalStoreForTests, platformRepo } from '../backend/server/platform-repo';
import { closePaperPosition, monitorPositionWithMarket, openPaperTrade } from '../backend/server/portfolio-guard';
import { __resetLocalStoreForTests, repo } from '../backend/server/repository';
import { MODES, prepare } from '../shared/cx-engine/analyzer';
import {
  buildAdaptiveIntelligenceProfile,
  buildStrategyPerformanceReport,
  computeCandidatePriority,
  computeEmpiricalEdge,
  DEFAULT_CLASSIC_WEIGHTS,
  evaluateClassicWeightTuning,
  evaluateWeightTuningProposal,
} from '../shared/cx-engine/analytics';
import { DEFAULT_EARLY_WEIGHTS } from '../shared/cx-engine/early-entry';
import { evaluate } from '../shared/cx-engine/planner';
import type {
  BtcContext,
  Candle,
  SignalEvaluation,
  SignalTelemetryRecord,
  SymbolMeta,
} from '../shared/cx-engine/types';

const DATA_DIR = path.join(process.cwd(), '.data');
const TRACKED_FILES = [
  'cipher-platform.json',
  'cipher-state.json',
  'admin-cred.json',
  'admin-bootstrap.token',
  'revoked-tokens.json',
];
const backups: Record<string, string | null> = {};

function makeCandles(count: number, stepMs: number, endMs: number, drift = 1.2, startPx = 60000): Candle[] {
  const out: Candle[] = [];
  const start = endMs - count * stepMs;
  let px = startPx;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.42) * (startPx * 0.0018);
    const o = px;
    const c = Math.max(1, o + drift * (startPx * 0.00045) + wave);
    const h = Math.max(o, c) + startPx * 0.0012;
    const l = Math.min(o, c) - startPx * 0.0011;
    const v = 1400 + (i % 7) * 240;
    const bv = v * (c >= o ? 0.63 : 0.37);
    out.push({
      t: start + i * stepMs,
      o,
      h,
      l,
      c,
      v,
      q: v * c,
      V: bv,
      Q: bv * c,
      x: true,
    });
    px = c;
  }
  return out;
}

const ETH_META: SymbolMeta = {
  sym: 'ETHUSDT',
  base: 'ETH',
  tick: 0.01,
  step: 0.001,
  minQty: 0.001,
  minNotional: 5,
  pp: 2,
  qp: 3,
};

beforeAll(async () => {
  await __resetPlatformLocalStoreForTests();
  await __resetLocalStoreForTests();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (const f of TRACKED_FILES) {
    const p = path.join(DATA_DIR, f);
    backups[f] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
});

afterAll(async () => {
  await __resetPlatformLocalStoreForTests();
  await __resetLocalStoreForTests();
  for (const f of TRACKED_FILES) {
    const p = path.join(DATA_DIR, f);
    if (backups[f] == null) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } else {
      fs.writeFileSync(p, backups[f]!, 'utf8');
    }
  }
});

describe('Smart Quant Engine, Filter Interconnection & Admin PAPER vs LIVE Separation', () => {
  test('1. Filter flags (useFvg, useOb, useChochBos, useMomentum, useOrderFlow, btcShockBlock) actively shape evaluation', () => {
    const end = Date.now() - 60_000;
    const cs = {
      '15m': makeCandles(240, 15 * 60_000, end, 1.4, 3000),
      '1h': makeCandles(160, 60 * 60_000, end, 1.2, 2900),
      '4h': makeCandles(140, 4 * 60 * 60_000, end, 1.0, 2700),
      '1d': makeCandles(120, 24 * 60 * 60_000, end, 0.8, 2500),
    };
    const micro = {
      '1m': makeCandles(90, 60_000, end, 1.3, 3090),
      '5m': makeCandles(90, 5 * 60_000, end, 1.3, 3080),
    };
    const btcShock: BtcContext = {
      dir: -1,
      score: 88,
      chg1h: -2.4,
      chg4h: -5.2,
      regime: 'TREND',
      shock: true,
      detail: 'هبطت BTC -2.4% فجأة',
      updatedAt: end,
    };

    const ctxFull = prepare(cs, MODES.intraday, ETH_META, {
      useFvgFilter: true,
      useObFilter: true,
      useChochBosFilter: true,
      useMomentumFilter: true,
      useOrderFlowFilter: true,
      btcFilterEnabled: true,
      btcShockBlock: true,
      classicWeights: { ...DEFAULT_CLASSIC_WEIGHTS },
    });
    const evalFull = evaluate(ctxFull, ctxFull.B.trigger!.n - 1, {
      sym: 'ETHUSDT',
      btcContext: btcShock,
      microCandles: micro,
      vol24h: 350_000_000,
      maxSpreadBps: 8,
    });

    const ctxMuted = prepare(cs, MODES.intraday, ETH_META, {
      useFvgFilter: false,
      useObFilter: false,
      useChochBosFilter: false,
      useMomentumFilter: false,
      useOrderFlowFilter: false,
      btcFilterEnabled: true,
      btcShockBlock: false,
      classicWeights: { ...DEFAULT_CLASSIC_WEIGHTS, flow: 18, smc: 12 },
    });
    const evalMuted = evaluate(ctxMuted, ctxMuted.B.trigger!.n - 1, {
      sym: 'ETHUSDT',
      btcContext: btcShock,
      microCandles: micro,
      vol24h: 350_000_000,
      maxSpreadBps: 8,
    });

    expect(evalFull).not.toBeNull();
    expect(evalMuted).not.toBeNull();
    expect(evalFull!.gates.some((g) => g.includes('حماية BTC'))).toBe(true);
    expect(evalMuted!.gates.some((g) => g.includes('حماية BTC'))).toBe(false);
    const flowFull = evalFull!.parts.find((p) => p.key === 'flow');
    const flowMuted = evalMuted!.parts.find((p) => p.key === 'flow');
    expect(flowFull?.detail.includes('رادار')).toBe(true);
    expect(flowMuted?.detail.includes('رادار')).toBe(false);
    const momFull = evalFull!.parts.find((p) => p.key === 'mom');
    const momMuted = evalMuted!.parts.find((p) => p.key === 'mom');
    expect(momMuted?.w).toBe(0);
    expect(momFull?.w).toBeGreaterThan(0);
  });

  test('2. trailingStopEnabled = false strictly prevents BE/TP1 stop advances during monitorPositionWithMarket', async () => {
    const uid = `u-trail-${Date.now().toString(36)}`;
    await repo.resetSimulation(uid, { newInitialCapital: 10_000, archiveHistory: false });
    const cur = await repo.getBotSettings(uid);
    await repo.saveBotSettings({
      ...cur,
      userId: uid,
      executionMode: 'MANUAL',
      trailingStopEnabled: false,
      smartProfitShield: false,
      smartTakeProfitEnabled: false,
      allowReentry: true,
      liquidityRadarGate: false,
    });

    const fakeEval = {
      i: 200,
      t: Date.now(),
      tClose: Date.now(),
      price: 100,
      atr: 2,
      atrp: 2,
      dir: 1,
      net: 0.55,
      score: 82,
      rawScore: 82,
      aligned: 5,
      parts: [],
      gates: [],
      warns: [],
      cap: 100,
      regime: { type: 'TREND', adx: 32, bwPct: 0.4, atrPct: 2, squeeze: false, expansion: true },
      regimeHTF: null,
      tf: { trigger: '15m', setup: '1h', trend: '4h', htf: '1d' },
      state: { trigger: {}, setup: {}, trend: {} },
      idx: { i: 200, iS: 50, iT: 20, iH: 10 },
      zones: {},
      sweeps: [],
      pools: [],
      range: null,
      vp: null,
      levels: [],
      sup: null,
      res: null,
      patterns: [],
      divs: [],
      evT: {},
      evS: {},
      pChg1h: 1,
      pChg4h: 2,
      deriv: null,
      book: null,
      orderFlow: null,
      tier: 'STRONG',
      grade: 'A',
      earlyEntry: {
        entryKind: 'EARLY_ENTRY',
        entryStatus: 'EARLY',
        distanceMovedPct: 0.4,
        remainingRR1: 1.8,
        stillValid: true,
        fomoChasing: false,
        earlyReason: 'توافق مبكر قوي',
        confirmFactors: ['OB', 'FVG'],
        missingConfirmations: [],
        breakdown: {
          zoneQuality: 16,
          structureShift: 15,
          momentumVolume: 14,
          liquidityConfirm: 11,
          mtfAlignment: 12,
          stopRrQuality: 8,
        },
      },
      plan: {
        ok: true,
        dir: 1,
        long: true,
        type: 'MARKET',
        entry: 100,
        price: 100,
        stop: 96,
        stopRef: 'SWING',
        risk: 4,
        riskATR: 2,
        riskPct: 4,
        tps: [
          { p: 106, label: 'TP1', real: true, r: 1.5, pct: 40 },
          { p: 110, label: 'TP2', real: true, r: 2.5, pct: 35 },
          { p: 114, label: 'TP3', real: true, r: 3.5, pct: 25 },
        ],
        rr1: 1.5,
        rr2: 2.5,
        rr3: 3.5,
        feeR: 0.05,
        size: {
          ok: true,
          note: 'ok',
          qty: 25,
          notional: 2500,
          lev: 3,
          safeMax: 10,
          riskUsd: 100,
          effRiskUsd: 100,
          effRiskPct: 1,
          margin: 850,
          limited: false,
          liq: 60,
          mmr: 0.005,
          maintenanceMarginUsd: 12.5,
          safetyBufferPct: 40,
          safetyOk: true,
        },
      },
    } as unknown as SignalEvaluation;

    const opened = await openPaperTrade({
      userId: uid,
      symbol: 'SOLUSDT',
      source: 'MANUAL',
      idempotencyKey: `trail-test-${uid}`,
      evaluation: fakeEval,
      meta: { step: 0.1, minQty: 0.1, minNotional: 5, tick: 0.01 },
    });
    expect(opened.ok).toBe(true);
    const pos = opened.position!;
    const origStop = pos.stopCurrent;

    // Hit TP1 while trailingStopEnabled = false -> TP1 hits, but stopCurrent stays unchanged
    const afterTp1 = await monitorPositionWithMarket({
      userId: uid,
      pos,
      markPrice: 106.5,
      lastPrice: 106.5,
    });
    expect(afterTp1.tps[0].hit).toBe(true);
    expect(afterTp1.stopCurrent).toBe(origStop);

    // Enable trailingStopEnabled = true and hit TP2 -> stopCurrent moves forward to TP1
    const s2 = await repo.getBotSettings(uid);
    await repo.saveBotSettings({ ...s2, trailingStopEnabled: true });
    const afterTp2 = await monitorPositionWithMarket({
      userId: uid,
      pos: afterTp1,
      markPrice: 110.5,
      lastPrice: 110.5,
    });
    expect(afterTp2.tps[1].hit).toBe(true);
    expect(afterTp2.stopCurrent).toBeGreaterThan(origStop);

    // 3. Close remaining manually -> verify PAPER telemetry persisted with tradingMode: 'PAPER'
    const closed = await closePaperPosition({
      userId: uid,
      position: afterTp2,
      exitPrice: 112,
      outcome: 'MANUAL',
      reasonLabel: 'اختبار الإغلاق اليدوي',
    });
    expect(closed.status).toBe('CLOSED');

    const analytics = await repo.getSignalAnalytics(uid, 50);
    const paperRec = analytics.find((r) => r.positionId === closed.id);
    expect(paperRec).toBeDefined();
    expect(paperRec?.tradingMode).toBe('PAPER');
    expect(paperRec?.timeframe).toBe('15m');
    expect(paperRec?.regime).toBe('TREND');
    expect(paperRec?.netPnlUsdt).toBeCloseTo(closed.netPnlUsdt, 2);
  });

  test('4. Live vs Paper telemetry isolation + Empirical-Bayes shrinkage + L2 Ridge Walk-Forward + Drift Guard', async () => {
    const uid = `u-quant-${Date.now().toString(36)}`;
    const now = Date.now();
    const recs: SignalTelemetryRecord[] = [];

    for (let i = 0; i < 24; i++) {
      const isLive = i % 4 === 0;
      const isWin = i < 16 ? i % 5 !== 0 : false; // recent 8 trades are losing to trigger Drift Guard!
      const netR = isWin ? 1.85 : -1.0;
      const sym = i % 2 === 0 ? 'BTCUSDT' : 'DOGEUSDT';
      const rec: SignalTelemetryRecord = {
        id: `qrec-${uid}-${i}`,
        userId: uid,
        symbol: sym,
        side: i % 3 === 0 ? 'SHORT' : 'LONG',
        strategyMode: 'early',
        tradingMode: isLive ? 'LIVE' : 'PAPER',
        entryKind: i % 2 === 0 ? 'EARLY_ENTRY' : 'CONFIRMED_ENTRY',
        entryStatus: i % 2 === 0 ? 'EARLY' : 'CONFIRMED',
        timeframe: i % 2 === 0 ? '15m' : '5m',
        regime: i % 2 === 0 ? 'TREND' : 'RANGING',
        score: isWin ? 84 : 68,
        rawScore: isWin ? 83 : 67,
        signalPrice: 100,
        entryPrice: 100,
        fillPrice: 100,
        distanceMovedPct: isWin ? 0.35 : 2.1,
        stillValid: true,
        earlyReason: 'test quant sample',
        confirmFactors: ['OB', 'FVG', 'CHoCH'],
        missingConfirmations: [],
        scoreBreakdown: {
          zoneQuality: isWin ? 18 : 6,
          structureShift: isWin ? 17 : 7,
          momentumVolume: isWin ? 16 : 8,
          liquidityConfirm: isWin ? 14 : 5,
          mtfAlignment: isWin ? 13 : 9,
          stopRrQuality: isWin ? 9 : 4,
          classicParts: {
            htf: isWin ? 0.9 : -0.1,
            trend: isWin ? 0.85 : 0.1,
            setup: isWin ? 0.8 : 0.2,
            mom: isWin ? 0.75 : -0.2,
            smc: isWin ? 0.9 : 0.1,
            loc: isWin ? 0.7 : 0.1,
            flow: isWin ? 0.85 : -0.3,
            deriv: isWin ? 0.6 : 0.0,
            book: isWin ? 0.5 : 0.0,
          },
        },
        takenByUserOrAuto: true,
        positionId: isLive ? `lpos-test-${i}` : `pos-test-${i}`,
        outcome: isWin ? 'TP2' : 'SL',
        closeReason: isWin ? 'TP2' : 'SL',
        netR,
        netPnlUsdt: netR * (isLive ? 200 : 100),
        tp1Hit: isWin,
        tp2Hit: isWin,
        tp3Hit: false,
        wasLateEntry: !isWin,
        createdAt: new Date(now - (30 - i) * 3600_000).toISOString(),
        closedAt: new Date(now - (30 - i) * 3600_000 + 1800_000).toISOString(),
      };
      recs.push(rec);
      await repo.upsertSignalAnalytics(rec);
    }

    const hydrated = await repo.getSignalAnalytics(uid, 50);
    expect(hydrated.filter((r) => r.tradingMode === 'LIVE').length).toBe(6);
    expect(hydrated.filter((r) => r.tradingMode === 'PAPER').length).toBe(18);

    // Empirical-Bayes edge shrinkage keeps small sample conservative
    const smallEdge = computeEmpiricalEdge('ETHUSDT', recs.slice(0, 2));
    expect(smallEdge.posteriorWinRate).toBeLessThan(70);
    expect(smallEdge.scoreOffset).toBeGreaterThanOrEqual(-3);
    expect(smallEdge.scoreOffset).toBeLessThanOrEqual(3);

    // Drift Guard should trigger on the 8-loss tail & lower riskMultiplier < 1 while tightening minScoreOffset > 0
    const adaptive = buildAdaptiveIntelligenceProfile(recs, DEFAULT_EARLY_WEIGHTS, DEFAULT_CLASSIC_WEIGHTS);
    expect(adaptive.sampleCount).toBe(24);
    expect(adaptive.driftAlert).toBe(true);
    expect(adaptive.riskMultiplier).toBeLessThan(1);
    expect(adaptive.minScoreOffset).toBeGreaterThanOrEqual(2);
    expect(adaptive.byMode.live.closed).toBe(6);
    expect(adaptive.byMode.paper.closed).toBe(18);

    // Early & Classic Walk-Forward Ridge tuning proposals
    const earlyProp = evaluateWeightTuningProposal(recs, DEFAULT_EARLY_WEIGHTS);
    expect(earlyProp.sufficientSample).toBe(true);
    const classicProp = evaluateClassicWeightTuning(recs, DEFAULT_CLASSIC_WEIGHTS);
    expect(classicProp.sufficientSample).toBe(true);

    // Strategy performance report cleanly separates PAPER vs LIVE
    const report = buildStrategyPerformanceReport(recs, DEFAULT_EARLY_WEIGHTS, 15, DEFAULT_CLASSIC_WEIGHTS);
    expect(report.byMode.paper.closedCount).toBe(18);
    expect(report.byMode.live.closedCount).toBe(6);
    expect(report.byMode.live.totalPnlUsdt).not.toBe(report.byMode.paper.totalPnlUsdt);

    // Candidate priority incorporates adaptive symbol edge
    const mockEval = {
      score: 78,
      rawScore: 78,
      aligned: 5,
      dir: 1,
      regime: { type: 'TREND', adx: 30, bwPct: 0.4, atrPct: 1.5, squeeze: false, expansion: true },
      tf: { trigger: '15m', setup: '1h', trend: '4h', htf: '1d' },
      plan: { ok: true, rr1: 2.0 },
      earlyEntry: { entryKind: 'EARLY_ENTRY', entryStatus: 'EARLY', remainingRR1: 2.0, stillValid: true, fomoChasing: false },
    } as unknown as SignalEvaluation;
    const priorityBtc = computeCandidatePriority(mockEval, 'BTCUSDT', adaptive);
    expect(Number.isFinite(priorityBtc)).toBe(true);
    expect(priorityBtc).toBeGreaterThan(50);
  });

  test('5. Admin Dashboard & User Detail APIs strictly separate PAPER vs LIVE metrics', async () => {
    const uid = `u-adminsplit-${Date.now().toString(36)}`;
    const now = new Date().toISOString();

    await platformRepo.saveProfile({
      userId: uid,
      email: `${uid}@cipher.test`,
      displayName: 'Audit Trader',
      role: 'user',
      status: 'active',
      subscriptionStatus: 'ACTIVE',
      devices: ['dev-1'],
      createdAt: now,
      updatedAt: now,
    });

    // PAPER side: wallet + 1 open trade + 1 closed win
    await repo.resetSimulation(uid, { newInitialCapital: 12_500, archiveHistory: false });
    await repo.upsertTrade({
      id: `p-open-${uid}`,
      userId: uid,
      idempotencyKey: `k1-${uid}`,
      symbol: 'BTCUSDT',
      side: 'LONG',
      orderType: 'MARKET',
      status: 'OPEN',
      score: 82,
      tier: 'STRONG',
      mode: 'intraday',
      entryPrice: 60000,
      stopLoss: 59000,
      stopCurrent: 59000,
      liqPrice: 52000,
      markPriceLast: 60500,
      maintenanceMarginRate: 0.005,
      maintenanceMarginUsdt: 15,
      leverage: 5,
      qty: 0.1,
      remainingQty: 0.1,
      notionalUsdt: 6000,
      marginUsdt: 1200,
      tps: [{ p: 62000, pct: 100, hit: false, r: 2 }],
      feesUsdt: 2.4,
      slippageUsdt: 0,
      fundingUsdt: 0,
      realizedPnlUsdt: 0,
      netPnlUsdt: 0,
      rMultiple: null,
      outcome: null,
      exitPrice: null,
      lastFundingTs: Date.now(),
      safetyBufferPct: 50,
      openedAt: now,
      filledAt: now,
      closedAt: null,
    });
    await repo.upsertTrade({
      id: `p-closed-${uid}`,
      userId: uid,
      idempotencyKey: `k2-${uid}`,
      symbol: 'SOLUSDT',
      side: 'LONG',
      orderType: 'MARKET',
      status: 'CLOSED',
      score: 86,
      tier: 'STRONG',
      mode: 'early',
      entryPrice: 100,
      stopLoss: 95,
      stopCurrent: 95,
      liqPrice: 80,
      markPriceLast: 110,
      maintenanceMarginRate: 0.005,
      maintenanceMarginUsdt: 2,
      leverage: 5,
      qty: 10,
      remainingQty: 0,
      notionalUsdt: 1000,
      marginUsdt: 200,
      tps: [{ p: 110, pct: 100, hit: true, r: 2 }],
      feesUsdt: 1,
      slippageUsdt: 0,
      fundingUsdt: 0,
      realizedPnlUsdt: 100,
      netPnlUsdt: 99,
      rMultiple: 1.98,
      outcome: 'TP3',
      exitPrice: 110,
      lastFundingTs: Date.now(),
      safetyBufferPct: 60,
      openedAt: now,
      filledAt: now,
      closedAt: now,
    });

    // LIVE side: distinct balance (3400), distinct live position (+415 PnL on ETHUSDT)
    const liveSettings = await platformRepo.getLiveSettings(uid);
    await platformRepo.saveLiveSettings({
      ...liveSettings,
      tradingMode: 'LIVE',
      activeConnectionId: `conn-${uid}`,
    });
    await platformRepo.saveLiveSnapshot({
      id: `lsnap-${uid}`,
      userId: uid,
      connectionId: `conn-${uid}`,
      exchange: 'binance',
      marketType: 'futures',
      isTestnet: false,
      totalBalanceUsdt: 3400,
      availableBalanceUsdt: 2900,
      marginUsedUsdt: 500,
      unrealizedPnlUsdt: 25,
      realizedPnlUsdt: 415,
      assets: [{ asset: 'USDT', free: 2900, locked: 500, walletBalance: 3400 }],
      accountStatus: 'CONNECTED',
      lastSyncAt: now,
    });
    await platformRepo.saveLivePosition({
      id: `lpos-open-${uid}`,
      userId: uid,
      connectionId: `conn-${uid}`,
      exchange: 'binance',
      marketType: 'futures',
      isTestnet: false,
      symbol: 'ETHUSDT',
      side: 'SHORT',
      status: 'OPEN',
      protectionStatus: 'ACTIVE_PROTECTED',
      entryPrice: 3200,
      markPrice: 3150,
      qty: 1,
      remainingQty: 1,
      protectedQty: 1,
      leverage: 4,
      marginUsdt: 800,
      liqPrice: 3900,
      score: 84,
      managedAfterLiveOff: false,
      stopLoss: 3280,
      takeProfit: 3040,
      realizedPnlUsdt: 0,
      unrealizedPnlUsdt: 50,
      feesUsdt: 1.2,
      openedAt: now,
    });
    await platformRepo.saveLivePosition({
      id: `lpos-closed-${uid}`,
      userId: uid,
      connectionId: `conn-${uid}`,
      exchange: 'binance',
      marketType: 'futures',
      isTestnet: false,
      symbol: 'ETHUSDT',
      side: 'LONG',
      status: 'CLOSED',
      protectionStatus: 'ACTIVE_PROTECTED',
      entryPrice: 3000,
      markPrice: 3415,
      qty: 1,
      remainingQty: 0,
      protectedQty: 0,
      leverage: 4,
      marginUsdt: 750,
      liqPrice: 2300,
      score: 88,
      managedAfterLiveOff: false,
      stopLoss: 2920,
      takeProfit: 3400,
      realizedPnlUsdt: 415,
      unrealizedPnlUsdt: 0,
      feesUsdt: 2.5,
      openedAt: now,
      closedAt: now,
    });

    const overview = await adminService.getDashboardOverview();
    expect(overview.kpis.paper.totalBalanceUsdt).toBeGreaterThanOrEqual(12_500);
    expect(overview.kpis.paper.openTrades).toBeGreaterThanOrEqual(1);
    expect(overview.kpis.live.totalSnapshotEquityUsdt).toBeGreaterThanOrEqual(3_400);
    expect(overview.kpis.live.openPositions).toBeGreaterThanOrEqual(1);
    expect(overview.analytics.topSymbolsPaper.some((x) => x.symbol === 'BTCUSDT' || x.symbol === 'SOLUSDT')).toBe(true);
    expect(overview.analytics.topSymbolsLive.some((x) => x.symbol === 'ETHUSDT')).toBe(true);

    const users = await adminService.listUsersDetailed();
    const target = users.find((u) => u.profile.userId === uid);
    expect(target).toBeDefined();
    expect(target?.paper.balanceUsdt).toBeCloseTo(12_500, 1);
    expect(target?.paper.openTradesCount).toBe(1);
    expect(target?.paper.closedTradesCount).toBe(1);
    expect(target?.live.totalBalanceUsdt).toBeCloseTo(3_400, 1);
    expect(target?.live.realizedPnlUsdt).toBeCloseTo(412.5, 1);
    expect(target?.live.openPositionsCount).toBe(1);

    const details = await adminService.getUserDeepDetails(uid);
    expect(details).not.toBeNull();
    expect(details?.paperWallet.balanceUsdt).toBeCloseTo(12_500, 1);
    expect(details?.paperStats.closedTrades).toBe(1);
    expect(details?.paperTrades.length).toBe(2);
    expect(details?.snapshot?.totalBalanceUsdt).toBeCloseTo(3_400, 1);
    expect(details?.liveStats.closedPositions).toBe(1);
    expect(details?.livePositions.length).toBe(2);
  });
});
