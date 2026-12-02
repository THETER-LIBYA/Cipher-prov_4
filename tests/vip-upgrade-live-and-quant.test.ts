import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';

delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

import { BinanceExchangeAdapter } from '../backend/server/adapters/binance-adapter';
import { SESSION_COOKIE_NAME, signSessionToken } from '../backend/server/auth-guard';
import { BackgroundTradingEngine } from '../backend/server/background-engine';
import type { HttpFetchLike } from '../backend/server/exchange-adapter';
import { liveEngine } from '../backend/server/live-engine';
import { evaluateLiveOrderGuard } from '../backend/server/live-execution-guard';
import {
  __resetPlatformLocalStoreForTests,
  __resetPlatformSupabaseCacheForTests,
  __setPlatformSupabaseForTests,
  buildPublicTelegramActivation,
  defaultLiveSettings,
  platformRepo,
} from '../backend/server/platform-repo';
import { closePaperPosition, openPaperTrade } from '../backend/server/portfolio-guard';
import { __resetLocalStoreForTests, __setSupabaseAdminForTests, defaultBotSettings, repo } from '../backend/server/repository';
import { activateCodeForUser, generateActivationCodesBatch } from '../backend/server/subscription-service';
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
  beforeAll(async () => {
    __setSupabaseAdminForTests(undefined);
    await __resetPlatformLocalStoreForTests();
    await __resetLocalStoreForTests();
    (globalThis as any).__cipherLocalDb = undefined;
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    for (const f of TRACKED_FILES) {
      const p = path.join(DATA_DIR, f);
      backups[f] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  afterAll(async () => {
    __setSupabaseAdminForTests(undefined);
    await __resetPlatformLocalStoreForTests();
    await __resetLocalStoreForTests();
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

  test('6. Binance apiRestrictions overrides false account-level canWithdraw=true and heals stale connection warnings on sync', async () => {
    let keyWithdrawEnabled = false;
    const mockFetch: HttpFetchLike = async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/time')) {
        return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      }
      if (u.pathname.endsWith('/sapi/v1/account/apiRestrictions')) {
        return new Response(
          JSON.stringify({
            enableReading: true,
            enableFutures: true,
            enableSpotAndMarginTrading: true,
            enableWithdrawals: keyWithdrawEnabled,
            ipRestrict: true,
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/fapi/v2/account')) {
        // Real Binance Futures always returns wallet-level canWithdraw: true even when API key disabled withdrawals
        return new Response(
          JSON.stringify({
            canTrade: true,
            canWithdraw: true,
            totalWalletBalance: '1000',
            totalMarginBalance: '1000',
            availableBalance: '1000',
            totalUnrealizedProfit: '0',
            assets: [{ asset: 'USDT', walletBalance: '1000', availableBalance: '1000', unrealizedProfit: '0' }],
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/api/v3/account')) {
        return new Response(
          JSON.stringify({
            canTrade: true,
            canWithdraw: true,
            balances: [{ asset: 'USDT', free: '1000', locked: '0' }],
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/positionRisk') || u.pathname.endsWith('/openOrders')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const futAdapter = new BinanceExchangeAdapter('futures', mockFetch);
    const spotAdapter = new BinanceExchangeAdapter('spot', mockFetch);

    // 6a. Key has Withdrawals DISABLED -> must resolve canWithdraw=false & warning=null even though /fapi/v2/account & /api/v3/account report canWithdraw: true
    keyWithdrawEnabled = false;
    const futSafe = await futAdapter.testConnection({
      apiKey: 'BIN_FUT_SAFE_KEY_123456',
      apiSecret: 'BIN_FUT_SAFE_SEC_123456',
      isTestnet: false,
    });
    expect(futSafe.ok).toBe(true);
    expect(futSafe.permissions.canWithdraw).toBe(false);
    expect(futSafe.permissions.warning).toBeNull();

    const spotSafe = await spotAdapter.testConnection({
      apiKey: 'BIN_SPOT_SAFE_KEY_123456',
      apiSecret: 'BIN_SPOT_SAFE_SEC_123456',
      isTestnet: false,
    });
    expect(spotSafe.ok).toBe(true);
    expect(spotSafe.permissions.canWithdraw).toBe(false);
    expect(spotSafe.permissions.warning).toBeNull();

    // 6b. Key actually has Withdrawals ENABLED -> must warn
    keyWithdrawEnabled = true;
    const futWarn = await futAdapter.testConnection({
      apiKey: 'BIN_FUT_WARN_KEY_123456',
      apiSecret: 'BIN_FUT_WARN_SEC_123456',
      isTestnet: false,
    });
    expect(futWarn.ok).toBe(true);
    expect(futWarn.permissions.canWithdraw).toBe(true);
    expect(futWarn.permissions.warning).toBeTruthy();

    // 6c. Existing saved connection with stale canWithdraw=true auto-heals when syncLiveAccount checks apiRestrictions
    const uid = 'usr-heal-withdraw-test';
    const plans = await platformRepo.listPlans(true);
    const proPlan = plans.find((p) => p.code === 'PRO_30D')!;
    const batch = await generateActivationCodesBatch({
      actorUserId: 'admin-heal',
      planId: proPlan.id,
      tierType: 'paid',
      durationDays: 30,
      count: 1,
    });
    await activateCodeForUser({ userId: uid, rawCode: batch.created[0].rawCode, deviceId: 'dev-heal' });

    const savedWithWarn = await liveEngine.connectAndSaveExchange(
      {
        userId: uid,
        exchange: 'binance',
        marketType: 'futures',
        isTestnet: false,
        apiKey: 'BIN_HEAL_KEY_1234567',
        apiSecret: 'BIN_HEAL_SEC_1234567',
        saveOnSuccess: true,
      },
      mockFetch
    );
    expect(savedWithWarn.connection?.permissions.canWithdraw).toBe(true);

    // User disables withdrawal on Binance and runs Sync Account -> stale warning clears cleanly
    keyWithdrawEnabled = false;
    await liveEngine.syncLiveAccount(uid, savedWithWarn.connection!.id, mockFetch);
    const healed = await platformRepo.getPublicConnection(uid, savedWithWarn.connection!.id);
    expect(healed?.permissions.canWithdraw).toBe(false);
    expect(healed?.permissions.warning).toBeNull();
  });

  test('7. LIVE balance updates immediately on order open, live mark monitoring, Spot valuation, and close', async () => {
    let walletBalance = 2000;
    let availableBalance = 2000;
    let initialMargin = 0;
    let unrealizedProfit = 0;
    let openPositionQty = 0;
    let currentMark = 60000;
    let ordSeq = 700000;

    const mockFetch: HttpFetchLike = async (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/time')) {
        return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      }
      if (u.pathname.endsWith('/exchangeInfo')) {
        return new Response(
          JSON.stringify({
            symbols: [
              {
                symbol: 'BTCUSDT',
                filters: [
                  { filterType: 'PRICE_FILTER', tickSize: '0.10' },
                  { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '100' },
                  { filterType: 'MIN_NOTIONAL', notional: '5' },
                ],
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/sapi/v1/account/apiRestrictions')) {
        return new Response(
          JSON.stringify({ enableReading: true, enableFutures: true, enableWithdrawals: false }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/fapi/v2/account')) {
        const totalMargin = Number((walletBalance + unrealizedProfit).toFixed(4));
        return new Response(
          JSON.stringify({
            canTrade: true,
            canWithdraw: true,
            totalWalletBalance: String(walletBalance),
            totalMarginBalance: String(totalMargin),
            availableBalance: String(availableBalance),
            totalInitialMargin: String(initialMargin),
            totalUnrealizedProfit: String(unrealizedProfit),
            assets: [
              {
                asset: 'USDT',
                walletBalance: String(walletBalance),
                availableBalance: String(availableBalance),
                initialMargin: String(initialMargin),
                unrealizedProfit: String(unrealizedProfit),
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/premiumIndex')) {
        return new Response(
          JSON.stringify({ symbol: 'BTCUSDT', markPrice: String(currentMark), time: Date.now() }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/positionRisk')) {
        return new Response(
          JSON.stringify(
            openPositionQty > 0
              ? [
                  {
                    symbol: 'BTCUSDT',
                    positionAmt: String(openPositionQty),
                    entryPrice: '60000',
                    markPrice: String(currentMark),
                    leverage: '5',
                    isolatedMargin: String(initialMargin),
                    unRealizedProfit: String(unrealizedProfit),
                  },
                ]
              : []
          ),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/openOrders') || u.pathname.endsWith('/openAlgoOrders') || u.pathname.endsWith('/income')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (u.pathname.endsWith('/userTrades')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (u.pathname.endsWith('/leverage')) {
        return new Response(JSON.stringify({ leverage: 5 }), { status: 200 });
      }
      if (u.pathname.endsWith('/algoOrder') && init?.method === 'POST') {
        const aid = String(++ordSeq);
        return new Response(
          JSON.stringify({
            algoId: aid,
            clientAlgoId: u.searchParams.get('clientAlgoId') || '',
            symbol: 'BTCUSDT',
            orderType: u.searchParams.get('type') || 'STOP_MARKET',
            algoStatus: 'NEW',
            quantity: u.searchParams.get('quantity') || '0.01',
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/algoOrder') && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ algoStatus: 'CANCELED' }), { status: 200 });
      }
      if (u.pathname.endsWith('/order') && init?.method === 'POST') {
        const type = u.searchParams.get('type') || 'MARKET';
        const cid = u.searchParams.get('newClientOrderId') || '';
        const qtyStr = u.searchParams.get('quantity') || '0.01';
        const qtyNum = Number(qtyStr);
        const reduceOnly = u.searchParams.get('reduceOnly') === 'true';
        const oid = String(++ordSeq);

        if (type === 'STOP_MARKET' || type === 'TAKE_PROFIT_MARKET') {
          return new Response(
            JSON.stringify({ orderId: oid, clientOrderId: cid, symbol: 'BTCUSDT', status: 'NEW', origQty: qtyStr, executedQty: '0' }),
            { status: 200 }
          );
        }
        if (type === 'MARKET' && reduceOnly) {
          // Realize +50 USDT profit on close
          walletBalance = 2048.5;
          availableBalance = 2048.5;
          initialMargin = 0;
          unrealizedProfit = 0;
          openPositionQty = 0;
          return new Response(
            JSON.stringify({
              orderId: oid,
              clientOrderId: cid,
              symbol: 'BTCUSDT',
              side: 'SELL',
              type: 'MARKET',
              status: 'FILLED',
              origQty: qtyStr,
              executedQty: qtyStr,
              avgPrice: '62000',
            }),
            { status: 200 }
          );
        }
        // Entry fill deducts margin (say 240 USDT) + entry fee (1.2 USDT)
        openPositionQty = qtyNum;
        walletBalance = 1998.8;
        initialMargin = 240;
        availableBalance = 1758.8;
        unrealizedProfit = 0;
        return new Response(
          JSON.stringify({
            orderId: oid,
            clientOrderId: cid,
            symbol: 'BTCUSDT',
            side: 'BUY',
            type: 'MARKET',
            status: 'FILLED',
            origQty: qtyStr,
            executedQty: qtyStr,
            avgPrice: '60000',
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/order') && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ status: 'CANCELED' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const uid = 'usr-live-balance-sync';
    const plans = await platformRepo.listPlans(true);
    const proPlan = plans.find((p) => p.code === 'PRO_30D')!;
    const batch = await generateActivationCodesBatch({
      actorUserId: 'admin-bal',
      planId: proPlan.id,
      tierType: 'paid',
      durationDays: 30,
      count: 1,
    });
    await activateCodeForUser({ userId: uid, rawCode: batch.created[0].rawCode, deviceId: 'dev-bal' });

    const connRes = await liveEngine.connectAndSaveExchange(
      {
        userId: uid,
        exchange: 'binance',
        marketType: 'futures',
        isTestnet: false,
        apiKey: 'BIN_BAL_KEY_1234567',
        apiSecret: 'BIN_BAL_SEC_1234567',
        saveOnSuccess: true,
      },
      mockFetch
    );
    const conn = connRes.connection!;
    await liveEngine.switchTradingMode({ userId: uid, targetMode: 'LIVE', connectionId: conn.id, confirmLive: true }, mockFetch);

    const beforeSnap = await platformRepo.getLiveSnapshot(uid, conn.id);
    expect(beforeSnap?.availableBalanceUsdt).toBeCloseTo(2000, 2);

    const evalObj = makeSimpleEvaluation(1, 60000);
    const openRes = await liveEngine.executeLiveSignal(
      {
        userId: uid,
        symbol: 'BTCUSDT',
        evaluation: evalObj,
        markPrice: 60000,
        feedTs: Date.now(),
        priceSource: 'binance:futures',
        clientOrderId: 'bal-open-1',
      },
      mockFetch
    );
    expect(openRes.ok).toBe(true);

    // Immediately after executeLiveSignal, snapshot MUST reflect dropped available balance & used margin!
    const afterOpenSnap = await platformRepo.getLiveSnapshot(uid, conn.id);
    expect(afterOpenSnap?.availableBalanceUsdt).toBeCloseTo(1758.8, 2);
    expect(afterOpenSnap?.marginUsedUsdt).toBeCloseTo(240, 2);
    expect(afterOpenSnap?.totalBalanceUsdt).toBeCloseTo(1998.8, 2);

    // During live price movement, monitorLivePositions updates unrealized PnL & Futures total equity
    await liveEngine.monitorLivePositions(
      uid,
      {
        'binance:futures:BTCUSDT': {
          mark: 61500,
          price: 61500,
          ts: Date.now(),
          source: 'binance:futures',
        },
      },
      mockFetch
    );
    const duringMoveSnap = await platformRepo.getLiveSnapshot(uid, conn.id);
    expect(duringMoveSnap?.unrealizedPnlUsdt).toBeGreaterThan(0);
    expect(duringMoveSnap?.totalBalanceUsdt).toBeGreaterThan(1998.8);

    // Closing updates realized balance immediately back to available
    const closeRes = await liveEngine.closeLivePosition(
      { userId: uid, positionId: openRes.position!.id },
      mockFetch
    );
    expect(closeRes.ok).toBe(true);
    const afterCloseSnap = await platformRepo.getLiveSnapshot(uid, conn.id);
    expect(afterCloseSnap?.availableBalanceUsdt).toBeCloseTo(2048.5, 2);
    expect(afterCloseSnap?.totalBalanceUsdt).toBeCloseTo(2048.5, 2);
    expect(afterCloseSnap?.marginUsedUsdt).toBeCloseTo(0, 2);

    // Also verify Binance Spot fetchAccountBalances includes held BTC asset value in totalBalanceUsdt & marginUsedUsdt
    const spotAdapter = new BinanceExchangeAdapter('spot', async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/time')) return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      if (u.pathname.endsWith('/api/v3/account')) {
        return new Response(
          JSON.stringify({
            canTrade: true,
            balances: [
              { asset: 'USDT', free: '400', locked: '0' },
              { asset: 'BTC', free: '0.002', locked: '0' },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/api/v3/ticker/price')) {
        return new Response(JSON.stringify([{ symbol: 'BTCUSDT', price: '65000' }]), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const spotBal = await spotAdapter.fetchAccountBalances({
      apiKey: 'SPOT_KEY_123456',
      apiSecret: 'SPOT_SEC_123456',
      isTestnet: false,
    });
    expect(spotBal.ok).toBe(true);
    expect(spotBal.availableBalanceUsdt).toBeCloseTo(400, 2);
    expect(spotBal.marginUsedUsdt).toBeCloseTo(130, 2); // 0.002 * 65000
    expect(spotBal.totalBalanceUsdt).toBeCloseTo(530, 2); // 400 + 130
  });

  test('8. upsertConnection updates existing Supabase row in-place without violating cx_exchange_conn_uniq', async () => {
    const rows: Array<Record<string, any>> = [
      {
        id: 'conn-existing-1',
        user_id: 'usr-sb-upsert',
        exchange: 'binance',
        market_type: 'futures',
        is_testnet: false,
        label: 'BINANCE FUTURES',
        api_key_enc: 'enc-old-key',
        api_secret_enc: 'enc-old-sec',
        api_key_masked: 'OLD1****9999',
        status: 'CONNECTED',
        permissions_json: { canRead: true, canTrade: true, canWithdraw: true, canFutures: true, canSpot: false },
        last_connected_at: '2026-12-01T00:00:00.000Z',
        last_error: null,
        account_meta_json: {},
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    ];

    const fakeSupabase: any = {
      from(table: string) {
        if (table !== 'cx_exchange_connections') {
          throw new Error(`Unexpected table: ${table}`);
        }
        const filters: Record<string, any> = {};
        let mode: 'select' | 'update' | 'upsert' = 'select';
        let pendingPayload: any = null;
        const builder: any = {
          select() {
            mode = 'select';
            return builder;
          },
          eq(col: string, val: any) {
            filters[col] = val;
            return builder;
          },
          maybeSingle: async () => {
            const found = rows.find((r) =>
              Object.entries(filters).every(([k, v]) => r[k] === v)
            );
            return { data: found || null, error: null };
          },
          update(payload: any) {
            mode = 'update';
            pendingPayload = payload;
            return {
              eq(col: string, val: any) {
                filters[col] = val;
                return {
                  eq: async (col2: string, val2: any) => {
                    filters[col2] = val2;
                    const idx = rows.findIndex((r) =>
                      Object.entries(filters).every(([k, v]) => r[k] === v)
                    );
                    if (idx < 0) return { error: { message: 'not found' } };
                    rows[idx] = { ...rows[idx], ...pendingPayload };
                    return { error: null };
                  },
                };
              },
            };
          },
          upsert: async (payload: any) => {
            // Simulate PostgreSQL cx_exchange_conn_uniq constraint!
            const conflict = rows.find(
              (r) =>
                r.id !== payload.id &&
                r.user_id === payload.user_id &&
                r.exchange === payload.exchange &&
                r.market_type === payload.market_type &&
                r.is_testnet === payload.is_testnet
            );
            if (conflict) {
              return {
                error: {
                  code: '23505',
                  message: 'duplicate key value violates unique constraint "cx_exchange_conn_uniq"',
                },
              };
            }
            const idx = rows.findIndex((r) => r.id === payload.id);
            if (idx >= 0) rows[idx] = { ...rows[idx], ...payload };
            else rows.push(payload);
            return { error: null };
          },
        };
        void mode;
        return builder;
      },
    };

    try {
      // Clear local cache so upsertConnection only sees the existing connection in Supabase
      await __resetPlatformLocalStoreForTests();
      if (fs.existsSync(path.join(DATA_DIR, 'cipher-platform.json'))) {
        fs.unlinkSync(path.join(DATA_DIR, 'cipher-platform.json'));
      }
      __setPlatformSupabaseForTests(fakeSupabase);

      const saved = await platformRepo.upsertConnection({
        userId: 'usr-sb-upsert',
        exchange: 'binance',
        marketType: 'futures',
        isTestnet: false,
        apiKey: 'NEW_BINANCE_KEY_ABCDEF123456',
        apiSecret: 'NEW_BINANCE_SEC_ABCDEF123456',
        status: 'CONNECTED',
        permissions: {
          canRead: true,
          canTrade: true,
          canWithdraw: false,
          canFutures: true,
          canSpot: false,
          warning: null,
        },
        lastError: null,
      });

      expect(saved.id).toBe('conn-existing-1');
      expect(saved.permissions.canWithdraw).toBe(false);
      expect(saved.permissions.warning).toBeNull();
      expect(saved.apiKeyMasked).toBe('NEW_****3456');
      expect(rows.length).toBe(1);
    } finally {
      await __resetPlatformLocalStoreForTests();
    }
  });
});
