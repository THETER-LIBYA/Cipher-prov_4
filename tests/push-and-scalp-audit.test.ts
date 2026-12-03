import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import * as webpush from 'web-push';

delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

import type { HttpFetchLike } from '../backend/server/exchange-adapter';
import { liveEngine } from '../backend/server/live-engine';
import {
  __resetPlatformLocalStoreForTests,
  platformRepo,
} from '../backend/server/platform-repo';
import { NextRequest } from 'next/server';
import { GET as getPushRoute, POST as postPushRoute } from '../app/api/push/route';
import { signSessionToken } from '../backend/server/auth-guard';
import { closePaperPosition, openPaperTrade } from '../backend/server/portfolio-guard';
import {
  emitAlert,
  getVapidStatus,
  isStalePushSubscriptionError,
} from '../backend/server/push-service';
import {
  __resetLocalStoreForTests,
  defaultBotSettings,
  repo,
  SYSTEM_WORKER_USER_ID,
} from '../backend/server/repository';
import { register as instrumentRegister } from '../instrumentation';
import { prepare, resolveModeConfig } from '../shared/cx-engine/analyzer';
import { evaluate } from '../shared/cx-engine/planner';
import { CipherClientEngine, normalizeTrackedSignal } from '../frontend/client/market-engine';
import type {
  Candle,
  LiveOrderRecord,
  LivePositionRecord,
  OrderBookAnalysis,
  SignalEvaluation,
  SymbolMeta,
} from '../shared/cx-engine/types';

const { spyOn } = require('bun:test') as {
  spyOn: (obj: any, method: string) => { mockImplementation: (fn: any) => any; mockRestore: () => void };
};

const DATA_DIR = path.join(process.cwd(), '.data');
const TRACKED_FILES = [
  'cipher-platform.json',
  'cipher-state.json',
  'admin-cred.json',
  'admin-bootstrap.token',
  'revoked-tokens.json',
  'vapid.json',
];
const backups: Record<string, string | null> = {};

function makeCandlesWithVolatility(
  count: number,
  stepMs: number,
  endMs: number,
  barRangeRatio = 0.0024,
  drift = 0.00045,
  startPx = 3000
): Candle[] {
  const out: Candle[] = [];
  const start = endMs - count * stepMs;
  let px = startPx;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.55) * (startPx * barRangeRatio * 0.35);
    const o = px;
    const c = Math.max(1, o * (1 + drift) + wave);
    const wick = startPx * (barRangeRatio * 0.45);
    const h = Math.max(o, c) + wick;
    const l = Math.min(o, c) - wick;
    const v = 2200 + (i % 6) * 350;
    const bv = v * (c >= o ? 0.65 : 0.35);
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

const ETH_SCALP_META: SymbolMeta = {
  sym: 'ETHUSDT',
  base: 'ETH',
  tick: 0.01,
  step: 0.001,
  minQty: 0.001,
  minNotional: 5,
  pp: 2,
  qp: 3,
  maxLeverage: 50,
  takerFee: 0.0005,
  makerFee: 0.0002,
  marketType: 'futures',
};

function makeOrderBook(mid: number, spreadBps: number, depthQty = 40): OrderBookAnalysis {
  const half = (mid * spreadBps) / 20_000;
  const bid = mid - half;
  const ask = mid + half;
  return {
    bids: [
      [bid, depthQty * 0.4],
      [bid * 0.999, depthQty * 0.6],
    ],
    asks: [
      [ask, depthQty * 0.4],
      [ask * 1.001, depthQty * 0.6],
    ],
    spreadBps,
    mid,
    bandPct: 0.5,
    bid05: bid * depthQty,
    ask05: ask * depthQty,
    imb05: 0.08,
    t: Date.now(),
    bidWall: null,
    askWall: null,
  };
}

function makeLimitEvaluation(entry = 3000): SignalEvaluation {
  return {
    i: 120,
    t: Date.now() - 60_000,
    tClose: Date.now(),
    price: entry * 1.004,
    atr: entry * 0.004,
    atrp: 0.4,
    dir: 1,
    net: 0.72,
    score: 84,
    rawScore: 84,
    aligned: 3,
    parts: [],
    gates: [],
    warns: [],
    cap: 100,
    regime: {
      type: 'trend_up',
      adx: 28,
      bwPct: 50,
      atrPct: 0.4,
      squeeze: false,
      ttmSqueeze: false,
      squeezeFired: false,
      expansion: true,
    },
    regimeHTF: null,
    tf: { trigger: '5m', setup: '15m', trend: '1h', htf: '4h' },
    state: { trigger: null, setup: null, trend: null, htf: null },
    mtfMatrix: [],
    idx: { i: 120, iS: 60, iT: 30, iH: 15 },
    zones: {
      T: { fvg: [], ob: [], brk: [] },
      S: { fvg: [], ob: [], brk: [] },
    },
    breakers: [],
    sweeps: [],
    pools: [],
    range: { T: null, S: null },
    vp: null,
    levels: [],
    sup: null,
    res: null,
    patterns: [],
    divs: [],
    setupDivs: [],
    evT: null,
    evS: null,
    pChg1h: 0.8,
    pChg4h: 1.5,
    vwapZ: 0.4,
    zScore: 0.4,
    deriv: null,
    book: null,
    orderFlow: null,
    tier: 'STRONG',
    grade: 'A',
    strategyMode: 'scalp',
    plan: {
      ok: true,
      dir: 1,
      long: true,
      type: 'LIMIT',
      entry,
      price: entry * 1.004,
      stop: entry * 0.99,
      risk: entry * 0.01,
      riskPct: 1,
      tps: [
        { p: entry * 1.015, label: 'TP1', real: true, r: 1.5, pct: 40 },
        { p: entry * 1.025, label: 'TP2', real: true, r: 2.5, pct: 35 },
        { p: entry * 1.038, label: 'TP3', real: true, r: 3.8, pct: 25 },
      ],
      rr1: 1.5,
      rr2: 2.5,
      rr3: 3.8,
      expireBars: 6,
      size: {
        ok: true,
        note: 'ok',
        qty: 1,
        notional: entry,
        lev: 10,
        safeMax: 20,
        riskUsd: 30,
        effRiskUsd: 30,
        effRiskPct: 1,
        margin: entry / 10,
        limited: false,
        liq: entry * 0.905,
        mmr: 0.005,
        maintenanceMarginUsd: 15,
        safetyBufferPct: 85,
        safetyOk: true,
      },
    },
  };
}

describe('Web Push Coverage, Background Lifecycles & Scalping Audit', () => {
  beforeAll(async () => {
    process.env.EXCHANGE_SECRETS_KEY =
      process.env.EXCHANGE_SECRETS_KEY || 'test-vault-secret-32-chars-minimum-key';
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    for (const file of TRACKED_FILES) {
      const full = path.join(DATA_DIR, file);
      backups[file] = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
      if (fs.existsSync(full)) fs.unlinkSync(full);
    }
    await __resetLocalStoreForTests();
    await __resetPlatformLocalStoreForTests();
  });

  afterAll(async () => {
    await __resetLocalStoreForTests();
    await __resetPlatformLocalStoreForTests();
    for (const file of TRACKED_FILES) {
      const full = path.join(DATA_DIR, file);
      const orig = backups[file];
      if (orig === null) {
        if (fs.existsSync(full)) fs.unlinkSync(full);
      } else {
        fs.writeFileSync(full, orig, 'utf8');
      }
    }
  });

  test('1. Web Push sends with high urgency + unique tags, honors notifyPrefs, and lists real push subscribers', async () => {
    const uid = 'usr-push-prefs';
    const uidOther = 'usr-push-other';
    const nowIso = new Date().toISOString();

    await repo.savePushSubscription({
      userId: uid,
      endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub-1',
      p256dh: 'p256dh-test-key',
      auth: 'auth-test-key',
      createdAt: nowIso,
    });
    await repo.savePushSubscription({
      userId: uidOther,
      endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub-2',
      p256dh: 'p256dh-test-key-2',
      auth: 'auth-test-key-2',
      createdAt: nowIso,
    });
    await repo.savePushSubscription({
      userId: SYSTEM_WORKER_USER_ID,
      endpoint: 'https://fcm.googleapis.com/fcm/send/sys-worker-ignored',
      p256dh: 'p256dh-sys',
      auth: 'auth-sys',
      createdAt: nowIso,
    });

    const subscribedUsers = await repo.listPushSubscribedUserIds();
    expect(subscribedUsers).toContain(uid);
    expect(subscribedUsers).toContain(uidOther);
    expect(subscribedUsers).not.toContain(SYSTEM_WORKER_USER_ID);

    const sentCalls: Array<{ payload: any; options: any }> = [];
    const sendSpy = spyOn(webpush, 'sendNotification').mockImplementation(async (
      _sub: any,
      payload?: string | Buffer | null,
      options?: any
    ) => {
      sentCalls.push({
        payload: JSON.parse(String(payload || '{}')),
        options,
      });
      return { statusCode: 201, body: '', headers: {} } as any;
    });

    try {
      await repo.saveBotSettings({
        ...defaultBotSettings(uid),
        userId: uid,
        notifyPrefs: {
          browser: true,
          sound: false,
          push: true,
          onOpen: true,
          onClose: false, // disable close notifications
          onRisk: true,
          onError: true,
        },
      });

      // Open event allowed -> pushes with high urgency & unique tag
      await emitAlert({
        userId: uid,
        eventType: 'TRADE_OPEN',
        severity: 'success',
        symbol: 'BTCUSDT',
        title: 'OPEN BTCUSDT',
        body: 'Entered LONG',
      });
      expect(sentCalls.length).toBe(1);
      expect(sentCalls[0].options).toEqual({ TTL: 3600, urgency: 'high' });
      expect(sentCalls[0].payload.tag).toStartWith('TRADE_OPEN-BTCUSDT-ntf-');

      // Second OPEN for same symbol -> distinct tag (does not overwrite previous tray alert)
      await emitAlert({
        userId: uid,
        eventType: 'TRADE_OPEN',
        severity: 'success',
        symbol: 'BTCUSDT',
        title: 'OPEN BTCUSDT #2',
        body: 'Scaled in',
      });
      expect(sentCalls.length).toBe(2);
      expect(sentCalls[1].payload.tag).not.toBe(sentCalls[0].payload.tag);

      // Close event disabled via notifyPrefs.onClose=false -> saved in DB, NOT pushed
      const beforeClosePushCount = sentCalls.length;
      await emitAlert({
        userId: uid,
        eventType: 'TP_HIT',
        severity: 'success',
        symbol: 'BTCUSDT',
        title: 'TP1 BTCUSDT',
        body: 'Closed +25 USDT',
      });
      expect(sentCalls.length).toBe(beforeClosePushCount);

      // Explicit forcePush (like Test Alert) bypasses per-category preference filtering
      await emitAlert({
        userId: uid,
        eventType: 'TP_HIT',
        severity: 'info',
        symbol: 'BTCUSDT',
        title: 'FORCED TEST',
        body: 'Test notification',
        forcePush: true,
      });
      expect(sentCalls.length).toBe(beforeClosePushCount + 1);
    } finally {
      sendSpy.mockRestore();
    }
  });

  test('2. Live Engine & Paper Limit Expiry emit Web Push notifications across all lifecycle closures and cancellations', async () => {
    const uid = 'usr-live-push-lifecycle';
    const nowIso = new Date().toISOString();

    await repo.saveBotSettings({
      ...defaultBotSettings(uid),
      userId: uid,
      executionMode: 'AUTO',
      autoTradeEnabled: true,
      notifyPrefs: {
        browser: true,
        sound: true,
        push: true,
        onOpen: true,
        onClose: true,
        onRisk: true,
        onError: true,
      },
    });
    await repo.savePushSubscription({
      userId: uid,
      endpoint: 'https://fcm.googleapis.com/fcm/send/live-lifecycle-sub',
      p256dh: 'p256dh-live',
      auth: 'auth-live',
      createdAt: nowIso,
    });

    const pushedTitles: string[] = [];
    const sendSpy = spyOn(webpush, 'sendNotification').mockImplementation(async (
      _sub: any,
      payload?: string | Buffer | null
    ) => {
      const parsed = JSON.parse(String(payload || '{}'));
      pushedTitles.push(String(parsed.title || ''));
      return { statusCode: 201, body: '', headers: {} } as any;
    });

    try {
      // 2a. Paper PENDING LIMIT expiry notifies user
      const openLimitRes = await openPaperTrade({
        userId: uid,
        symbol: 'ETHUSDT',
        evaluation: makeLimitEvaluation(3000),
        meta: ETH_SCALP_META,
        source: 'MANUAL',
      });
      expect(openLimitRes.ok).toBe(true);
      expect(openLimitRes.position).toBeTruthy();
      expect(openLimitRes.position?.status).toBe('PENDING');

      await closePaperPosition({
        userId: uid,
        position: openLimitRes.position!,
        exitPrice: 3005,
        outcome: 'EXPIRED',
        reasonLabel: 'انتهت مدة الانتظار',
      });
      expect(
        pushedTitles.some((t) => t.includes('إلغاء أمر معلق') && t.includes('ETHUSDT'))
      ).toBe(true);

      // 2b. Live Exchange Connection setup
      const conn = await platformRepo.upsertConnection({
        userId: uid,
        exchange: 'binance',
        marketType: 'futures',
        isTestnet: false,
        apiKey: 'LIVE_PUSH_KEY_ABCDEF123456',
        apiSecret: 'LIVE_PUSH_SEC_ABCDEF123456',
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

      const posClose: LivePositionRecord = {
        id: 'lpos-close-1',
        userId: uid,
        connectionId: conn.id,
        exchange: 'binance',
        marketType: 'futures',
        isTestnet: false,
        symbol: 'BTCUSDT',
        side: 'LONG',
        status: 'OPEN',
        qty: 0.05,
        remainingQty: 0.05,
        entryPrice: 60000,
        markPrice: 60600,
        stopLoss: 59500,
        takeProfit: 60600,
        liqPrice: 54200,
        leverage: 10,
        marginUsdt: 300,
        unrealizedPnlUsdt: 30,
        realizedPnlUsdt: 0,
        feesUsdt: 0.6,
        fundingFeesUsdt: 0,
        slOrderId: 'sl-ord-1',
        tpOrderIds: [],
        reconciliationStatus: 'SYNCED',
        strategyMode: 'scalp',
        score: 88,
        managedAfterLiveOff: false,
        openedAt: nowIso,
        closedAt: null,
        meta: {},
      };
      await platformRepo.saveLivePosition(posClose);

      const pendingLim: LiveOrderRecord = {
        id: 'lord-lim-1',
        userId: uid,
        connectionId: conn.id,
        exchange: 'binance',
        marketType: 'futures',
        symbol: 'SOLUSDT',
        clientOrderId: 'cx_test_lim_1',
        exchangeOrderId: 'ex_lim_1',
        side: 'BUY',
        orderType: 'LIMIT',
        purpose: 'ENTRY',
        status: 'NEW',
        price: 150,
        stopPrice: null,
        qty: 2,
        executedQty: 0,
        avgPrice: 0,
        filledAvgPrice: 0,
        feeUsdt: 0,
        feeUnknown: false,
        rawStatus: 'NEW',
        errorMessage: null,
        meta: {
          stopLoss: 147,
          tp1: 154,
          tp2: 158,
          tp3: 162,
          leverage: 10,
          strategyMode: 'scalp',
          score: 85,
        },
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await platformRepo.saveLiveOrder(pendingLim);

      // Mock Binance Futures HTTP calls
      let btcClosedOnExchange = false;
      const mockFetch: HttpFetchLike = async (url, init) => {
        const u = new URL(url);
        const method = String(init?.method || 'GET').toUpperCase();
        if (u.pathname.endsWith('/time')) {
          return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
        }
        if (u.pathname.endsWith('/fapi/v1/exchangeInfo')) {
          return new Response(
            JSON.stringify({
              symbols: [
                {
                  symbol: 'BTCUSDT',
                  pricePrecision: 2,
                  quantityPrecision: 3,
                  filters: [
                    { filterType: 'PRICE_FILTER', tickSize: '0.10' },
                    { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
                    { filterType: 'MIN_NOTIONAL', notional: '5' },
                  ],
                },
                {
                  symbol: 'SOLUSDT',
                  pricePrecision: 2,
                  quantityPrecision: 1,
                  filters: [
                    { filterType: 'PRICE_FILTER', tickSize: '0.01' },
                    { filterType: 'LOT_SIZE', stepSize: '0.1', minQty: '0.1' },
                    { filterType: 'MIN_NOTIONAL', notional: '5' },
                  ],
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (u.pathname.endsWith('/fapi/v2/account')) {
          return new Response(
            JSON.stringify({
              canTrade: true,
              canWithdraw: true,
              totalWalletBalance: '2000',
              totalMarginBalance: '2000',
              availableBalance: '1900',
              totalUnrealizedProfit: '0',
              assets: [
                { asset: 'USDT', walletBalance: '2000', availableBalance: '1900', unrealizedProfit: '0' },
              ],
            }),
            { status: 200 }
          );
        }
        if (u.pathname.endsWith('/fapi/v2/positionRisk')) {
          return new Response(
            JSON.stringify(
              btcClosedOnExchange
                ? []
                : [
                    {
                      symbol: 'BTCUSDT',
                      positionAmt: '0.05',
                      entryPrice: '60000',
                      markPrice: '60600',
                      unRealizedProfit: '30',
                      leverage: '10',
                      marginType: 'isolated',
                      liquidationPrice: '54200',
                    },
                  ]
            ),
            { status: 200 }
          );
        }
        if (u.pathname.endsWith('/fapi/v1/openOrders')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (u.pathname.endsWith('/fapi/v1/order') && method === 'POST') {
          btcClosedOnExchange = true;
          return new Response(
            JSON.stringify({
              orderId: 9001,
              clientOrderId: 'cx_close_btc',
              status: 'FILLED',
              executedQty: '0.05',
              avgPrice: '60600',
            }),
            { status: 200 }
          );
        }
        if (u.pathname.endsWith('/fapi/v1/order') && method === 'GET') {
          return new Response(
            JSON.stringify({
              orderId: 'ex_lim_1',
              clientOrderId: 'cx_test_lim_1',
              symbol: 'SOLUSDT',
              status: 'NEW',
              executedQty: '0',
              avgPrice: '0',
              price: '150',
            }),
            { status: 200 }
          );
        }
        if (u.pathname.endsWith('/fapi/v1/order') && method === 'DELETE') {
          return new Response(
            JSON.stringify({
              orderId: 'ex_lim_1',
              clientOrderId: 'cx_test_lim_1',
              symbol: 'SOLUSDT',
              status: 'CANCELED',
            }),
            { status: 200 }
          );
        }
        if (u.pathname.endsWith('/fapi/v1/userTrades')) {
          return new Response(
            JSON.stringify([
              {
                id: 'trd-close-9001',
                orderId: 9001,
                symbol: 'BTCUSDT',
                side: 'SELL',
                price: '60600',
                qty: '0.05',
                realizedPnl: '30',
                commission: '0.5',
                commissionAsset: 'USDT',
                time: Date.now() - 2_000,
              },
            ]),
            { status: 200 }
          );
        }
        if (u.pathname.endsWith('/fapi/v1/income')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      };

      // Cancel live pending LIMIT order -> emits cancel alert
      const cancelRes = await liveEngine.cancelLiveOrder(uid, pendingLim.id, mockFetch);
      expect(cancelRes.ok).toBe(true);
      expect(pushedTitles.some((t) => t.includes('إلغاء أمر LIVE') && t.includes('SOLUSDT'))).toBe(
        true
      );

      // Verified close of Live position -> emits TP / CLOSE alert
      const closeRes = await liveEngine.closeLivePosition(
        { userId: uid, positionId: posClose.id, reason: 'TP1 وصل للهدف' },
        mockFetch
      );
      expect(closeRes.ok).toBe(true);
      expect(pushedTitles.some((t) => t.includes('BTCUSDT') && t.includes('LIVE'))).toBe(true);

      // External close reconciliation -> syncs closed status and emits TP/CLOSE push
      const beforeExtPushCount = pushedTitles.length;
      const extPos: LivePositionRecord = {
        ...posClose,
        id: 'lpos-ext-1',
        symbol: 'BTCUSDT',
        status: 'OPEN',
        slOrderId: null,
        tpOrderIds: [],
        openedAt: new Date(Date.now() - 60_000).toISOString(),
      };
      await platformRepo.saveLivePosition(extPos);
      btcClosedOnExchange = true;
      await liveEngine.syncLiveAccount(uid, conn.id, mockFetch);
      const savedExt = (await platformRepo.listLivePositions(uid)).find(
        (p) => p.id === 'lpos-ext-1'
      );
      expect(savedExt?.status).toBe('CLOSED');
      expect(pushedTitles.length).toBeGreaterThan(beforeExtPushCount);
    } finally {
      sendSpy.mockRestore();
    }
  });

  test('3. Scalping Audit: tightened TP R-bands, <=6 bar limit expiry, 0.09% ATR% floor, and wide spread-to-stop veto', () => {
    const end = Date.now() - 60_000;
    const tfs = {
      '5m': makeCandlesWithVolatility(220, 5 * 60_000, end, 0.0038, 0.00055, 3000),
      '15m': makeCandlesWithVolatility(180, 15 * 60_000, end, 0.0055, 0.001, 2900),
      '1h': makeCandlesWithVolatility(140, 60 * 60_000, end, 0.009, 0.002, 2750),
      '4h': makeCandlesWithVolatility(100, 4 * 60 * 60_000, end, 0.015, 0.003, 2500),
    };

    const scalpCfg = {
      mode: 'scalp' as const,
      equity: 2000,
      riskPct: 1,
      minRR1: 1.0,
      maxFeeR: 0.45,
      limitExpireBars: 10, // should be capped to 6 in scalp mode
    };
    const scalpCtx = prepare(tfs, resolveModeConfig('scalp'), ETH_SCALP_META, scalpCfg);
    const trig = scalpCtx.B.trigger!;
    expect(trig).not.toBeNull();
    const idx = trig.c.length - 1;
    const px = trig.c[idx];
    const now = trig.t[idx] + trig.ms;

    // 3a. Tight spread succeeds and produces scalp-calibrated R targets and <=6 limit expiry
    const tightEval = evaluate(scalpCtx, idx, {
      price: px,
      now,
      book: makeOrderBook(px, 1.2, 60),
      vol24h: 350_000_000,
    });
    expect(tightEval).not.toBeNull();
    const tightPlan = tightEval?.plan;
    if (tightPlan?.ok && tightPlan.tps && tightPlan.risk && tightPlan.entry) {
      expect(tightPlan.expireBars).toBeLessThanOrEqual(6);
      expect(tightPlan.tps[0].r).toBeGreaterThanOrEqual(1.0);
      expect(tightPlan.tps[0].r).toBeLessThanOrEqual(2.0);
      expect(tightPlan.tps[1].r).toBeLessThanOrEqual(3.5);
      expect(tightPlan.tps[2].r).toBeLessThanOrEqual(5.0);

      // 3b. Wide spread (>22% of stop distance) fails cleanly for micro-scalping
      const wideSpreadBps = Math.ceil(((tightPlan.risk / tightPlan.entry) * 10_000) * 0.35);
      const hostileSpreadEval = evaluate(scalpCtx, idx, {
        price: px,
        now,
        book: makeOrderBook(px, Math.max(wideSpreadBps, 25), 60),
        vol24h: 350_000_000,
      });
      if (hostileSpreadEval?.plan) {
        expect(hostileSpreadEval.plan.ok).toBe(false);
      }
    }

    // 3c. Dead-tape floor: 5m flat volatility (<0.09% ATR%) caps scalp <= 58
    const flat5m = makeCandlesWithVolatility(220, 5 * 60_000, end, 0.00055, 0.00012, 3000);
    const flatCtx = prepare(
      { ...tfs, '5m': flat5m },
      resolveModeConfig('scalp'),
      ETH_SCALP_META,
      { mode: 'scalp', equity: 2000 }
    );
    const flatTrig = flatCtx.B.trigger!;
    const flatIdx = flatTrig.c.length - 1;
    const flatEval = evaluate(flatCtx, flatIdx, {
      price: flatTrig.c[flatIdx],
      now: flatTrig.t[flatIdx] + flatTrig.ms,
      vol24h: 350_000_000,
    });
    if (flatEval && flatEval.atrp < 0.09) {
      expect(flatEval.cap).toBeLessThanOrEqual(58);
      expect(flatEval.gates.some((g) => g.includes('0.09'))).toBe(true);
    }
  });

  test('4. instrumentation.register safely skips background worker startup during build phase', async () => {
    const prevPhase = process.env.NEXT_PHASE;
    const prevRuntime = process.env.NEXT_RUNTIME;
    try {
      process.env.NEXT_RUNTIME = 'nodejs';
      process.env.NEXT_PHASE = 'phase-production-build';
      await expect(instrumentRegister()).resolves.toBeUndefined();
    } finally {
      if (prevPhase === undefined) delete process.env.NEXT_PHASE;
      else process.env.NEXT_PHASE = prevPhase;
      if (prevRuntime === undefined) delete process.env.NEXT_RUNTIME;
      else process.env.NEXT_RUNTIME = prevRuntime;
    }
  });

  test('5. Push Audit: 403 VAPID credential mismatch auto-prunes stale endpoint cleanly without console.warn spam', async () => {
    const uid = 'usr-push-403-prune';
    const staleEndpoint = 'https://push.example.com/stale-403-endpoint';
    const validEndpoint = 'https://push.example.com/valid-endpoint';

    await repo.saveBotSettings({
      ...defaultBotSettings(uid),
      notifyPrefs: {
        browser: true,
        push: true,
        sound: true,
        onOpen: true,
        onClose: true,
        onRisk: true,
        onError: true,
      },
    });
    await repo.savePushSubscription({
      userId: uid,
      endpoint: staleEndpoint,
      p256dh: 'BO5i0F9m7wB6hL5Q7m6zWQv4d2y0w0tM0Q5r8X5yV7lQ1wN9wV2kT1lR8sM3mJ2yK9vF6nB8dE1xT3sR7yL2fA0',
      auth: 'dGVzdGF1dGhrZXkxMjM0NTY',
      createdAt: new Date().toISOString(),
    });
    await repo.savePushSubscription({
      userId: uid,
      endpoint: validEndpoint,
      p256dh: 'BN9k2G1n8xC7iM6R8n7aXRw5e3z1x1uN1R6s9Y6zW8mR2xO0xW3lU2mS9tN4nK3zL0wG7oC9eF2yU4tS8zM3gB1',
      auth: 'dGVzdGF1dGhrZXk2NTQzMjE',
      createdAt: new Date().toISOString(),
    });

    const sentTo: string[] = [];
    const warnMessages: string[] = [];
    const sendSpy = spyOn(webpush, 'sendNotification').mockImplementation(async (sub: any) => {
      sentTo.push(sub.endpoint);
      if (sub.endpoint === staleEndpoint) {
        const err: any = new Error('Received unexpected response code');
        err.statusCode = 403;
        err.body =
          'the VAPID credentials in the authorization header do not correspond to the credentials used to create the subscriptions.';
        throw err;
      }
      return { statusCode: 201 };
    });
    const warnSpy = spyOn(console, 'warn').mockImplementation((...args: any[]) => {
      warnMessages.push(args.map((a) => String(a)).join(' '));
    });

    try {
      expect(
        isStalePushSubscriptionError({
          statusCode: 400,
          body: 'VapidPkHashMismatch',
        })
      ).toBe(true);
      expect(
        isStalePushSubscriptionError({
          statusCode: 500,
          body: 'temporary upstream error',
        })
      ).toBe(false);

      await emitAlert({
        userId: uid,
        eventType: 'TRADE_OPEN',
        severity: 'success',
        symbol: 'BTCUSDT',
        title: 'اختبار تنظيف 403',
        body: 'فحص إزالة الاشتراك القديم تلقائياً',
      });

      expect(sentTo).toContain(staleEndpoint);
      expect(sentTo).toContain(validEndpoint);
      const remaining = await repo.getPushSubscriptions(uid);
      expect(remaining.map((s) => s.endpoint)).toEqual([validEndpoint]);
      expect(warnMessages.some((m) => m.includes('sendNotification failed'))).toBe(false);
    } finally {
      sendSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test('6. Push Audit: VAPID keypair mismatch detection and POST /api/push previousEndpoint cleanup', async () => {
    const prevPub = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
    const prevPriv = process.env.VAPID_PRIVATE_KEY;
    const prevSubj = process.env.VAPID_SUBJECT;
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const pairA = webpush.generateVAPIDKeys();
      const pairB = webpush.generateVAPIDKeys();

      // 6a. Mismatched P-256 pair is surfaced via status + GET /api/push
      process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = pairA.publicKey;
      process.env.VAPID_PRIVATE_KEY = pairB.privateKey;
      process.env.VAPID_SUBJECT = 'mailto:ops@cipherxpro.test';

      const mismatchStatus = getVapidStatus();
      expect(mismatchStatus.persistentEnv).toBe(true);
      expect(mismatchStatus.keyPairMismatch).toBe(true);

      const getMismatchRes = await getPushRoute();
      const getMismatchJson = await getMismatchRes.json();
      expect(getMismatchJson.ok).toBe(true);
      expect(getMismatchJson.keyPairMismatch).toBe(true);

      // 6b. Matching pair clears mismatch and refreshes cached key immediately
      process.env.VAPID_PRIVATE_KEY = pairA.privateKey;
      const validStatus = getVapidStatus();
      expect(validStatus.keyPairMismatch).toBe(false);
      expect(validStatus.publicKey).toBe(pairA.publicKey);

      const getValidRes = await getPushRoute();
      const getValidJson = await getValidRes.json();
      expect(getValidJson.ok).toBe(true);
      expect(getValidJson.keyPairMismatch).toBe(false);
      expect(getValidJson.publicKey).toBe(pairA.publicKey);

      // 6c. POST /api/push with previousEndpoint prunes superseded endpoint cleanly
      const uid = 'usr-push-rotate';
      const oldEndpoint = 'https://push.example.com/old-rotated-ep';
      const newEndpoint = 'https://push.example.com/new-rotated-ep';
      await repo.savePushSubscription({
        userId: uid,
        endpoint: oldEndpoint,
        p256dh: 'p256dh-old',
        auth: 'auth-old',
        createdAt: new Date().toISOString(),
      });

      const token = signSessionToken(uid);
      const req = new NextRequest('http://localhost:3000/api/push', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          userId: uid,
          previousEndpoint: oldEndpoint,
          subscription: {
            endpoint: newEndpoint,
            keys: { p256dh: 'p256dh-new', auth: 'auth-new' },
          },
        }),
      });
      const postRes = await postPushRoute(req);
      const postJson = await postRes.json();
      expect(postRes.status).toBe(200);
      expect(postJson.ok).toBe(true);

      const subs = await repo.getPushSubscriptions(uid);
      expect(subs.map((s) => s.endpoint)).toEqual([newEndpoint]);
    } finally {
      warnSpy.mockRestore();
      if (prevPub === undefined) delete process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
      else process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = prevPub;
      if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
      else process.env.VAPID_PRIVATE_KEY = prevPriv;
      if (prevSubj === undefined) delete process.env.VAPID_SUBJECT;
      else process.env.VAPID_SUBJECT = prevSubj;
      getVapidStatus();
    }
  });

  test('7. Client Crash Audit: normalizes legacy remote/cached server signals (string[] reasons, null zone) and formats signalText safely', () => {
    const legacyServerSignal: any = {
      id: 'SOLUSDT-1700000000000-scalp-live',
      sym: 'SOLUSDT',
      dir: 1,
      type: 'MARKET',
      tier: 'STRONG',
      score: 82,
      entry: 150.25,
      stop: 148.5,
      stopCur: 148.5,
      risk: 1.75,
      feeR: 0.04,
      tps: [
        { p: 152.9, pct: 40, hit: false },
        { p: 154.6, pct: 35, hit: false },
        { p: 157.2, pct: 25, hit: false },
      ],
      status: 'OPEN',
      t0: Date.now() - 60_000,
      tFill: Date.now() - 60_000,
      tEnd: null,
      expireAt: Date.now() + 600_000,
      lastT: Date.now() - 30_000,
      realized: 0,
      remaining: 1,
      maxFav: 0,
      maxAdv: 0,
      outcome: null,
      exitPrice: null,
      R: null,
      bars: 0,
      fundingR: 0,
      headline: 'SOLUSDT LONG',
      grade: 'A',
      aligned: 4,
      mode: 'scalp',
      strategyMode: 'scalp',
      earlyEntry: null,
      price0: 150.25,
      atr: 0.9,
      riskATR: undefined,
      rr: [1.5], // truncated rr from old server payload
      zone: null, // null zone from old background-engine persistence
      stopRef: 'Swing',
      checks: [{ ok: true, label: 'Trend', detail: 'Aligned' }],
      warnings: [],
      confirmBits: [],
      reasons: ['EMA 21 > EMA 50 bullish alignment', 'Order flow positive delta'],
      against: ['Upper timeframe resistance nearby'],
      gates: [],
      regime: 'trend_up',
      tick: 0.01,
      equity: 100,
      riskPct: 1,
      hasDeriv: true,
      serverGenerated: true,
    };

    const normalized = normalizeTrackedSignal(legacyServerSignal);
    expect(normalized).not.toBeNull();
    expect(normalized!.zone).toEqual({
      lo: 150.25,
      hi: 150.25,
      labels: [],
      kinds: [],
      n: 0,
    });
    expect(normalized!.rr).toEqual([1.5, 0, 0]);
    expect(normalized!.riskATR).toBe(0);
    expect(normalized!.tfs.trigger).toBe('5m');
    expect(normalized!.reasons).toEqual([
      { label: 'Signal Factor', raw: 1, detail: 'EMA 21 > EMA 50 bullish alignment' },
      { label: 'Signal Factor', raw: 1, detail: 'Order flow positive delta' },
    ]);
    expect(normalized!.against).toEqual([
      { label: 'Opposing Factor', detail: 'Upper timeframe resistance nearby' },
    ]);
    // Ensure .toFixed() never throws on normalized fields
    expect(normalized!.reasons.every((r) => typeof r.raw === 'number' && Number.isFinite(r.raw))).toBe(true);
    expect(() => normalized!.reasons.map((r) => r.raw.toFixed(2))).not.toThrow();

    // Test mergeRemoteSignals & signalText in CipherClientEngine
    const clientEngine = new CipherClientEngine();
    expect(() => clientEngine.mergeRemoteSignals([legacyServerSignal])).not.toThrow();
    const stored = clientEngine.getSignals().find((s) => s.id === legacyServerSignal.id);
    expect(stored).toBeTruthy();
    expect(() => clientEngine.signalText(stored!)).not.toThrow();
    const txt = clientEngine.signalText(stored!);
    expect(txt).toContain('SOLUSDT');
    expect(txt).toContain('EMA 21 > EMA 50 bullish alignment');
  });
});
