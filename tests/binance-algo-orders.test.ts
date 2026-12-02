import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';

delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

import { resolveExchangeAdapter } from '../backend/server/adapters';
import { BinanceAlgoExchangeAdapter } from '../backend/server/adapters/binance-algo-adapter';
import { MexcExchangeAdapter } from '../backend/server/adapters/mexc-adapter';
import type { ExchangeCredentials as Creds, ExchangeSymbolRules as Rules, HttpFetchLike as FetchLike } from '../backend/server/exchange-adapter';
import type { SignalEvaluation as SigEval } from '../shared/cx-engine/types';
import { liveEngine } from '../backend/server/live-engine';
import { evaluateLiveOrderGuard } from '../backend/server/live-execution-guard';
import { __resetPlatformLocalStoreForTests, defaultLiveSettings, platformRepo } from '../backend/server/platform-repo';
import { __resetLocalStoreForTests } from '../backend/server/repository';
import { activateCodeForUser, generateActivationCodesBatch } from '../backend/server/subscription-service';

const DATA_DIR = path.join(process.cwd(), '.data');
const TRACKED = ['cipher-platform.json', 'cipher-state.json'];
const backups: Record<string, string | null> = {};

const creds: Creds = {
  apiKey: 'test-api-key-0000',
  apiSecret: 'test-api-secret-0000',
  isTestnet: true,
};

const rules: Rules = {
  symbol: 'BTCUSDT',
  exchangeSymbol: 'BTCUSDT',
  symbolExists: true,
  tickSize: 0.1,
  stepSize: 0.001,
  minQty: 0.001,
  minNotional: 5,
  contractSize: 1,
  maxLeverage: 20,
};

type Call = { url: string; method: string };

function makeFetch(handler: (url: string, method: string) => { status?: number; body: unknown } | unknown) {
  const calls: Call[] = [];
  const fn: FetchLike = async (url: string, init?: RequestInit) => {
    const method = String(init?.method || 'GET');
    calls.push({ url, method });
    if (url.includes('/fapi/v1/time') || url.includes('/api/v3/time')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ serverTime: Date.now() }) };
    }
    const result = handler(url, method);
    if (result && typeof result === 'object' && 'body' in result && ('status' in result)) {
      const status = Number((result as any).status || 200);
      return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify((result as any).body) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(result) };
  };
  return { fn, calls };
}

function makeEval(entry = 60000): SigEval {
  const now = Date.now();
  return {
    i: 100,
    t: now - 60_000,
    tClose: now - 5_000,
    price: entry,
    atr: entry * 0.01,
    atrp: 0.01,
    dir: 1,
    net: 0.85,
    score: 91,
    rawScore: 91,
    aligned: 3,
    parts: [],
    gates: [],
    warns: [],
    cap: 100,
    regime: { type: 'TREND', adx: 35, bwPct: 0.5, atrPct: 0.015, squeeze: false, expansion: false },
    regimeHTF: null,
    tf: { trigger: '15m', setup: '1h', trend: '4h', htf: '1d' },
    state: { trigger: {}, setup: {}, trend: {} },
    idx: { i: 100, iS: 50, iT: 25, iH: 10 },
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
    evT: null,
    evS: null,
    pChg1h: 1.0,
    pChg4h: 2.0,
    deriv: null,
    book: null,
    tier: 'STRONG',
    grade: 'A',
    strategyMode: 'early',
    plan: {
      ok: true,
      dir: 1,
      long: true,
      type: 'MARKET',
      entry,
      price: entry,
      stop: entry * 0.98,
      risk: entry * 0.02,
      riskPct: 2,
      tps: [{ p: entry * 1.04, label: 'TP1', real: true, r: 2, pct: 100 }],
      rr1: 2,
      rr2: 3,
      rr3: 4,
      expireBars: 6,
    },
  };
}

describe('BinanceAlgoExchangeAdapter (conditional orders via /fapi/v1/algoOrder)', () => {
  beforeAll(() => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    for (const f of TRACKED) {
      const p = path.join(DATA_DIR, f);
      backups[f] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    }
    __resetLocalStoreForTests();
    __resetPlatformLocalStoreForTests();
  });

  afterAll(() => {
    for (const f of TRACKED) {
      const p = path.join(DATA_DIR, f);
      if (backups[f] !== null) fs.writeFileSync(p, backups[f]!, 'utf8');
      else if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  test('resolveExchangeAdapter returns BinanceAlgoExchangeAdapter for Binance and leaves MEXC unchanged', () => {
    expect(resolveExchangeAdapter('binance', 'futures')).toBeInstanceOf(BinanceAlgoExchangeAdapter);
    expect(resolveExchangeAdapter('binance', 'spot')).toBeInstanceOf(BinanceAlgoExchangeAdapter);
    expect(resolveExchangeAdapter('mexc', 'futures')).toBeInstanceOf(MexcExchangeAdapter);
    expect(resolveExchangeAdapter('mexc', 'spot')).toBeInstanceOf(MexcExchangeAdapter);
  });

  test('STOP_MARKET and TAKE_PROFIT_MARKET are sent to /fapi/v1/algoOrder as CONDITIONAL orders', async () => {
    let seq = 3000000000000100;
    const { fn, calls } = makeFetch((url) => {
      const u = new URL(url);
      return {
        algoId: ++seq,
        clientAlgoId: u.searchParams.get('clientAlgoId') || '',
        algoStatus: 'NEW',
      };
    });
    const adapter = new BinanceAlgoExchangeAdapter('futures', fn);

    const sl = await adapter.placeOrder(creds, {
      symbol: 'BTCUSDT',
      side: 'SELL',
      orderType: 'STOP_MARKET',
      qty: 0.0123,
      stopPrice: 59999.92,
      reduceOnly: true,
      clientOrderId: 'sl_test',
      rules,
    });
    expect(sl.ok).toBe(true);
    expect(sl.exchangeOrderId).toBe('algo:3000000000000101');
    expect(sl.status).toBe('NEW');

    const tp = await adapter.placeOrder(creds, {
      symbol: 'BTCUSDT',
      side: 'SELL',
      orderType: 'TAKE_PROFIT_MARKET',
      qty: 0.0123,
      stopPrice: 62500.04,
      reduceOnly: true,
      clientOrderId: 'tp_test',
      rules,
    });
    expect(tp.ok).toBe(true);
    expect(tp.exchangeOrderId).toBe('algo:3000000000000102');
    expect(tp.status).toBe('NEW');

    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0].url).toContain('/fapi/v1/algoOrder');
    expect(posts[0].url).toContain('algoType=CONDITIONAL');
    expect(posts[0].url).toContain('type=STOP_MARKET');
    expect(posts[0].url).toContain('triggerPrice=59999.9');
    expect(posts[0].url).toContain('workingType=MARK_PRICE');
    expect(posts[0].url).toContain('reduceOnly=true');

    expect(posts[1].url).toContain('/fapi/v1/algoOrder');
    expect(posts[1].url).toContain('algoType=CONDITIONAL');
    expect(posts[1].url).toContain('type=TAKE_PROFIT_MARKET');
    expect(posts[1].url).toContain('triggerPrice=62500');
    expect(posts[1].url).toContain('reduceOnly=true');
  });

  test('MARKET, LIMIT, and Spot orders remain on regular /fapi/v1/order and /api/v3/order endpoints', async () => {
    const fut = makeFetch(() => ({ orderId: 42, status: 'FILLED', executedQty: '0.01', avgPrice: '60000', cumQuote: '600' }));
    const futAdapter = new BinanceAlgoExchangeAdapter('futures', fut.fn);
    await futAdapter.placeOrder(creds, {
      symbol: 'BTCUSDT',
      side: 'BUY',
      orderType: 'MARKET',
      qty: 0.01,
      clientOrderId: 'entry_mkt',
      rules,
    });
    await futAdapter.placeOrder(creds, {
      symbol: 'BTCUSDT',
      side: 'BUY',
      orderType: 'LIMIT',
      qty: 0.01,
      price: 59500,
      clientOrderId: 'entry_lim',
      rules,
    });
    const futPosts = fut.calls.filter((c) => c.method === 'POST');
    expect(futPosts).toHaveLength(2);
    expect(futPosts[0].url).toContain('/fapi/v1/order?');
    expect(futPosts[0].url).not.toContain('algoOrder');
    expect(futPosts[1].url).toContain('/fapi/v1/order?');
    expect(futPosts[1].url).not.toContain('algoOrder');

    const spot = makeFetch(() => ({ orderId: 99, status: 'NEW', executedQty: '0' }));
    const spotAdapter = new BinanceAlgoExchangeAdapter('spot', spot.fn);
    await spotAdapter.placeOrder(creds, {
      symbol: 'BTCUSDT',
      side: 'SELL',
      orderType: 'STOP_MARKET',
      qty: 0.01,
      stopPrice: 59000,
      clientOrderId: 'spot_sl',
      rules,
    });
    const spotPost = spot.calls.find((c) => c.method === 'POST');
    expect(spotPost?.url).toContain('/api/v3/order?');
    expect(spotPost?.url).not.toContain('algoOrder');
  });

  test('cancelOrder supports algo:<id>, clientAlgoId (sl_/tp_), and plain legacy orderId', async () => {
    const { fn, calls } = makeFetch(() => ({ algoStatus: 'CANCELED', status: 'CANCELED' }));
    const adapter = new BinanceAlgoExchangeAdapter('futures', fn);

    const a = await adapter.cancelOrder(creds, { symbol: 'BTCUSDT', exchangeOrderId: 'algo:777' });
    expect(a.ok).toBe(true);

    const b = await adapter.cancelOrder(creds, { symbol: 'BTCUSDT', clientOrderId: 'tp_recover_1' });
    expect(b.ok).toBe(true);

    const c = await adapter.cancelOrder(creds, { symbol: 'BTCUSDT', exchangeOrderId: '555' });
    expect(c.ok).toBe(true);

    const dels = calls.filter((x) => x.method === 'DELETE');
    expect(dels[0]?.url).toContain('/fapi/v1/algoOrder');
    expect(dels[0]?.url).toContain('algoId=777');
    expect(dels[1]?.url).toContain('/fapi/v1/algoOrder');
    expect(dels[1]?.url).toContain('clientAlgoId=tp_recover_1');
    expect(dels[2]?.url).toContain('/fapi/v1/order?');
    expect(dels[2]?.url).toContain('orderId=555');
  });

  test('getOrderStatus and fetchOrderFills track algo execution via actualOrderId and handle FINISHED fallback', async () => {
    let algoPhase: 'NEW' | 'TRIGGERED' | 'FINISHED_NO_CHILD' = 'NEW';
    const { fn } = makeFetch((url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/fapi/v1/algoOrder')) {
        if (algoPhase === 'NEW') {
          return {
            algoId: 8001,
            clientAlgoId: 'sl_track_1',
            symbol: 'BTCUSDT',
            side: 'SELL',
            orderType: 'STOP_MARKET',
            algoStatus: 'NEW',
            quantity: '0.02',
            triggerPrice: '59000',
            reduceOnly: 'true',
          };
        }
        if (algoPhase === 'TRIGGERED') {
          return {
            algoId: 8001,
            clientAlgoId: 'sl_track_1',
            symbol: 'BTCUSDT',
            side: 'SELL',
            orderType: 'STOP_MARKET',
            algoStatus: 'TRIGGERED',
            actualOrderId: '991234',
            actualPrice: '58990',
            quantity: '0.02',
            triggerPrice: '59000',
            reduceOnly: true,
          };
        }
        return {
          algoId: 8001,
          clientAlgoId: 'sl_track_1',
          symbol: 'BTCUSDT',
          side: 'SELL',
          orderType: 'STOP_MARKET',
          algoStatus: 'FINISHED',
          actualOrderId: '991999',
          actualPrice: '58980',
          quantity: '0.02',
          triggerPrice: '59000',
          reduceOnly: true,
        };
      }
      if (u.pathname.endsWith('/fapi/v1/order')) {
        if (u.searchParams.get('orderId') === '991999') {
          return { status: 404, body: { code: -2013, msg: 'Order does not exist' } };
        }
        return {
          orderId: 991234,
          clientOrderId: 'sl_track_1',
          symbol: 'BTCUSDT',
          side: 'SELL',
          type: 'STOP_MARKET',
          status: 'FILLED',
          origQty: '0.02',
          executedQty: '0.02',
          avgPrice: '58990',
          stopPrice: '59000',
          reduceOnly: true,
        };
      }
      if (u.pathname.endsWith('/fapi/v1/userTrades')) {
        return [
          {
            id: 1,
            orderId: 991234,
            symbol: 'BTCUSDT',
            price: '58990',
            qty: '0.02',
            commission: '0.59',
            commissionAsset: 'USDT',
            realizedPnl: '-20.2',
          },
        ];
      }
      return {};
    });
    const adapter = new BinanceAlgoExchangeAdapter('futures', fn);

    // 1) Before trigger -> NEW, parsed string reduceOnly=true
    const before = await adapter.getOrderStatus(creds, { symbol: 'BTCUSDT', clientOrderId: 'sl_track_1' });
    expect(before?.exchangeOrderId).toBe('algo:8001');
    expect(before?.status).toBe('NEW');
    expect(before?.reduceOnly).toBe(true);

    // 2) After trigger -> follows actualOrderId to real order + userTrades fills
    algoPhase = 'TRIGGERED';
    const after = await adapter.getOrderStatus(creds, { symbol: 'BTCUSDT', exchangeOrderId: 'algo:8001' });
    expect(after?.exchangeOrderId).toBe('algo:8001');
    expect(after?.status).toBe('FILLED');
    expect(after?.executedQty).toBeCloseTo(0.02, 5);
    expect(after?.avgPrice).toBeCloseTo(58990, 2);
    expect(after?.feeUsdt).toBeCloseTo(0.59, 4);
    expect(after?.stopPrice).toBeCloseTo(59000, 1);

    const fills = await adapter.fetchOrderFills(creds, { symbol: 'BTCUSDT', exchangeOrderId: 'algo:8001' });
    expect(fills?.feeUsdt).toBeCloseTo(0.59, 4);
    expect(fills?.realizedPnlUsdt).toBeCloseTo(-20.2, 2);

    // 3) FINISHED even if child order pruned -> never misreported as NEW
    algoPhase = 'FINISHED_NO_CHILD';
    const finishedFallback = await adapter.getOrderStatus(creds, { symbol: 'BTCUSDT', exchangeOrderId: 'algo:8001' });
    expect(finishedFallback?.status).toBe('FILLED');
    expect(finishedFallback?.executedQty).toBeCloseTo(0.02, 5);
    expect(finishedFallback?.avgPrice).toBeCloseTo(58980, 2);
  });

  test('fetchOpenOrders merges regular and algo orders and fails closed if /openAlgoOrders fails', async () => {
    let failAlgoList = false;
    const { fn } = makeFetch((url) => {
      if (url.includes('/fapi/v1/openAlgoOrders')) {
        if (failAlgoList) return { status: 503, body: { code: -1000, msg: 'openAlgoOrders unavailable' } };
        return [
          {
            algoId: 9001,
            clientAlgoId: 'sl_abc',
            orderType: 'STOP_MARKET',
            symbol: 'BTCUSDT',
            side: 'SELL',
            positionSide: 'BOTH',
            quantity: '0.01',
            algoStatus: 'NEW',
            triggerPrice: '59000.0',
            reduceOnly: 'true',
          },
        ];
      }
      return [];
    });
    const adapter = new BinanceAlgoExchangeAdapter('futures', fn);
    const orders = await adapter.fetchOpenOrders(creds, 'BTCUSDT');
    expect(orders).toHaveLength(1);
    expect(orders[0].exchangeOrderId).toBe('algo:9001');
    expect(orders[0].orderType).toBe('STOP_MARKET');
    expect(orders[0].stopPrice).toBe(59000);
    expect(orders[0].reduceOnly).toBe(true);

    failAlgoList = true;
    await expect(adapter.fetchOpenOrders(creds, 'BTCUSDT')).rejects.toThrow(/openAlgoOrders/i);
  });

  test('end-to-end liveEngine places, verifies in pre-flight, and cancels Binance algo SL/TP orders', async () => {
    const uid = 'usr-algo-e2e';
    const plans = await platformRepo.listPlans(true);
    const proPlan = plans.find((p) => p.code === 'PRO_30D')!;
    const batch = await generateActivationCodesBatch({
      actorUserId: 'admin-algo',
      planId: proPlan.id,
      tierType: 'paid',
      durationDays: 30,
      count: 1,
    });
    await activateCodeForUser({ userId: uid, rawCode: batch.created[0].rawCode, deviceId: 'dev-algo' });

    let algoSeq = 7000;
    let ordSeq = 100;
    let openQty = 0;
    const activeAlgos: any[] = [];
    const canceledAlgos: string[] = [];

    const mockFetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      const method = String(init?.method || 'GET');
      if (u.pathname.endsWith('/time')) return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      if (u.pathname.endsWith('/exchangeInfo')) {
        return new Response(
          JSON.stringify({
            symbols: [
              {
                symbol: 'BTCUSDT',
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
      if (u.pathname.endsWith('/premiumIndex')) {
        return new Response(JSON.stringify({ symbol: 'BTCUSDT', markPrice: '60000', time: Date.now() }), { status: 200 });
      }
      if (u.pathname.endsWith('/fapi/v2/account')) {
        return new Response(
          JSON.stringify({
            canTrade: true,
            canWithdraw: false,
            totalWalletBalance: '2500',
            availableBalance: '2200',
            assets: [{ asset: 'USDT', walletBalance: '2500', availableBalance: '2200' }],
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/positionRisk')) {
        return new Response(
          JSON.stringify(
            openQty > 0
              ? [{ symbol: 'BTCUSDT', positionAmt: String(openQty), entryPrice: '60000', markPrice: '60000', leverage: '5', isolatedMargin: '120', unRealizedProfit: '0' }]
              : []
          ),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/openOrders')) return new Response(JSON.stringify([]), { status: 200 });
      if (u.pathname.endsWith('/openAlgoOrders')) return new Response(JSON.stringify(activeAlgos), { status: 200 });
      if (u.pathname.endsWith('/leverage')) return new Response(JSON.stringify({ leverage: 5 }), { status: 200 });
      if (u.pathname.endsWith('/income') || u.pathname.endsWith('/userTrades')) return new Response(JSON.stringify([]), { status: 200 });

      if (u.pathname.endsWith('/algoOrder') && method === 'POST') {
        const aid = String(++algoSeq);
        const rec = {
          algoId: aid,
          clientAlgoId: u.searchParams.get('clientAlgoId') || '',
          symbol: 'BTCUSDT',
          side: u.searchParams.get('side') || 'SELL',
          positionSide: 'BOTH',
          orderType: u.searchParams.get('type') || 'STOP_MARKET',
          algoStatus: 'NEW',
          quantity: u.searchParams.get('quantity') || '0.01',
          triggerPrice: u.searchParams.get('triggerPrice') || '58800',
          reduceOnly: true,
        };
        activeAlgos.push(rec);
        return new Response(JSON.stringify(rec), { status: 200 });
      }
      if (u.pathname.endsWith('/algoOrder') && method === 'DELETE') {
        const aid = u.searchParams.get('algoId') || '';
        canceledAlgos.push(`algo:${aid}`);
        const idx = activeAlgos.findIndex((a) => a.algoId === aid);
        if (idx >= 0) activeAlgos.splice(idx, 1);
        return new Response(JSON.stringify({ algoId: aid, algoStatus: 'CANCELED' }), { status: 200 });
      }
      if (u.pathname.endsWith('/order') && method === 'POST') {
        const type = u.searchParams.get('type') || 'MARKET';
        // Verify real Binance behavior: /fapi/v1/order must NOT receive STOP_MARKET or TAKE_PROFIT_MARKET
        if (type === 'STOP_MARKET' || type === 'TAKE_PROFIT_MARKET') {
          return new Response(JSON.stringify({ code: -4120, msg: 'Order type not supported for this endpoint' }), { status: 400 });
        }
        const qty = Number(u.searchParams.get('quantity') || '0.01');
        const reduceOnly = u.searchParams.get('reduceOnly') === 'true';
        openQty = reduceOnly ? 0 : qty;
        return new Response(
          JSON.stringify({
            orderId: String(++ordSeq),
            clientOrderId: u.searchParams.get('newClientOrderId') || '',
            symbol: 'BTCUSDT',
            side: u.searchParams.get('side') || 'BUY',
            type,
            status: 'FILLED',
            origQty: String(qty),
            executedQty: String(qty),
            avgPrice: '60000',
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const connRes = await liveEngine.connectAndSaveExchange(
      {
        userId: uid,
        exchange: 'binance',
        marketType: 'futures',
        isTestnet: true,
        apiKey: 'ALGO_E2E_KEY_123456',
        apiSecret: 'ALGO_E2E_SEC_123456',
        saveOnSuccess: true,
      },
      mockFetch
    );
    expect(connRes.ok).toBe(true);
    const conn = connRes.connection!;
    await liveEngine.switchTradingMode({ userId: uid, targetMode: 'LIVE', connectionId: conn.id, confirmLive: true }, mockFetch);

    const openRes = await liveEngine.executeLiveSignal(
      {
        userId: uid,
        symbol: 'BTCUSDT',
        evaluation: makeEval(60000),
        markPrice: 60000,
        feedTs: Date.now(),
        priceSource: 'binance:futures',
        clientOrderId: 'algo_e2e_entry_1',
      },
      mockFetch
    );
    expect(openRes.ok).toBe(true);
    const pos = openRes.position!;
    expect(pos.protectionStatus).toBe('ACTIVE_PROTECTED');
    expect(pos.slOrderId).toBe('algo:7001');
    expect(pos.tpOrderId).toBe('algo:7002');
    expect(activeAlgos).toHaveLength(2);

    // Pre-flight checks read openAlgoOrders and confirm SL protection matches the live position
    const preflight = await liveEngine.getLivePreFlight(uid, conn.id, mockFetch);
    expect(preflight.ready).toBe(true);

    // Closing the position cancels both algo SL and algo TP orders cleanly
    const closeRes = await liveEngine.closeLivePosition({ userId: uid, positionId: pos.id }, mockFetch);
    expect(closeRes.ok).toBe(true);
    expect(closeRes.position?.status).toBe('CLOSED');
    expect(canceledAlgos).toContain('algo:7001');
    expect(canceledAlgos).toContain('algo:7002');
    expect(activeAlgos).toHaveLength(0);
  });

  test('Small live Futures account ($8.05 USDT) scales maxAssetExposurePct by leverage while keeping strict Risk % precedence', () => {
    const nowIso = new Date().toISOString();
    const ev = makeEval(2.0);
    // 1.2% SL distance -> at 1% risk on $8.05 ($0.0805), target notional = $6.71 >= $5 minNotional
    ev.plan!.entry = 2.0;
    ev.plan!.stop = 1.976;
    ev.plan!.tps = [
      { p: 2.048, label: 'TP1', real: true, r: 2.0, pct: 40 },
      { p: 2.072, label: 'TP2', real: true, r: 3.0, pct: 35 },
      { p: 2.1, label: 'TP3', real: true, r: 4.1, pct: 25 },
    ];

    const access = {
      userId: 'u-small-live',
      hasAccess: true,
      gateReason: 'ACTIVE' as const,
      daysRemaining: 27,
      expiringSoon: false,
      openLivePositionsCount: 0,
      profile: {
        userId: 'u-small-live',
        email: null,
        displayName: 'Small Live Trader',
        role: 'user' as const,
        status: 'active' as const,
        activePlanId: 'plan-elite',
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
        maxDevices: 5,
        maxStrategies: 4,
        allowedExchanges: ['binance', 'mexc'] as Array<'binance' | 'mexc'>,
      },
      trialExpired: false,
      reason: '',
    };

    const liveSettings = {
      ...defaultLiveSettings('u-small-live'),
      tradingMode: 'LIVE' as const,
      liveConfirmedAt: nowIso,
      activeConnectionId: 'conn-small-1',
      autoTradeEnabled: true,
      riskPct: 1,
      maxLeverage: 15,
      maxOpenPositions: 4,
      maxAssetExposurePct: 25,
    };
    expect(liveSettings.allowedSymbols).toEqual([]);

    const futuresConn = {
      id: 'conn-small-1',
      userId: 'u-small-live',
      exchange: 'binance' as const,
      marketType: 'futures' as const,
      isTestnet: false,
      label: 'Binance Futures',
      apiKeyMasked: 'FIsp****707v',
      status: 'CONNECTED' as const,
      permissions: { canRead: true, canTrade: true, canWithdraw: false, canFutures: true, canSpot: true },
      lastTestedAt: nowIso,
      lastSyncAt: nowIso,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const snap = {
      id: 'snap-small-1',
      userId: 'u-small-live',
      connectionId: 'conn-small-1',
      exchange: 'binance' as const,
      marketType: 'futures' as const,
      isTestnet: false,
      totalBalanceUsdt: 8.05,
      availableBalanceUsdt: 8.05,
      marginUsedUsdt: 0,
      unrealizedPnlUsdt: 0,
      realizedPnlUsdt: 0,
      assets: [],
      accountStatus: 'ACTIVE' as const,
      lastSyncAt: nowIso,
    };

    const xrpRules: Rules = {
      symbol: 'XRPUSDT',
      exchangeSymbol: 'XRPUSDT',
      symbolExists: true,
      tickSize: 0.0001,
      stepSize: 0.1,
      minQty: 0.1,
      minNotional: 5,
      contractSize: 1,
      maxLeverage: 50,
    };

    const futuresPass = evaluateLiveOrderGuard({
      access,
      liveSettings,
      connection: futuresConn,
      snapshot: snap,
      existingPositions: [],
      existingOrders: [],
      symbol: 'XRPUSDT',
      evaluation: ev,
      rules: xrpRules,
      markPrice: 2.0,
      feedTs: Date.now(),
      priceSource: 'binance:futures',
      vol24h: 150_000_000,
      spreadBps: 2,
      clientOrderId: 'small-fut-ok-1',
    });
    expect(futuresPass.allowed).toBe(true);
    expect(futuresPass.computed!.notionalUsdt).toBeGreaterThanOrEqual(5);
    expect(futuresPass.computed!.marginUsdt).toBeLessThanOrEqual(8.05 * 0.25 + 0.01);

    // Wide stop (2.5%) keeps risk capped at 1% ($0.0805) -> notional $3.22 < $5 minNotional, must still reject
    const wideEv = makeEval(2.0);
    wideEv.plan!.entry = 2.0;
    wideEv.plan!.stop = 1.95;
    wideEv.plan!.tps = [
      { p: 2.1, label: 'TP1', real: true, r: 2.0, pct: 40 },
      { p: 2.15, label: 'TP2', real: true, r: 3.0, pct: 35 },
      { p: 2.2, label: 'TP3', real: true, r: 4.0, pct: 25 },
    ];
    const wideReject = evaluateLiveOrderGuard({
      access,
      liveSettings,
      connection: futuresConn,
      snapshot: snap,
      existingPositions: [],
      existingOrders: [],
      symbol: 'XRPUSDT',
      evaluation: wideEv,
      rules: xrpRules,
      markPrice: 2.0,
      feedTs: Date.now(),
      priceSource: 'binance:futures',
      vol24h: 150_000_000,
      spreadBps: 2,
      clientOrderId: 'small-fut-wide-reject-1',
    });
    expect(wideReject.allowed).toBe(false);
    expect(wideReject.reason).toContain('الحد الأدنى');

    // On Spot (1x), 25% of $8.05 remains $2.01 notional (< $5 minNotional)
    const spotBlock = evaluateLiveOrderGuard({
      access,
      liveSettings,
      connection: { ...futuresConn, marketType: 'spot' },
      snapshot: { ...snap, marketType: 'spot' },
      existingPositions: [],
      existingOrders: [],
      symbol: 'XRPUSDT',
      evaluation: ev,
      rules: { ...xrpRules, maxLeverage: 1 },
      markPrice: 2.0,
      feedTs: Date.now(),
      priceSource: 'binance:spot',
      vol24h: 150_000_000,
      spreadBps: 2,
      clientOrderId: 'small-spot-block-1',
    });
    expect(spotBlock.allowed).toBe(false);
    expect(spotBlock.reason).toContain('الحد الأدنى');
  });
});

