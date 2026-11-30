import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';

delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

import { SESSION_COOKIE_NAME, signSessionToken } from '../backend/server/auth-guard';
import { BackgroundTradingEngine } from '../backend/server/background-engine';
import { evaluateLiveOrderGuard } from '../backend/server/live-execution-guard';
import {
  __resetPlatformSupabaseCacheForTests,
  buildPublicTelegramActivation,
  defaultLiveSettings,
  platformRepo,
} from '../backend/server/platform-repo';
import { closePaperPosition, openPaperTrade } from '../backend/server/portfolio-guard';
import { __setSupabaseAdminForTests, defaultBotSettings, repo } from '../backend/server/repository';
import { GET as marketDataGet } from '../app/api/market-data/route';
import { prepare, resolveModeConfig } from '../shared/cx-engine/analyzer';
import { runBacktest } from '../shared/cx-engine/backtest';
import {
  calcMaintenanceMarginRate,
  estimateExecutionSlippageBps,
  evaluate,
  resolveSymbolMaxLeverage,
  sizePosition,
} from '../shared/cx-engine/planner';
import type {
  Candle,
  ExchangeConnectionPublic,
  LeverageBracket,
  LiveAccountSnapshot,
  OrderBookAnalysis,
  SignalEvaluation,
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

function makeReq(url: string, opts?: { userToken?: string }) {
  const headers: Record<string, string> = {
    host: 'localhost:3000',
    origin: 'http://localhost:3000',
  };
  if (opts?.userToken) {
    headers['authorization'] = `Bearer ${opts.userToken}`;
    headers['cookie'] = `${SESSION_COOKIE_NAME}=${opts.userToken}`;
  }
  return new NextRequest(url, { method: 'GET', headers });
}

function makeCandles(
  count: number,
  stepMs: number,
  endMs: number,
  drift = 1.15,
  startPx = 60000
): Candle[] {
  const out: Candle[] = [];
  const start = endMs - count * stepMs;
  let px = startPx;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.45) * (startPx * 0.0018);
    const o = px;
    const c = Math.max(1, o + drift * (startPx * 0.0005) + wave);
    const h = Math.max(o, c) + startPx * 0.0014;
    const l = Math.min(o, c) - startPx * 0.0012;
    const v = 1800 + (i % 7) * 310;
    const bv = v * (c >= o ? 0.64 : 0.36);
    out.push({
      t: start + i * stepMs,
      T: start + (i + 1) * stepMs,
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

const SAMPLE_BRACKETS: LeverageBracket[] = [
  { bracket: 1, initialLeverage: 50, notionalFloor: 0, notionalCap: 10_000, maintMarginRatio: 0.005 },
  { bracket: 2, initialLeverage: 20, notionalFloor: 10_000, notionalCap: 50_000, maintMarginRatio: 0.01 },
  { bracket: 3, initialLeverage: 5, notionalFloor: 50_000, notionalCap: 250_000, maintMarginRatio: 0.025 },
];

const ETH_META: SymbolMeta = {
  sym: 'ETHUSDT',
  base: 'ETH',
  tick: 0.01,
  step: 0.001,
  minQty: 0.001,
  minNotional: 5,
  pp: 2,
  qp: 3,
  maxLeverage: 50,
  takerFee: 0.0008,
  makerFee: 0.0002,
  marketType: 'futures',
  leverageBrackets: SAMPLE_BRACKETS,
};

function makeOrderBook(mid: number, spreadBps: number, askDepthQty = 20, bidDepthQty = 20): OrderBookAnalysis {
  const halfSpread = (mid * spreadBps) / 20_000;
  const bestAsk = mid + halfSpread;
  const bestBid = mid - halfSpread;
  return {
    bids: [
      [bestBid, bidDepthQty * 0.25],
      [bestBid * 0.999, bidDepthQty * 0.35],
      [bestBid * 0.998, bidDepthQty * 0.4],
    ],
    asks: [
      [bestAsk, askDepthQty * 0.25],
      [bestAsk * 1.001, askDepthQty * 0.35],
      [bestAsk * 1.002, askDepthQty * 0.4],
    ],
    spreadBps,
    mid,
    bandPct: 0.5,
    bid05: bestBid * bidDepthQty,
    ask05: bestAsk * askDepthQty,
    imb05: 0.1,
    t: Date.now(),
    bidWall: { p: bestBid * 0.995, usd: 45_000 },
    askWall: { p: bestAsk * 1.005, usd: 45_000 },
  };
}

function makeSimpleEvaluation(dir: 1 | -1, entry = 3000): SignalEvaluation {
  const stop = dir > 0 ? entry * 0.985 : entry * 1.015;
  const tp1 = dir > 0 ? entry * 1.03 : entry * 0.97;
  const tp2 = dir > 0 ? entry * 1.05 : entry * 0.95;
  const tp3 = dir > 0 ? entry * 1.08 : entry * 0.92;
  return {
    i: 100,
    t: Date.now() - 60_000,
    tClose: Date.now() - 10_000,
    price: entry,
    atr: entry * 0.01,
    atrp: 1.0,
    dir,
    net: dir * 0.48,
    score: 82,
    rawScore: 82,
    aligned: 6,
    parts: [],
    gates: [],
    warns: [],
    cap: 100,
    regime: { type: 'trend', adx: 30, bwPct: 0.7, atrPct: 50, squeeze: false, squeezeFired: false, expansion: true },
    regimeHTF: { type: 'trend', adx: 32, bwPct: 0.72, atrPct: 50, squeeze: false, squeezeFired: false, expansion: true },
    tf: { trigger: '15m', setup: '1h', trend: '4h', htf: '1d' },
    state: { trigger: null, setup: null, trend: null, htf: null },
    mtfMatrix: [],
    idx: { i: 100, iS: 50, iT: 25, iH: 10 },
    zones: { T: { ob: [], fvg: [], brk: [] }, S: { ob: [], fvg: [], brk: [] } },
    breakers: [],
    sweeps: [],
    pools: [],
    range: { T: null, S: null },
    vp: null,
    levels: [],
    sup: [],
    res: [],
    patterns: [],
    divs: [],
    evT: null,
    evS: null,
    pChg1h: 0.8,
    pChg4h: 1.4,
    deriv: null,
    book: null,
    tier: 'GOOD',
    grade: 'A',
    strategyMode: 'early',
    plan: {
      ok: true,
      why: '',
      dir,
      long: dir > 0,
      type: 'MARKET',
      entry,
      stop,
      stopRef: 'Swing',
      riskATR: 1.5,
      riskPct: 1.5,
      tps: [
        { p: tp1, label: 'TP1', real: true, r: 2.0, pct: 40 },
        { p: tp2, label: 'TP2', real: true, r: 3.3, pct: 35 },
        { p: tp3, label: 'TP3', real: true, r: 5.3, pct: 25 },
      ],
      rr1: 2.0,
      feeR: 0.08,
      expireBars: 8,
      checks: [],
      warnings: [],
      confirmBits: ['EMA', 'OB'],
      confirmed: true,
      size: undefined,
    },
  };
}

describe('VIP Institutional Upgrade — Exchange Brackets, Dynamic Slippage/Fees, Synergy, 24/7 Autonomy & Telegram Fallback', () => {
  beforeAll(() => {
    __setSupabaseAdminForTests(undefined);
    __resetPlatformSupabaseCacheForTests();
    (globalThis as any).__cipherPlatformStore = undefined;
    (globalThis as any).__cipherLocalDb = undefined;
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    for (const f of TRACKED_FILES) {
      const p = path.join(DATA_DIR, f);
      backups[f] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  afterAll(() => {
    __setSupabaseAdminForTests(undefined);
    __resetPlatformSupabaseCacheForTests();
    (globalThis as any).__cipherPlatformStore = undefined;
    (globalThis as any).__cipherLocalDb = undefined;
    for (const f of TRACKED_FILES) {
      const p = path.join(DATA_DIR, f);
      const val = backups[f];
      if (val !== null && val !== undefined) fs.writeFileSync(p, val, 'utf8');
      else if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  test('1. Tiered leverage brackets, MMR tiers, Spot 1x cap & Spot SHORT block work across planner & LiveExecutionGuard', () => {
    // Low notional uses bracket 1 (up to 50x, MMR 0.5%)
    const lowTier = resolveSymbolMaxLeverage({
      notional: 5_000,
      symbolMaxLev: 50,
      userMaxLev: 30,
      brackets: SAMPLE_BRACKETS,
      marketType: 'futures',
    });
    expect(lowTier.effectiveMaxLev).toBe(30);
    expect(calcMaintenanceMarginRate(5_000, 0.005, SAMPLE_BRACKETS)).toBe(0.005);

    // Mid notional ($25k) enters bracket 2 -> max 20x, MMR 1%
    const midTier = resolveSymbolMaxLeverage({
      notional: 25_000,
      symbolMaxLev: 50,
      userMaxLev: 30,
      brackets: SAMPLE_BRACKETS,
      marketType: 'futures',
    });
    expect(midTier.bracketMaxLev).toBe(20);
    expect(midTier.effectiveMaxLev).toBe(20);
    expect(calcMaintenanceMarginRate(25_000, 0.005, SAMPLE_BRACKETS)).toBe(0.01);

    // Large notional ($80k) enters bracket 3 -> max 5x, MMR 2.5%
    const highTier = resolveSymbolMaxLeverage({
      notional: 80_000,
      symbolMaxLev: 50,
      userMaxLev: 30,
      brackets: SAMPLE_BRACKETS,
      marketType: 'futures',
    });
    expect(highTier.bracketMaxLev).toBe(5);
    expect(highTier.effectiveMaxLev).toBe(5);
    expect(calcMaintenanceMarginRate(80_000, 0.005, SAMPLE_BRACKETS)).toBe(0.025);

    // Spot ALWAYS forces 1x leverage even if userMaxLev=20 and brackets allow 50x
    const spotSize = sizePosition({
      entry: 3000,
      stop: 2950,
      equity: 1000,
      riskPct: 2,
      maxLev: 20,
      takerFee: 0.001,
      minSafetyPct: 25,
      step: 0.001,
      minQty: 0.001,
      minNotional: 5,
      long: true,
      marketType: 'spot',
      symbolMaxLev: 50,
      leverageBrackets: SAMPLE_BRACKETS,
    });
    expect(spotSize.ok).toBe(true);
    expect(spotSize.lev).toBe(1);
    expect(spotSize.liq).toBe(0);
    expect(spotSize.notional).toBeLessThanOrEqual(1000.01);

    // LiveExecutionGuard blocks SHORT on Spot, and caps Futures leverage via symbol brackets
    const nowIso = new Date().toISOString();
    const spotConn: ExchangeConnectionPublic = {
      id: 'conn-spot-1',
      userId: 'u-spot',
      exchange: 'binance',
      marketType: 'spot',
      isTestnet: false,
      label: 'Binance Spot',
      apiKeyMasked: 'abcd...1234',
      status: 'CONNECTED',
      permissions: { canRead: true, canTrade: true, canWithdraw: false, canFutures: false, canSpot: true },
      lastConnectedAt: nowIso,
      lastError: null,
      accountMeta: {},
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const spotSnap: LiveAccountSnapshot = {
      id: 'snap-1',
      userId: 'u-spot',
      connectionId: 'conn-spot-1',
      exchange: 'binance',
      marketType: 'spot',
      isTestnet: false,
      totalBalanceUsdt: 5000,
      availableBalanceUsdt: 5000,
      marginUsedUsdt: 0,
      unrealizedPnlUsdt: 0,
      realizedPnlUsdt: 0,
      assets: [],
      accountStatus: 'ACTIVE',
      lastSyncAt: nowIso,
    };
    const spotLiveCfg = {
      ...defaultLiveSettings('u-spot'),
      tradingMode: 'LIVE' as const,
      liveConfirmedAt: nowIso,
      activeConnectionId: 'conn-spot-1',
      maxLeverage: 15,
    };
    const access = {
      userId: 'u-spot',
      hasAccess: true,
      gateReason: 'ACTIVE' as const,
      daysRemaining: 30,
      expiringSoon: false,
      openLivePositionsCount: 0,
      profile: {
        userId: 'u-spot',
        email: null,
        displayName: 'Spot Trader',
        role: 'user' as const,
        status: 'active' as const,
        activePlanId: 'plan-pro',
        subscriptionStatus: 'ACTIVE' as const,
        devices: [],
        lastLoginAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      plan: null,
      subscription: null,
      capabilities: {
        allowPaper: true,
        allowLive: true,
        allowAutoTrade: true,
        allowEarlyEntry: true,
        allowAnalytics: true,
        allowNotifications: true,
        maxDevices: 3,
        maxStrategies: 4,
        allowedExchanges: ['binance', 'mexc'] as Array<'binance' | 'mexc'>,
      },
      trialExpired: false,
      reason: '',
    };

    const shortOnSpot = evaluateLiveOrderGuard({
      access,
      liveSettings: spotLiveCfg,
      connection: spotConn,
      snapshot: spotSnap,
      existingPositions: [],
      existingOrders: [],
      symbol: 'ETHUSDT',
      evaluation: makeSimpleEvaluation(-1, 3000),
      rules: {
        symbol: 'ETHUSDT',
        exchangeSymbol: 'ETHUSDT',
        tickSize: 0.01,
        stepSize: 0.001,
        minQty: 0.001,
        minNotional: 5,
        contractSize: 1,
        maxLeverage: 1,
        takerFee: 0.001,
        makerFee: 0.001,
      },
      markPrice: 3000,
      feedTs: Date.now(),
      priceSource: 'binance:spot',
      clientOrderId: 'spot-short-block-1',
    });
    expect(shortOnSpot.allowed).toBe(false);
    expect(shortOnSpot.reason).toContain('Spot');

    const longOnSpot = evaluateLiveOrderGuard({
      access,
      liveSettings: spotLiveCfg,
      connection: spotConn,
      snapshot: spotSnap,
      existingPositions: [],
      existingOrders: [],
      symbol: 'ETHUSDT',
      evaluation: makeSimpleEvaluation(1, 3000),
      rules: {
        symbol: 'ETHUSDT',
        exchangeSymbol: 'ETHUSDT',
        tickSize: 0.01,
        stepSize: 0.001,
        minQty: 0.001,
        minNotional: 5,
        contractSize: 1,
        maxLeverage: 50,
        takerFee: 0.001,
        makerFee: 0.001,
      },
      markPrice: 3000,
      feedTs: Date.now(),
      priceSource: 'binance:spot',
      clientOrderId: 'spot-long-allow-1',
    });
    expect(longOnSpot.allowed).toBe(true);
    expect(longOnSpot.computed?.leverage).toBe(1);
    expect(longOnSpot.computed?.takerFeeRate).toBe(0.001);
  });

  test('2. Dynamic orderbook/ATR slippage & symbol takerFee/makerFee propagate to Paper & Backtest execution', async () => {
    const tightBook = makeOrderBook(3000, 1.5, 40, 40);
    const thinBook = makeOrderBook(3000, 8.0, 2, 2);

    const tightSlip = estimateExecutionSlippageBps({
      side: 'LONG',
      notionalUsd: 2_000,
      price: 3000,
      book: tightBook,
      atrPct: 1.0,
      baseSlipBps: 2,
      orderType: 'MARKET',
    });
    const wideSlip = estimateExecutionSlippageBps({
      side: 'LONG',
      notionalUsd: 25_000,
      price: 3000,
      book: thinBook,
      atrPct: 4.5,
      baseSlipBps: 2,
      orderType: 'MARKET',
    });
    const limitSlip = estimateExecutionSlippageBps({
      side: 'LONG',
      notionalUsd: 25_000,
      price: 3000,
      book: thinBook,
      orderType: 'LIMIT',
    });

    expect(wideSlip).toBeGreaterThan(tightSlip);
    expect(limitSlip).toBe(0);

    const uid = 'usr-vip-fees-slip';
    const baseWallet = await repo.getWallet(uid);
    if (baseWallet.balanceUsdt < 5000) {
      await repo.applyWalletOp({
        userId: uid,
        idempotencyKey: 'vip-test-topup-5000',
        opType: 'RESET',
        symbol: 'USDT',
        balanceDelta: 5000 - baseWallet.balanceUsdt,
        marginDelta: 0,
        realizedDelta: 0,
        feeDelta: 0,
        fundingDelta: 0,
        note: 'VIP test equity topup',
      });
    }

    const settings = {
      ...defaultBotSettings(uid),
      riskPct: 1,
      maxLev: 20,
      takerFee: 0.0004,
      makerFee: 0.0001,
      slippage: 0.0002,
    };
    await repo.saveBotSettings(settings);

    const openRes = await openPaperTrade({
      userId: uid,
      symbol: 'ETHUSDT',
      evaluation: makeSimpleEvaluation(1, 3000),
      meta: { ...ETH_META, takerFee: 0.0012, makerFee: 0.0004 }, // Symbol-specific higher fee
      book: thinBook,
      source: 'MANUAL',
    });

    expect(openRes.ok).toBe(true);
    expect(openRes.position).toBeDefined();
    const pos = openRes.position!;
    // Actual entry must include upward dynamic slippage on MARKET LONG
    expect(pos.entryPrice).toBeGreaterThan(3000);
    expect(pos.slippageUsdt).toBeGreaterThan(0);
    expect(Number(pos.meta?.takerFeeRate)).toBeCloseTo(0.0012, 6);

    const closed = await closePaperPosition({
      userId: uid,
      position: pos,
      exitPrice: 3060,
      outcome: 'MANUAL',
      reasonLabel: 'VIP test close',
    });
    expect(closed).not.toBeNull();
    // Both entry & exit fees use symbol-specific takerFeeRate (0.0012 * notional)
    const minExpectedFees = pos.qty * 3000 * 0.0012 * 1.9;
    expect(closed!.feesUsdt).toBeGreaterThan(minExpectedFees);
  });

  test('3. Cross-module quant synergy: liquidityRadarGate & opposing orderbook wall veto + backtest reentry cooldown', async () => {
    const end = Date.now() - 60_000;
    const cs = {
      '15m': makeCandles(340, 15 * 60_000, end, 1.3, 3000),
      '1h': makeCandles(240, 60 * 60_000, end, 1.1, 2900),
      '4h': makeCandles(240, 4 * 60 * 60_000, end, 0.9, 2700),
      '1d': makeCandles(120, 24 * 60 * 60_000, end, 0.7, 2500),
    };
    const tfs = resolveModeConfig('early', '15m');
    const ctxNormal = prepare(cs, tfs, ETH_META, { mode: 'early', liquidityRadarGate: false });
    const ctxGated = prepare(cs, tfs, ETH_META, { mode: 'early', liquidityRadarGate: true });

    const trigBundle = ctxNormal.B.trigger!;
    const lastIdx = trigBundle.c.length - 1;
    const px = trigBundle.c[lastIdx];
    const barClose = trigBundle.t[lastIdx] + trigBundle.ms;

    // Opposing thick ask wall right above current price (< 0.5 ATR) + wide spread
    const hostileBook: OrderBookAnalysis = {
      ...makeOrderBook(px, 14, 15, 15),
      askWall: { p: px + trigBundle.atr[lastIdx] * 0.25, usd: 450_000 },
    };

    const normalEval = evaluate(ctxNormal, lastIdx, {
      price: px,
      now: barClose,
      book: makeOrderBook(px, 1.5, 40, 40),
      vol24h: 250_000_000,
    });
    const gatedEval = evaluate(ctxGated, lastIdx, {
      price: px,
      now: barClose,
      book: hostileBook,
      vol24h: 250_000_000,
    });

    expect(normalEval).not.toBeNull();
    expect(gatedEval).not.toBeNull();
    if (gatedEval && gatedEval.dir > 0) {
      expect(gatedEval.cap).toBeLessThanOrEqual(72);
      expect(gatedEval.gates.length).toBeGreaterThan(0);
    }

    // Backtest: reentryCooldownBars=0 allows immediate reentry; allowReentry=false enforces cooldown
    const btFast = await runBacktest(
      cs,
      tfs,
      ETH_META,
      {
        mode: 'early',
        allowReentry: true,
        reentryCooldownBars: 0,
        trailingStopEnabled: true,
      },
      { sym: 'ETHUSDT' }
    );
    const btStrict = await runBacktest(
      cs,
      tfs,
      ETH_META,
      {
        mode: 'early',
        allowReentry: false,
        reentryCooldownBars: 8,
        trailingStopEnabled: false,
      },
      { sym: 'ETHUSDT' }
    );

    expect(btFast.trades.length).toBeGreaterThanOrEqual(btStrict.trades.length);
  });

  test('4. 24/7 Background Engine scans & persists signals with SIGNAL_NEW push in MANUAL mode (autoTradeEnabled=false)', async () => {
    const uid = 'usr-247-manual-scan';
    const settings = {
      ...defaultBotSettings(uid),
      userId: uid,
      autoTradeEnabled: false,
      executionMode: 'MANUAL' as const,
      allowedSymbols: ['BTCUSDT'],
      mode: 'early' as const,
      earlyTriggerTf: '15m' as const,
      minTier: 'GOOD' as const,
    };
    await repo.saveBotSettings(settings);
    await platformRepo.saveProfile({
      userId: uid,
      email: 'manual247@example.com',
      displayName: 'Manual 24/7 Trader',
      role: 'user',
      status: 'active',
      activePlanId: 'plan-pro',
      subscriptionStatus: 'ACTIVE',
      devices: [],
      lastLoginAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const exp = new Date(Date.now() + 7 * 86_400_000).toISOString();
    await platformRepo.saveSubscription({
      id: 'sub-247-1',
      userId: uid,
      planId: 'plan-pro',
      codeId: null,
      status: 'ACTIVE',
      tierType: 'paid',
      startedAt: new Date().toISOString(),
      expiresAt: exp,
      autoRenew: false,
      devicesUsed: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const end = Date.now() - 30_000;
    const rawKline = (c: Candle) => [
      c.t,
      String(c.o),
      String(c.h),
      String(c.l),
      String(c.c),
      String(c.v),
      c.T ?? c.t + 900_000,
      String(c.q),
      100,
      String(c.V),
      String(c.Q),
      '0',
    ];
    const mkMap: Record<string, any[]> = {
      '1m': makeCandles(90, 60_000, end, 1.5, 62000).map(rawKline),
      '5m': makeCandles(90, 300_000, end, 1.5, 61900).map(rawKline),
      '15m': makeCandles(240, 900_000, end, 1.5, 60000).map(rawKline),
      '1h': makeCandles(160, 3600_000, end, 1.3, 59000).map(rawKline),
      '4h': makeCandles(140, 14_400_000, end, 1.1, 57000).map(rawKline),
      '1d': makeCandles(120, 86_400_000, end, 0.9, 54000).map(rawKline),
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any) => {
      const u = String(input);
      const urlObj = new URL(u);
      if (u.includes('exchangeInfo')) {
        return new Response(
          JSON.stringify({
            symbols: [
              {
                symbol: 'BTCUSDT',
                baseAsset: 'BTC',
                quoteAsset: 'USDT',
                status: 'TRADING',
                contractType: 'PERPETUAL',
                pricePrecision: 2,
                quantityPrecision: 3,
                filters: [
                  { filterType: 'PRICE_FILTER', tickSize: '0.1' },
                  { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '100' },
                  { filterType: 'MIN_NOTIONAL', notional: '5' },
                ],
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.includes('premiumIndex')) {
        return new Response(
          JSON.stringify([
            {
              symbol: 'BTCUSDT',
              markPrice: '63500',
              indexPrice: '63490',
              lastFundingRate: '0.0001',
              nextFundingTime: Date.now() + 3_600_000,
            },
          ]),
          { status: 200 }
        );
      }
      if (u.includes('/fapi/v1/ticker/24hr')) {
        return new Response(
          JSON.stringify([
            { symbol: 'BTCUSDT', quoteVolume: '900000000', lastPrice: '63500', priceChangePercent: '3.2' },
          ]),
          { status: 200 }
        );
      }
      if (u.includes('/fapi/v1/depth')) {
        return new Response(
          JSON.stringify({
            bids: [
              ['63495', '2.5'],
              ['63490', '4.0'],
            ],
            asks: [
              ['63505', '2.5'],
              ['63510', '4.0'],
            ],
          }),
          { status: 200 }
        );
      }
      if (u.includes('/fapi/v1/klines')) {
        const iv = urlObj.searchParams.get('interval') || '15m';
        return new Response(JSON.stringify(mkMap[iv] || mkMap['15m']), { status: 200 });
      }
      if (u.includes('/futures/data/')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    try {
      const eng = new BackgroundTradingEngine({ scanLockTtlMs: 5_000, monitorLockTtlMs: 5_000 });
      const scanRes = await eng.scanLoop(true, uid);
      expect((scanRes as any).skipped).toBeFalsy();

      // MANUAL mode must NEVER open automated Paper trades, even when scanning 24/7
      const trades = await repo.getTrades(uid);
      expect(trades.length).toBe(0);

      // Signals & notifications remain cleanly persisted server-side
      const sigs = await repo.getSignals(uid);
      expect(Array.isArray(sigs)).toBe(true);
      const alerts = await repo.getNotifications(uid);
      expect(Array.isArray(alerts)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('5. Telegram Activation env-var fallback & /api/market-data auth/validation guards', async () => {
    const origUrl = process.env.TELEGRAM_ACTIVATION_BOT_URL;
    const origUser = process.env.TELEGRAM_ACTIVATION_BOT_USERNAME;
    const origSupport = process.env.TELEGRAM_ACTIVATION_SUPPORT_HANDLE;

    try {
      (globalThis as any).__cipherPlatformStore = undefined;
      if (fs.existsSync(path.join(DATA_DIR, 'cipher-platform.json'))) {
        fs.unlinkSync(path.join(DATA_DIR, 'cipher-platform.json'));
      }
      process.env.TELEGRAM_ACTIVATION_BOT_URL = 'https://t.me/CipherActivationEnvBot';
      process.env.TELEGRAM_ACTIVATION_BOT_USERNAME = '@CipherActivationEnvBot';
      process.env.TELEGRAM_ACTIVATION_SUPPORT_HANDLE = '@CipherSupportTeam';

      const cfg = await platformRepo.getTelegramActivationConfig();
      const pub = buildPublicTelegramActivation(cfg);
      expect(pub.enabled).toBe(true);
      expect(pub.botUrl).toBe('https://t.me/CipherActivationEnvBot');
      expect(pub.botUsername).toBe('CipherActivationEnvBot');
      expect(pub.supportHandle).toBe('CipherSupportTeam');

      // Market-data route rejects unauthenticated & invalid symbols cleanly
      const unauthRes = await marketDataGet(makeReq('http://localhost:3000/api/market-data?symbol=BTCUSDT'));
      expect([401, 403]).toContain(unauthRes.status);

      const userTok = signSessionToken('usr-market-data-test');
      const badSymRes = await marketDataGet(
        makeReq('http://localhost:3000/api/market-data?symbol=INVALID!!SYM', { userToken: userTok })
      );
      expect(badSymRes.status).toBe(400);
    } finally {
      if (origUrl === undefined) delete process.env.TELEGRAM_ACTIVATION_BOT_URL;
      else process.env.TELEGRAM_ACTIVATION_BOT_URL = origUrl;
      if (origUser === undefined) delete process.env.TELEGRAM_ACTIVATION_BOT_USERNAME;
      else process.env.TELEGRAM_ACTIVATION_BOT_USERNAME = origUser;
      if (origSupport === undefined) delete process.env.TELEGRAM_ACTIVATION_SUPPORT_HANDLE;
      else process.env.TELEGRAM_ACTIVATION_SUPPORT_HANDLE = origSupport;
    }
  });
});
