import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';

delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

import { BinanceExchangeAdapter } from '../backend/server/adapters/binance-adapter';
import { MexcExchangeAdapter } from '../backend/server/adapters/mexc-adapter';
import { signSessionToken } from '../backend/server/auth-guard';
import { getBackgroundEngine } from '../backend/server/background-engine';
import {
  assertVaultReady,
  decryptSecret,
  encryptSecret,
  needsKeyRotationReencrypt,
  reEncryptSecret,
  resetVaultCacheForTests,
} from '../backend/server/crypto-vault';
import type { HttpFetchLike } from '../backend/server/exchange-adapter';
import { fetchExchangeMarketContext } from '../backend/server/exchange-market-data';
import { liveEngine } from '../backend/server/live-engine';
import { evaluateLiveOrderGuard, verifyLiveSwitchPreFlight } from '../backend/server/live-execution-guard';
import { __resetPlatformLocalStoreForTests, platformRepo } from '../backend/server/platform-repo';
import { __resetLocalStoreForTests, __setSupabaseAdminForTests, repo } from '../backend/server/repository';
import { activateCodeForUser, generateActivationCodesBatch, getUserAccessState } from '../backend/server/subscription-service';
import { POST as liveTradingPost } from '../app/api/live-trading/route';
import type { SignalEvaluation } from '../shared/cx-engine/types';

const DATA_DIR = path.join(process.cwd(), '.data');
const TRACKED_FILES = [
  'cipher-platform.json',
  'cipher-state.json',
  'worker-worker-monitor.lock',
  'worker-worker-scan.lock',
  'worker-v9-test-lock.lock',
  'worker.lock',
];
const backups: Record<string, string | null> = {};

function makeSignalEval(entry = 60000, type: 'MARKET' | 'LIMIT' = 'MARKET'): SignalEvaluation {
  const now = Date.now();
  return {
    i: 100,
    t: now - 60_000,
    tClose: now - 5_000,
    price: entry,
    atr: entry * 0.01,
    atrp: 0.01,
    dir: 1,
    net: 0.78,
    score: 89,
    rawScore: 89,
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
    pChg1h: 1.1,
    pChg4h: 2.3,
    deriv: null,
    book: null,
    tier: 'STRONG',
    grade: 'A',
    strategyMode: 'early',
    plan: {
      ok: true,
      dir: 1,
      long: true,
      type,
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

async function setupLiveUser(uid: string, exchange: 'binance' | 'mexc' = 'binance', fetchImpl?: HttpFetchLike) {
  const plans = await platformRepo.listPlans(true);
  const proPlan = plans.find((p) => p.code === 'PRO_30D')!;
  const batch = await generateActivationCodesBatch({
    actorUserId: 'admin-v9',
    planId: proPlan.id,
    tierType: 'paid',
    durationDays: 30,
    count: 1,
  });
  await activateCodeForUser({ userId: uid, rawCode: batch.created[0].rawCode, deviceId: `dev-${uid}` });

  const connRes = await liveEngine.connectAndSaveExchange(
    {
      userId: uid,
      exchange,
      marketType: 'futures',
      isTestnet: exchange === 'binance',
      apiKey: `${exchange.toUpperCase()}_V9_KEY_123456`,
      apiSecret: `${exchange.toUpperCase()}_V9_SEC_123456`,
      saveOnSuccess: true,
    },
    fetchImpl
  );
  const conn = connRes.connection!;
  const sw = await liveEngine.switchTradingMode(
    { userId: uid, targetMode: 'LIVE', connectionId: conn.id, confirmLive: true },
    fetchImpl
  );
  return { conn, switchRes: sw };
}

describe('CIPHER X PRO V9 — Execution Integrity, Reconciliation & Distributed Hardening', () => {
  beforeAll(async () => {
    __setSupabaseAdminForTests(undefined);
    await __resetPlatformLocalStoreForTests();
    await __resetLocalStoreForTests();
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
    resetVaultCacheForTests();
    for (const f of TRACKED_FILES) {
      const p = path.join(DATA_DIR, f);
      if (backups[f] !== null && backups[f] !== undefined) {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, backups[f]!, 'utf8');
      } else if (fs.existsSync(p)) {
        fs.unlinkSync(p);
      }
    }
  });

  test('1. Verified Live Position Close: zero-fill rejection, partial close + SL resize before cancel, full verified close & disconnect recovery', async () => {
    let exchangeQty = 0;
    let nextCloseMode: 'ZERO_FILL' | 'PARTIAL_40' | 'FULL' = 'ZERO_FILL';
    let closeMarketCalls = 0;
    let openSlOrders: Array<{ orderId: string; clientOrderId: string; qty: string; stopPrice: string; type: string }> = [];
    const canceledOrderIds: string[] = [];
    const fundingRows: any[] = [{ tranId: 'fund-v9-1', symbol: 'BTCUSDT', incomeType: 'FUNDING_FEE', income: '-0.15', time: Date.now() }];
    let tradeRows: any[] = [];
    let ordSeq = 910000;

    const mockFetch: HttpFetchLike = async (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/time')) return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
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
      if (u.pathname.endsWith('/premiumIndex')) {
        return new Response(JSON.stringify({ symbol: 'BTCUSDT', markPrice: '60500', time: Date.now() }), { status: 200 });
      }
      if (u.pathname.endsWith('/fapi/v2/account')) {
        return new Response(
          JSON.stringify({
            canTrade: true,
            canWithdraw: false,
            totalWalletBalance: '3000',
            availableBalance: '2700',
            totalUnrealizedProfit: '0',
            assets: [{ asset: 'USDT', walletBalance: '3000', availableBalance: '2700', unrealizedProfit: '0' }],
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/leverage')) return new Response(JSON.stringify({ leverage: 5 }), { status: 200 });
      if (u.pathname.endsWith('/income')) return new Response(JSON.stringify(fundingRows), { status: 200 });
      if (u.pathname.endsWith('/userTrades')) return new Response(JSON.stringify(tradeRows), { status: 200 });
      if (u.pathname.endsWith('/positionRisk')) {
        return new Response(
          JSON.stringify(
            exchangeQty > 0
              ? [{ symbol: 'BTCUSDT', positionAmt: String(exchangeQty), entryPrice: '60000', markPrice: '60500', leverage: '5', isolatedMargin: '120', unRealizedProfit: '5' }]
              : []
          ),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/openOrders')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (u.pathname.endsWith('/openAlgoOrders')) {
        return new Response(
          JSON.stringify(
            openSlOrders.map((o) => ({
              algoId: o.orderId.replace(/^algo:/, ''),
              clientAlgoId: o.clientOrderId,
              symbol: 'BTCUSDT',
              side: 'SELL',
              orderType: o.type,
              algoStatus: 'NEW',
              quantity: o.qty,
              triggerPrice: o.stopPrice,
              reduceOnly: true,
            }))
          ),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/algoOrder') && init?.method === 'POST') {
        const type = u.searchParams.get('type') || 'STOP_MARKET';
        const cid = u.searchParams.get('clientAlgoId') || '';
        const qty = u.searchParams.get('quantity') || '0.010';
        const aid = String(++ordSeq);
        openSlOrders.push({ orderId: `algo:${aid}`, clientOrderId: cid, qty, stopPrice: u.searchParams.get('triggerPrice') || '58800', type });
        return new Response(
          JSON.stringify({ algoId: aid, clientAlgoId: cid, symbol: 'BTCUSDT', side: 'SELL', orderType: type, algoStatus: 'NEW', quantity: qty }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/algoOrder') && init?.method === 'DELETE') {
        const rawId = u.searchParams.get('algoId') || '';
        const prefixed = `algo:${rawId}`;
        canceledOrderIds.push(prefixed);
        openSlOrders = openSlOrders.filter((o) => o.orderId !== prefixed && o.orderId !== rawId);
        return new Response(JSON.stringify({ algoId: rawId, algoStatus: 'CANCELED' }), { status: 200 });
      }
      if (u.pathname.endsWith('/order') && init?.method === 'POST') {
        const type = u.searchParams.get('type') || 'MARKET';
        const cid = u.searchParams.get('newClientOrderId') || '';
        const qty = u.searchParams.get('quantity') || '0.010';
        const reduceOnly = u.searchParams.get('reduceOnly') === 'true';
        const oid = String(++ordSeq);

        if (type === 'STOP_MARKET' || type === 'TAKE_PROFIT_MARKET') {
          openSlOrders.push({ orderId: oid, clientOrderId: cid, qty, stopPrice: u.searchParams.get('stopPrice') || '58800', type });
          return new Response(
            JSON.stringify({ orderId: oid, clientOrderId: cid, symbol: 'BTCUSDT', side: 'SELL', type, status: 'NEW', origQty: qty, executedQty: '0' }),
            { status: 200 }
          );
        }

        if (type === 'MARKET' && reduceOnly) {
          closeMarketCalls++;
          if (nextCloseMode === 'ZERO_FILL') {
            // Exchange accepted order (status: NEW) but 0 executedQty
            return new Response(
              JSON.stringify({ orderId: oid, clientOrderId: cid, symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', status: 'NEW', origQty: qty, executedQty: '0' }),
              { status: 200 }
            );
          }
          if (nextCloseMode === 'PARTIAL_40') {
            const fillQ = 0.004;
            exchangeQty = Number((exchangeQty - fillQ).toFixed(4));
            tradeRows.push({ id: `tr-p-${ordSeq}`, orderId: oid, symbol: 'BTCUSDT', side: 'SELL', price: '60600', qty: '0.004', commission: '0.12', commissionAsset: 'USDT', realizedPnl: '2.4', time: Date.now() });
            return new Response(
              JSON.stringify({ orderId: oid, clientOrderId: cid, symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', status: 'PARTIALLY_FILLED', origQty: qty, executedQty: '0.004', avgPrice: '60600' }),
              { status: 200 }
            );
          }
          // FULL
          const closeAll = exchangeQty;
          exchangeQty = 0;
          tradeRows.push({ id: `tr-f-${ordSeq}`, orderId: oid, symbol: 'BTCUSDT', side: 'SELL', price: '60700', qty: String(closeAll), commission: '0.18', commissionAsset: 'USDT', realizedPnl: '4.2', time: Date.now() });
          return new Response(
            JSON.stringify({ orderId: oid, clientOrderId: cid, symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', status: 'FILLED', origQty: String(closeAll), executedQty: String(closeAll), avgPrice: '60700' }),
            { status: 200 }
          );
        }

        // ENTRY
        exchangeQty = Number(qty);
        tradeRows.push({ id: `tr-e-${ordSeq}`, orderId: oid, symbol: 'BTCUSDT', side: 'BUY', price: '60000', qty, commission: '0.30', commissionAsset: 'USDT', realizedPnl: '0', time: Date.now() });
        return new Response(
          JSON.stringify({ orderId: oid, clientOrderId: cid, symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', status: 'FILLED', origQty: qty, executedQty: qty, avgPrice: '60000' }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/order') && init?.method === 'GET') {
        const oid = u.searchParams.get('orderId') || '';
        const cid = u.searchParams.get('origClientOrderId') || '';
        if (nextCloseMode === 'ZERO_FILL') {
          return new Response(JSON.stringify({ orderId: oid || '99', clientOrderId: cid, symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', status: 'NEW', origQty: '0.01', executedQty: '0' }), { status: 200 });
        }
        return new Response(JSON.stringify({ orderId: oid, clientOrderId: cid, symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', status: 'PARTIALLY_FILLED', origQty: '0.01', executedQty: '0.004', avgPrice: '60600' }), { status: 200 });
      }
      if (u.pathname.endsWith('/order') && init?.method === 'DELETE') {
        const oid = u.searchParams.get('orderId') || '';
        canceledOrderIds.push(oid);
        openSlOrders = openSlOrders.filter((o) => o.orderId !== oid);
        return new Response(JSON.stringify({ orderId: oid, status: 'CANCELED' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const uid = 'usr-v9-close-test';
    const { conn } = await setupLiveUser(uid, 'binance', mockFetch);
    const openRes = await liveEngine.executeLiveSignal(
      { userId: uid, symbol: 'BTCUSDT', evaluation: makeSignalEval(60000, 'MARKET'), markPrice: 60000, feedTs: Date.now(), priceSource: 'binance:futures', clientOrderId: 'v9-ent-1' },
      mockFetch
    );
    expect(openRes.ok).toBe(true);
    const pos = openRes.position!;
    expect(pos.protectionStatus).toBe('ACTIVE_PROTECTED');
    expect(pos.protectedQty).toBeCloseTo(pos.remainingQty, 4);
    const initialSlId = pos.slOrderId!;
    const openedQty = pos.remainingQty;
    exchangeQty = openedQty;

    // 1a. Close with ZERO_FILL (order accepted NEW with executedQty=0) -> MUST NOT mark CLOSED or cancel SL!
    nextCloseMode = 'ZERO_FILL';
    const zeroClose = await liveEngine.closeLivePosition({ userId: uid, positionId: pos.id }, mockFetch);
    expect(zeroClose.ok).toBe(false);
    expect(zeroClose.position?.status).toBe('CLOSE_FAILED');
    expect(zeroClose.position?.remainingQty).toBeCloseTo(openedQty, 4);
    expect(canceledOrderIds.includes(initialSlId)).toBe(false);

    // 1b. Close with PARTIAL_40 -> MUST mark PARTIALLY_CLOSED, reduce remainingQty, and replace SL BEFORE canceling initial SL!
    nextCloseMode = 'PARTIAL_40';
    const partialClose = await liveEngine.closeLivePosition({ userId: uid, positionId: pos.id }, mockFetch);
    expect(partialClose.ok).toBe(false);
    expect(partialClose.position?.status).toBe('PARTIALLY_CLOSED');
    expect(partialClose.position?.remainingQty).toBeCloseTo(openedQty - 0.004, 4);
    expect(partialClose.position?.slOrderId).toBeTruthy();
    expect(partialClose.position?.slOrderId).not.toBe(initialSlId);
    expect(partialClose.position?.protectedQty).toBeCloseTo(openedQty - 0.004, 4);
    expect(canceledOrderIds.includes(initialSlId)).toBe(true);
    const partialSlId = partialClose.position!.slOrderId!;

    // 1c. Concurrent duplicate close when CLOSING must be rejected cleanly
    await platformRepo.saveLivePosition({
      ...partialClose.position!,
      status: 'CLOSING',
      meta: { ...(partialClose.position!.meta || {}), closingStartedAt: new Date().toISOString() },
    });
    const dupRes = await liveEngine.closeLivePosition({ userId: uid, positionId: pos.id }, mockFetch);
    expect(dupRes.ok).toBe(false);
    expect(dupRes.error).toContain('قيد التنفيذ');

    // Restore PARTIALLY_CLOSED, finish FULL verified close -> CLOSED, remainingQty=0, fundingFeesUsdt reconciled & SL canceled!
    await platformRepo.saveLivePosition({ ...partialClose.position!, status: 'PARTIALLY_CLOSED' });
    nextCloseMode = 'FULL';
    const fullClose = await liveEngine.closeLivePosition({ userId: uid, positionId: pos.id }, mockFetch);
    expect(fullClose.ok).toBe(true);
    expect(fullClose.position?.status).toBe('CLOSED');
    expect(fullClose.position?.remainingQty).toBe(0);
    expect(fullClose.position?.fundingFeesUsdt).toBeCloseTo(0.15, 4);
    expect(canceledOrderIds.includes(partialSlId)).toBe(true);

    // 1d. Disconnect / already closed on exchange -> does NOT emit duplicate MARKET close!
    const callsBeforeRecovered = closeMarketCalls;
    exchangeQty = 0;
    await platformRepo.saveLivePosition({
      ...fullClose.position!,
      id: 'lpos-v9-disconn-1',
      status: 'OPEN',
      remainingQty: 0.01,
      closedAt: null,
      connectionId: conn.id,
    });
    const recClose = await liveEngine.closeLivePosition({ userId: uid, positionId: 'lpos-v9-disconn-1' }, mockFetch);
    expect(recClose.ok).toBe(true);
    expect(recClose.position?.status).toBe('CLOSED');
    expect(closeMarketCalls).toBe(callsBeforeRecovered);
  });

  test('2. Emergency Close retries & locks account when remaining qty stays open', async () => {
    let exchangeQty = 0;
    let calls = 0;
    const mockFailEmergencyFetch: HttpFetchLike = async (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/time')) return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      if (u.pathname.endsWith('/exchangeInfo')) {
        return new Response(
          JSON.stringify({ symbols: [{ symbol: 'ETHUSDT', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.1' }, { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] }] }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/fapi/v2/account')) {
        return new Response(JSON.stringify({ canTrade: true, canWithdraw: false, totalWalletBalance: '2500', availableBalance: '2400', assets: [{ asset: 'USDT', walletBalance: '2500', availableBalance: '2400' }] }), { status: 200 });
      }
      if (u.pathname.endsWith('/positionRisk')) {
        return new Response(JSON.stringify(exchangeQty > 0 ? [{ symbol: 'ETHUSDT', positionAmt: String(exchangeQty), entryPrice: '3000', markPrice: '2990', leverage: '5' }] : []), { status: 200 });
      }
      if (u.pathname.endsWith('/openOrders') || u.pathname.endsWith('/openAlgoOrders')) return new Response(JSON.stringify([]), { status: 200 });
      if (u.pathname.endsWith('/order') && init?.method === 'POST') {
        calls++;
        // Fail every emergency close attempt -> position stays exposed on exchange!
        return new Response(JSON.stringify({ code: -1001, msg: 'Exchange busy' }), { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const uid = 'usr-v9-emer-lock';
    const { conn } = await setupLiveUser(uid, 'binance', mockFailEmergencyFetch);
    exchangeQty = 0.01;
    await platformRepo.saveLivePosition({
      id: 'lpos-emer-v9',
      userId: uid,
      connectionId: conn.id,
      exchange: 'binance',
      marketType: 'futures',
      isTestnet: true,
      symbol: 'ETHUSDT',
      side: 'LONG',
      status: 'OPEN',
      qty: 0.01,
      remainingQty: 0.01,
      entryPrice: 3000,
      markPrice: 2990,
      stopLoss: 2940,
      takeProfit: 3120,
      liqPrice: null,
      leverage: 5,
      marginUsdt: 6,
      unrealizedPnlUsdt: -0.1,
      realizedPnlUsdt: 0,
      feesUsdt: 0,
      protectionStatus: 'ACTIVE_PROTECTED',
      protectedQty: 0.01,
      score: 85,
      managedAfterLiveOff: true,
      openedAt: new Date().toISOString(),
    });

    const res = await liveEngine.triggerLiveEmergencyStop({ userId: uid, closeOpenPositions: true }, mockFailEmergencyFetch);
    expect(res.ok).toBe(false);
    expect(calls).toBe(3); // Bounded retries (3 attempts)
    expect(res.failedEmergencyPositions.length).toBe(1);
    expect((await platformRepo.getLiveSettings(uid)).liveEmergencyStopped).toBe(true);
    const posAfter = (await platformRepo.listLivePositions(uid)).find((p) => p.id === 'lpos-emer-v9');
    expect(posAfter?.status).toBe('EMERGENCY');
  });

  test('3. SL Sync After Additional LIMIT Fills: weighted avg entry, new SL BEFORE canceling old SL, fail-safe on SL upgrade error', async () => {
    let limStatus: 'PARTIALLY_FILLED' | 'FILLED' = 'PARTIALLY_FILLED';
    let failSecondSl = false;
    const callSequence: string[] = [];
    let seqId = 500;

    const mockScaleFetch: HttpFetchLike = async (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/time')) return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      if (u.pathname.endsWith('/exchangeInfo')) {
        return new Response(
          JSON.stringify({ symbols: [{ symbol: 'BTCUSDT', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.1' }, { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] }] }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/fapi/v2/account')) {
        return new Response(JSON.stringify({ canTrade: true, canWithdraw: false, totalWalletBalance: '3000', availableBalance: '2800', assets: [{ asset: 'USDT', walletBalance: '3000', availableBalance: '2800' }] }), { status: 200 });
      }
      if (u.pathname.endsWith('/positionRisk') || u.pathname.endsWith('/openOrders') || u.pathname.endsWith('/openAlgoOrders')) return new Response(JSON.stringify([]), { status: 200 });
      if (u.pathname.endsWith('/userTrades')) return new Response(JSON.stringify([]), { status: 200 });
      if (u.pathname.endsWith('/algoOrder') && init?.method === 'POST') {
        const type = u.searchParams.get('type') || 'STOP_MARKET';
        const qty = u.searchParams.get('quantity') || '0.010';
        const aid = `${++seqId}`;
        if (type === 'STOP_MARKET') {
          if (failSecondSl && Number(qty) > 0.005) {
            callSequence.push(`PLACE_SL_FAIL:${qty}`);
            return new Response(JSON.stringify({ code: -2021, msg: 'SL upgrade rejected' }), { status: 400 });
          }
          callSequence.push(`PLACE_SL_OK:algo:${aid}:${qty}`);
          return new Response(JSON.stringify({ algoId: aid, algoStatus: 'NEW', quantity: qty }), { status: 200 });
        }
        if (type === 'TAKE_PROFIT_MARKET') {
          callSequence.push(`PLACE_TP_OK:algo:${aid}:${qty}`);
          return new Response(JSON.stringify({ algoId: aid, algoStatus: 'NEW', quantity: qty }), { status: 200 });
        }
        return new Response(JSON.stringify({ algoId: aid, algoStatus: 'NEW', quantity: qty }), { status: 200 });
      }
      if (u.pathname.endsWith('/algoOrder') && init?.method === 'DELETE') {
        const aid = u.searchParams.get('algoId') || u.searchParams.get('clientAlgoId') || '';
        const prefixed = `algo:${aid}`;
        callSequence.push(`CANCEL:${prefixed}`);
        return new Response(JSON.stringify({ algoId: aid, algoStatus: 'CANCELED' }), { status: 200 });
      }
      if (u.pathname.endsWith('/order') && init?.method === 'GET') {
        const execQ = limStatus === 'PARTIALLY_FILLED' ? '0.004' : '0.010';
        const avgP = limStatus === 'PARTIALLY_FILLED' ? '60000' : '59700';
        return new Response(
          JSON.stringify({ orderId: '3331', clientOrderId: 'scale-lim-1', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', status: limStatus, origQty: '0.010', executedQty: execQ, avgPrice: avgP }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/order') && init?.method === 'POST') {
        const type = u.searchParams.get('type') || 'MARKET';
        const qty = u.searchParams.get('quantity') || '0.010';
        const oid = `sl-${++seqId}`;
        if (type === 'STOP_MARKET') {
          if (failSecondSl && Number(qty) > 0.005) {
            callSequence.push(`PLACE_SL_FAIL:${qty}`);
            return new Response(JSON.stringify({ code: -2021, msg: 'SL upgrade rejected' }), { status: 400 });
          }
          callSequence.push(`PLACE_SL_OK:${oid}:${qty}`);
          return new Response(JSON.stringify({ orderId: oid, status: 'NEW', origQty: qty, executedQty: '0' }), { status: 200 });
        }
        if (type === 'TAKE_PROFIT_MARKET') {
          callSequence.push(`PLACE_TP_OK:${oid}:${qty}`);
          return new Response(JSON.stringify({ orderId: oid, status: 'NEW', origQty: qty, executedQty: '0' }), { status: 200 });
        }
        callSequence.push(`PLACE_${type}:${oid}:${qty}`);
        return new Response(JSON.stringify({ orderId: oid, status: 'FILLED', origQty: qty, executedQty: qty, avgPrice: '59700' }), { status: 200 });
      }
      if (u.pathname.endsWith('/order') && init?.method === 'DELETE') {
        const oid = u.searchParams.get('orderId') || u.searchParams.get('origClientOrderId') || '';
        callSequence.push(`CANCEL:${oid}`);
        return new Response(JSON.stringify({ orderId: oid, status: 'CANCELED' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const uid = 'usr-v9-scale-sl';
    const { conn } = await setupLiveUser(uid, 'binance', mockScaleFetch);

    await platformRepo.saveLiveOrder({
      id: 'lord-scale-1',
      userId: uid,
      connectionId: conn.id,
      exchange: 'binance',
      marketType: 'futures',
      symbol: 'BTCUSDT',
      clientOrderId: 'scale-lim-1',
      exchangeOrderId: '3331',
      side: 'BUY',
      orderType: 'LIMIT',
      purpose: 'ENTRY',
      status: 'NEW',
      price: 60000,
      qty: 0.01,
      executedQty: 0,
      feeUsdt: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      meta: { stopLoss: 58800, takeProfit: 62000, leverage: 5 },
    });

    // Step 1: Initial partial fill 0.004 -> opens position & places SL#1 (0.004)
    limStatus = 'PARTIALLY_FILLED';
    await liveEngine.syncOpenOrdersAndPositions(uid, mockScaleFetch);
    const pos1 = (await platformRepo.listLivePositions(uid)).find((p) => p.meta?.entryOrderId === 'lord-scale-1')!;
    expect(pos1.qty).toBeCloseTo(0.004, 4);
    expect(pos1.protectedQty).toBeCloseTo(0.004, 4);
    const sl1Id = pos1.slOrderId!;

    // Step 2: Additional fill brings cumulative qty to 0.010 @ 59700 -> MUST place SL#2 (0.010) BEFORE canceling SL#1!
    callSequence.length = 0;
    limStatus = 'FILLED';
    await liveEngine.syncOpenOrdersAndPositions(uid, mockScaleFetch);
    const pos2 = (await platformRepo.listLivePositions(uid)).find((p) => p.id === pos1.id)!;
    expect(pos2.entryPrice).toBeCloseTo(59700, 1);
    expect(pos2.remainingQty).toBeCloseTo(0.01, 4);
    expect(pos2.protectedQty).toBeCloseTo(0.01, 4);
    expect(pos2.protectionStatus).toBe('ACTIVE_PROTECTED');
    expect(pos2.slOrderId).not.toBe(sl1Id);

    const idxNewSl = callSequence.findIndex((s) => s.startsWith('PLACE_SL_OK') && s.endsWith(':0.01'));
    const idxCancelOld = callSequence.indexOf(`CANCEL:${sl1Id}`);
    expect(idxNewSl).toBeGreaterThanOrEqual(0);
    expect(idxCancelOld).toBeGreaterThan(idxNewSl);

    // Step 3: If new SL upgrade FAILS on additional fill -> MUST NOT cancel old SL before fail-safe & cancels pending entry order!
    callSequence.length = 0;
    failSecondSl = true;
    await platformRepo.saveLiveOrder({
      id: 'lord-scale-fail',
      userId: uid,
      connectionId: conn.id,
      exchange: 'binance',
      marketType: 'futures',
      symbol: 'BTCUSDT',
      clientOrderId: 'scale-lim-2',
      exchangeOrderId: '4441',
      side: 'BUY',
      orderType: 'LIMIT',
      purpose: 'ENTRY',
      status: 'NEW',
      price: 60000,
      qty: 0.01,
      executedQty: 0.004,
      feeUsdt: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      meta: { stopLoss: 58800, leverage: 5 },
    });
    await platformRepo.saveLivePosition({
      ...pos2,
      id: 'lpos-scale-fail',
      qty: 0.004,
      remainingQty: 0.004,
      protectedQty: 0.004,
      slOrderId: 'sl-existing-keep',
      meta: { entryOrderId: 'lord-scale-fail' },
    });
    limStatus = 'PARTIALLY_FILLED';
    // simulate 0.008 filled while entry order still PARTIALLY_FILLED -> new SL rejected
    const mockFailUpgradeFetch: HttpFetchLike = async (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/order') && init?.method === 'GET') {
        return new Response(JSON.stringify({ orderId: '4441', clientOrderId: 'scale-lim-2', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', status: 'PARTIALLY_FILLED', origQty: '0.010', executedQty: '0.008', avgPrice: '59800' }), { status: 200 });
      }
      return mockScaleFetch(url, init);
    };
    await liveEngine.syncOpenOrdersAndPositions(uid, mockFailUpgradeFetch);
    // Old SL was NOT canceled prior to placement failure; pending entry order 4441 WAS canceled before emergency close
    const idxSlFail = callSequence.findIndex((s) => s.startsWith('PLACE_SL_FAIL'));
    const idxEntryCancel = callSequence.indexOf('CANCEL:4441');
    expect(idxSlFail).toBeGreaterThanOrEqual(0);
    expect(idxEntryCancel).toBeGreaterThan(idxSlFail);
  });

  test('4. Full Binance vs MEXC Data Isolation + MEXC Testnet public market feed / blocked private writes', async () => {
    let binanceHits = 0;
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: any) => {
        const u = String(input);
        if (u.includes('binance.com') || u.includes('binance.vision')) {
          binanceHits++;
          return new Response('Should never hit Binance for MEXC!', { status: 500 });
        }
        if (u.includes('contract.mexc.com/api/v1/contract/detail')) {
          return new Response(JSON.stringify({ success: true, code: 0, data: { symbol: 'ETH_USDT', priceUnit: 0.01, volUnit: 1, minVol: 1, maxVol: 10000, contractSize: 0.01, maxLeverage: 50 } }), { status: 200 });
        }
        if (u.includes('contract.mexc.com/api/v1/contract/kline/')) {
          const bars = 120;
          const base = Math.floor(Date.now() / 1000) - bars * 900;
          const time = Array.from({ length: bars }, (_, i) => base + i * 900);
          const close = Array.from({ length: bars }, (_, i) => 3100 + i * 2);
          return new Response(
            JSON.stringify({
              success: true,
              code: 0,
              data: {
                time,
                open: close.map((c) => c - 1),
                high: close.map((c) => c + 3),
                low: close.map((c) => c - 3),
                close,
                vol: Array.from({ length: bars }, () => 5000),
                amount: Array.from({ length: bars }, () => 155000),
              },
            }),
            { status: 200 }
          );
        }
        if (u.includes('contract.mexc.com/api/v1/contract/depth/')) {
          return new Response(JSON.stringify({ success: true, code: 0, data: { bids: [[3338, 25]], asks: [[3340, 20]] } }), { status: 200 });
        }
        if (u.includes('contract.mexc.com/api/v1/contract/ticker')) {
          return new Response(JSON.stringify({ success: true, code: 0, data: { symbol: 'ETH_USDT', fairPrice: 3339, lastPrice: 3339, fundingRate: 0.00012, amount24: 48_000_000, timestamp: Date.now() } }), { status: 200 });
        }
        if (u.includes('contract.mexc.com/api/v1/contract/funding_rate/')) {
          return new Response(JSON.stringify({ success: true, code: 0, data: { fundingRate: 0.00012, nextSettleTime: Date.now() + 3600_000 } }), { status: 200 });
        }
        return new Response(JSON.stringify({ success: true, code: 0, data: {} }), { status: 200 });
      }) as any;

      const ctx = await fetchExchangeMarketContext({
        exchange: 'mexc',
        marketType: 'futures',
        isTestnet: true, // MEXC Testnet allows public market feeds cleanly!
        symbol: 'ETHUSDT',
        tfList: ['15m', '1h', '4h', '1d'],
        htfTf: '1d',
      });

      expect(binanceHits).toBe(0);
      expect(ctx.ok).toBe(true);
      expect(ctx.priceSource).toContain('mexc:futures:read-only-public-feed');
      expect(ctx.lastPrice).toBeCloseTo(3339, 1);
      expect(ctx.candlesMap['15m']?.length).toBe(120);
      expect(ctx.deriv.funding).toBeCloseTo(0.00012, 6);
      expect(ctx.book?.spreadBps).toBeGreaterThan(0);

      // Private write on MEXC Testnet remains strictly blocked
      const mexcAdapter = new MexcExchangeAdapter('futures');
      const blockedOrder = await mexcAdapter.placeOrder(
        { apiKey: 'MEXC_K', apiSecret: 'MEXC_S', isTestnet: true },
        { symbol: 'ETHUSDT', side: 'BUY', orderType: 'MARKET', qty: 0.1, clientOrderId: 'mx-test-blk' }
      );
      expect(blockedOrder.ok).toBe(false);
      expect(blockedOrder.error).toContain('Testnet');

      // Unknown symbol on MEXC Spot blocked by symbolExists === false
      const spotMissing = new MexcExchangeAdapter('spot', async () =>
        new Response(JSON.stringify({ symbols: [] }), { status: 200 })
      );
      const missingRules = await spotMissing.fetchSymbolRules('NONEXISTENTUSDT');
      expect(missingRules.symbolExists).toBe(false);

      // /api/live-trading execute_live with MEXC returns 400 error if MEXC candle API fails (NEVER falls back to Binance!)
      const mexcUser = 'usr-v9-mexc-api';
      const plans = await platformRepo.listPlans(true);
      const proPlan = plans.find((p) => p.code === 'PRO_30D')!;
      const batch = await generateActivationCodesBatch({ actorUserId: 'admin-v9', planId: proPlan.id, tierType: 'paid', durationDays: 30, count: 1 });
      await activateCodeForUser({ userId: mexcUser, rawCode: batch.created[0].rawCode, deviceId: 'dev-mx' });

      const mxMock: HttpFetchLike = async (url) => {
        const u = String(url);
        if (u.includes('/contract/detail')) return new Response(JSON.stringify({ success: true, code: 0, data: { symbol: 'ETH_USDT', priceUnit: 0.01, volUnit: 1, minVol: 1, maxVol: 1000, contractSize: 0.01 } }), { status: 200 });
        if (u.includes('/account/assets')) return new Response(JSON.stringify({ success: true, code: 0, data: [{ currency: 'USDT', equity: 1500, availableBalance: 1400 }] }), { status: 200 });
        if (u.includes('/open_positions') || u.includes('/open_orders')) return new Response(JSON.stringify({ success: true, code: 0, data: [] }), { status: 200 });
        if (u.includes('/contract/ticker')) return new Response(JSON.stringify({ success: true, code: 0, data: { symbol: 'ETH_USDT', fairPrice: 3339, lastPrice: 3339, timestamp: Date.now() } }), { status: 200 });
        return new Response(JSON.stringify({ success: true, code: 0, data: {} }), { status: 200 });
      };
      const mxConn = await liveEngine.connectAndSaveExchange(
        { userId: mexcUser, exchange: 'mexc', marketType: 'futures', isTestnet: false, apiKey: 'MX_KEY_123456789', apiSecret: 'MX_SEC_123456789', saveOnSuccess: true },
        mxMock
      );
      await liveEngine.switchTradingMode({ userId: mexcUser, targetMode: 'LIVE', connectionId: mxConn.connection!.id, confirmLive: true }, mxMock);

      // Now simulate MEXC candle endpoint failing while Binance stays uncontacted
      globalThis.fetch = (async (input: any) => {
        if (String(input).includes('binance')) binanceHits++;
        return new Response('MEXC candles unavailable', { status: 503 });
      }) as any;
      const tok = signSessionToken(mexcUser, undefined, { role: 'user' });
      const execRes = await liveTradingPost(
        new NextRequest('http://127.0.0.1:3000/api/live-trading', {
          method: 'POST',
          headers: { authorization: `Bearer ${tok}` },
          body: JSON.stringify({ action: 'execute_live', symbol: 'ETHUSDT' }),
        })
      );
      expect(execRes.status).toBe(400);
      expect(binanceHits).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('5. Live Preflight Deep Checks: exchange reachability, stale data, qty mismatch, missing/partial SL & unknown open orders', async () => {
    const uid = 'usr-v9-preflight';
    const { conn } = await setupLiveUser(uid, 'binance', async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/time')) return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      if (u.pathname.endsWith('/fapi/v2/account')) return new Response(JSON.stringify({ canTrade: true, canWithdraw: false, totalWalletBalance: '2000', availableBalance: '1800', assets: [{ asset: 'USDT', walletBalance: '2000', availableBalance: '1800' }] }), { status: 200 });
      if (u.pathname.endsWith('/positionRisk') || u.pathname.endsWith('/openOrders') || u.pathname.endsWith('/openAlgoOrders')) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const access = await getUserAccessState(uid);
    const liveCfg = await platformRepo.getLiveSettings(uid);
    const snap = await platformRepo.getLiveSnapshot(uid, conn.id);

    // Case 5a: Unknown open order on exchange -> blocker
    const rUnknown = verifyLiveSwitchPreFlight({
      access,
      liveSettings: { ...liveCfg, tradingMode: 'PAPER', liveEmergencyStopped: false },
      connection: conn,
      snapshot: snap,
      livePositions: [],
      exchangeSyncData: {
        checked: true,
        exchangeReachable: true,
        exchangePositions: [],
        exchangeOpenOrders: [
          { symbol: 'SOLUSDT', exchangeSymbol: 'SOLUSDT', exchangeOrderId: 'unk-999', clientOrderId: 'manual-ext', side: 'BUY', orderType: 'LIMIT', status: 'NEW', price: 150, stopPrice: null, qty: 1, executedQty: 0, avgPrice: null, feeUsdt: 0, rawStatus: 'NEW' },
        ],
        trackedOpenOrders: [],
        marketTickTs: Date.now(),
      },
    });
    expect(rUnknown.ready).toBe(false);
    expect(rUnknown.blockers.some((b) => b.includes('مجهولة'))).toBe(true);

    // Case 5b: Open position with SL order missing on exchange -> blocker
    const activePos = {
      id: 'lpos-pf-1',
      userId: uid,
      connectionId: conn.id,
      exchange: 'binance' as const,
      marketType: 'futures' as const,
      isTestnet: true,
      symbol: 'BTCUSDT',
      side: 'LONG' as const,
      status: 'OPEN' as const,
      qty: 0.02,
      remainingQty: 0.02,
      entryPrice: 60000,
      markPrice: 60000,
      stopLoss: 59000,
      takeProfit: 62000,
      liqPrice: 50000,
      leverage: 5,
      marginUsdt: 240,
      unrealizedPnlUsdt: 0,
      realizedPnlUsdt: 0,
      feesUsdt: 0,
      protectionStatus: 'ACTIVE_PROTECTED' as const,
      protectedQty: 0.02,
      slOrderId: 'sl-pf-1',
      score: 85,
      managedAfterLiveOff: true,
      openedAt: new Date().toISOString(),
    };
    const rMissingSl = verifyLiveSwitchPreFlight({
      access,
      liveSettings: { ...liveCfg, tradingMode: 'PAPER', liveEmergencyStopped: false },
      connection: conn,
      snapshot: snap,
      livePositions: [activePos],
      exchangeSyncData: {
        checked: true,
        exchangeReachable: true,
        exchangePositions: [{ symbol: 'BTCUSDT', exchangeSymbol: 'BTCUSDT', side: 'LONG', qty: 0.02, entryPrice: 60000, markPrice: 60000, unrealizedPnlUsdt: 0, leverage: 5, marginUsdt: 240, liqPrice: 50000 }],
        exchangeOpenOrders: [], // SL sl-pf-1 is NOT actually open on exchange!
        trackedOpenOrders: [],
        marketTickTs: Date.now(),
      },
    });
    expect(rMissingSl.ready).toBe(false);
    expect(rMissingSl.blockers.some((b) => b.includes('وقف الخسارة'))).toBe(true);

    // Case 5c: Valid position + matching SL on exchange (without TP on exchange) -> ready=true with TP warning
    const rValidWithWarn = verifyLiveSwitchPreFlight({
      access,
      liveSettings: { ...liveCfg, tradingMode: 'PAPER', liveEmergencyStopped: false },
      connection: conn,
      snapshot: snap,
      livePositions: [activePos],
      exchangeSyncData: {
        checked: true,
        exchangeReachable: true,
        exchangePositions: [{ symbol: 'BTCUSDT', exchangeSymbol: 'BTCUSDT', side: 'LONG', qty: 0.02, entryPrice: 60000, markPrice: 60000, unrealizedPnlUsdt: 0, leverage: 5, marginUsdt: 240, liqPrice: 50000 }],
        exchangeOpenOrders: [{ symbol: 'BTCUSDT', exchangeSymbol: 'BTCUSDT', exchangeOrderId: 'sl-pf-1', clientOrderId: 'sl-c-1', side: 'SELL', positionSide: 'BOTH', reduceOnly: true, orderType: 'STOP_MARKET', status: 'NEW', price: null, stopPrice: 59000, qty: 0.02, executedQty: 0, avgPrice: null, feeUsdt: 0, rawStatus: 'NEW' }],
        trackedOpenOrders: [],
        marketTickTs: Date.now(),
      },
    });
    expect(rValidWithWarn.ready).toBe(true);
    expect(rValidWithWarn.warnings.some((w) => w.includes('TP'))).toBe(true);
  });

  test('6. Atomic Distributed Lock: Supabase RPC fail-closed on outage, local wx lock, forceNow respected & separate keys', async () => {
    // 6a. Local atomic lock + renew + expired takeover + cleanup
    const k = 'v9-test-lock';
    expect(await repo.acquireWorkerLock(k, 'node-1', 5_000)).toBe(true);
    expect(await repo.acquireWorkerLock(k, 'node-2', 5_000)).toBe(false);
    expect(await repo.renewWorkerLock(k, 'node-2', 5_000)).toBe(false);
    expect(await repo.renewWorkerLock(k, 'node-1', 5_000)).toBe(true);
    await repo.releaseWorkerLock(k, 'node-1');
    expect(await repo.acquireWorkerLock(k, 'node-2', 5_000)).toBe(true);
    await repo.releaseWorkerLock(k, 'node-2');

    // 6b. scanLoop(true) MUST NOT bypass lock when worker-scan is held!
    expect(await repo.acquireWorkerLock('worker-scan', 'external-worker', 20_000)).toBe(true);
    const eng = getBackgroundEngine();
    const skippedScan = await eng.scanLoop(true);
    expect(skippedScan.skipped).toBe(true);
    expect((skippedScan as any).reason).toBe('locked_by_another_worker');
    await repo.releaseWorkerLock('worker-scan', 'external-worker');

    // 6c. Supabase RPC lock + fail-closed on DB outage (no split-brain fallback to local file!)
    const rpcCalls: string[] = [];
    let rpcError = false;
    __setSupabaseAdminForTests({
      rpc: async (fnName: string, args: any) => {
        rpcCalls.push(`${fnName}:${args.p_owner_id}`);
        if (rpcError) return { data: null, error: { message: 'connection refused', code: '08006' } };
        if (fnName === 'cx_acquire_worker_lock') {
          return { data: args.p_owner_id === 'winner', error: null };
        }
        return { data: true, error: null };
      },
    } as any);

    expect(await repo.acquireWorkerLock(k, 'winner', 10_000)).toBe(true);
    expect(await repo.acquireWorkerLock(k, 'loser', 10_000)).toBe(false);
    rpcError = true;
    // CRITICAL: On DB error, MUST fail closed (false), NOT fall back to local lock returning true!
    expect(await repo.acquireWorkerLock(k, 'winner', 10_000)).toBe(false);
    expect(rpcCalls.length).toBeGreaterThanOrEqual(3);
    __setSupabaseAdminForTests(undefined);
  });

  test('7. External Close Reconciliation (Entry/Exit separation, tradeId dedupe, partial close, missing trades) + Vault rotation', async () => {
    const uid = 'usr-v9-ext-recon';
    const openedIso = new Date(Date.now() - 120_000).toISOString();
    let exOpenPos: any[] = [];
    let exTrades: any[] = [];
    const exIncome: any[] = [{ tranId: 'f-ext-1', symbol: 'SOLUSDT', incomeType: 'FUNDING_FEE', income: '-0.25', time: Date.now() - 10_000 }];
    const canceledOrds: string[] = [];

    const mockReconFetch: HttpFetchLike = async (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/time')) return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      if (u.pathname.endsWith('/exchangeInfo')) {
        return new Response(JSON.stringify({ symbols: [{ symbol: 'SOLUSDT', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.01' }, { filterType: 'LOT_SIZE', stepSize: '0.1', minQty: '0.1' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] }] }), { status: 200 });
      }
      if (u.pathname.endsWith('/fapi/v2/account')) {
        return new Response(JSON.stringify({ canTrade: true, canWithdraw: false, totalWalletBalance: '2000', availableBalance: '1900', assets: [{ asset: 'USDT', walletBalance: '2000', availableBalance: '1900' }] }), { status: 200 });
      }
      if (u.pathname.endsWith('/positionRisk')) return new Response(JSON.stringify(exOpenPos), { status: 200 });
      if (u.pathname.endsWith('/openOrders') || u.pathname.endsWith('/openAlgoOrders')) return new Response(JSON.stringify([]), { status: 200 });
      if (u.pathname.endsWith('/userTrades')) return new Response(JSON.stringify(exTrades), { status: 200 });
      if (u.pathname.endsWith('/income')) return new Response(JSON.stringify(exIncome), { status: 200 });
      if (u.pathname.endsWith('/algoOrder') && init?.method === 'POST') {
        return new Response(JSON.stringify({ algoId: 'sl-resized-9', algoStatus: 'NEW', quantity: u.searchParams.get('quantity') }), { status: 200 });
      }
      if (u.pathname.endsWith('/algoOrder') && init?.method === 'DELETE') {
        canceledOrds.push(`algo:${u.searchParams.get('algoId') || ''}`);
        return new Response(JSON.stringify({ algoStatus: 'CANCELED' }), { status: 200 });
      }
      if (u.pathname.endsWith('/order') && init?.method === 'POST') {
        return new Response(JSON.stringify({ orderId: 'sl-resized-9', status: 'NEW', origQty: u.searchParams.get('quantity'), executedQty: '0' }), { status: 200 });
      }
      if (u.pathname.endsWith('/order') && init?.method === 'DELETE') {
        canceledOrds.push(u.searchParams.get('orderId') || '');
        return new Response(JSON.stringify({ status: 'CANCELED' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const { conn } = await setupLiveUser(uid, 'binance', mockReconFetch);

    // Record entry order 555001 so reconciliation knows it's an ENTRY order
    await platformRepo.saveLiveOrder({
      id: 'ord-ent-recon-1',
      userId: uid,
      connectionId: conn.id,
      exchange: 'binance',
      marketType: 'futures',
      symbol: 'SOLUSDT',
      clientOrderId: 'cid-ent-recon',
      exchangeOrderId: '555001',
      side: 'BUY',
      orderType: 'MARKET',
      purpose: 'ENTRY',
      status: 'FILLED',
      qty: 10,
      executedQty: 10,
      avgPrice: 150,
      feeUsdt: 0.6,
      createdAt: openedIso,
      updatedAt: openedIso,
    });

    await platformRepo.saveLivePosition({
      id: 'lpos-recon-1',
      userId: uid,
      connectionId: conn.id,
      exchange: 'binance',
      marketType: 'futures',
      isTestnet: true,
      symbol: 'SOLUSDT',
      side: 'LONG',
      status: 'OPEN',
      qty: 10,
      remainingQty: 10,
      entryPrice: 150,
      markPrice: 155,
      stopLoss: 145,
      takeProfit: 170,
      liqPrice: 120,
      leverage: 5,
      marginUsdt: 300,
      unrealizedPnlUsdt: 50,
      realizedPnlUsdt: 0,
      feesUsdt: 0.6,
      slOrderId: 'sl-recon-orig',
      protectedQty: 10,
      protectionStatus: 'ACTIVE_PROTECTED',
      score: 90,
      managedAfterLiveOff: true,
      openedAt: openedIso,
      meta: { entryOrderId: 'ord-ent-recon-1' },
    });

    // External Partial Close: 4 closed @ 160, 6 remain open; ENTRY fill 555001 is also returned in userTrades and MUST be ignored!
    exOpenPos = [{ symbol: 'SOLUSDT', positionAmt: '6', entryPrice: '150', markPrice: '160', leverage: '5', isolatedMargin: '180', unRealizedProfit: '60' }];
    exTrades = [
      { id: 't-entry-ignore', orderId: '555001', symbol: 'SOLUSDT', side: 'BUY', price: '150', qty: '10', commission: '0.60', commissionAsset: 'USDT', realizedPnl: '0', time: Date.now() - 100_000 },
      { id: 't-exit-p1', orderId: '555099', symbol: 'SOLUSDT', side: 'SELL', price: '160', qty: '4', commission: '0.32', commissionAsset: 'USDT', realizedPnl: '40', time: Date.now() - 20_000 },
    ];
    await liveEngine.syncLiveAccount(uid, conn.id, mockReconFetch);
    const afterPart = (await platformRepo.listLivePositions(uid)).find((p) => p.id === 'lpos-recon-1')!;
    expect(afterPart.status).toBe('PARTIALLY_CLOSED');
    expect(afterPart.remainingQty).toBeCloseTo(6, 4);
    expect(afterPart.realizedPnlUsdt).toBeCloseTo(40 - 0.32 - 0.25, 4); // entry PnL/fee NOT double-counted!
    expect(afterPart.feesUsdt).toBeCloseTo(0.92, 4);
    expect(afterPart.fundingFeesUsdt).toBeCloseTo(0.25, 4);
    expect(afterPart.slOrderId).toBe('algo:sl-resized-9');

    // External Full Close of remaining 6 via two fills (162 & 164), PLUS duplicate t-exit-p1 in exchange response (must dedupe!)
    exOpenPos = [];
    exTrades.push(
      { id: 't-exit-p2', orderId: '555100', symbol: 'SOLUSDT', side: 'SELL', price: '162', qty: '3', commission: '0.24', commissionAsset: 'USDT', realizedPnl: '36', time: Date.now() - 5_000 },
      { id: 't-exit-p3', orderId: '555100', symbol: 'SOLUSDT', side: 'SELL', price: '164', qty: '3', commission: '0.24', commissionAsset: 'USDT', realizedPnl: '42', time: Date.now() - 4_000 }
    );
    await liveEngine.syncLiveAccount(uid, conn.id, mockReconFetch);
    const afterFull = (await platformRepo.listLivePositions(uid)).find((p) => p.id === 'lpos-recon-1')!;
    expect(afterFull.status).toBe('CLOSED');
    expect(afterFull.remainingQty).toBe(0);
    expect(afterFull.markPrice).toBeCloseTo(163, 2); // Weighted avg of 3@162 + 3@164
    expect(afterFull.reconciliationStatus).toBe('SYNCED');
    expect(afterFull.feesUsdt).toBeCloseTo(1.4, 4); // 0.60 + 0.32 + 0.24 + 0.24
    expect(afterFull.fundingFeesUsdt).toBeCloseTo(0.25, 4); // funding NOT double-counted!
    expect(canceledOrds.includes('algo:sl-resized-9')).toBe(true);

    // Crypto Vault production guard & key rotation verification
    const prevNodeEnv = process.env.NODE_ENV;
    const prevVaultKey = process.env.EXCHANGE_SECRETS_KEY;
    const prevVaultVer = process.env.EXCHANGE_SECRETS_KEY_VERSION;
    const prevPrevKey = process.env.EXCHANGE_SECRETS_PREVIOUS_KEY;
    try {
      (process.env as any).NODE_ENV = 'production';
      delete process.env.EXCHANGE_SECRETS_KEY;
      resetVaultCacheForTests();
      expect(() => assertVaultReady()).toThrow('EXCHANGE_SECRETS_KEY');

      process.env.EXCHANGE_SECRETS_KEY = 'old-master-vault-key-32-bytes-minimum-len';
      process.env.EXCHANGE_SECRETS_KEY_VERSION = '1';
      delete process.env.EXCHANGE_SECRETS_PREVIOUS_KEY;
      resetVaultCacheForTests();
      const oldCipher = encryptSecret('MY_BINANCE_SECRET_999');
      expect(oldCipher.startsWith('v1:')).toBe(true);

      // Rotate key to v2 while keeping v1 in EXCHANGE_SECRETS_PREVIOUS_KEY
      process.env.EXCHANGE_SECRETS_KEY = 'new-rotated-vault-key-32-bytes-min-length';
      process.env.EXCHANGE_SECRETS_KEY_VERSION = '2';
      process.env.EXCHANGE_SECRETS_PREVIOUS_KEY = 'old-master-vault-key-32-bytes-minimum-len';
      resetVaultCacheForTests();
      expect(decryptSecret(oldCipher)).toBe('MY_BINANCE_SECRET_999');
      expect(needsKeyRotationReencrypt(oldCipher)).toBe(true);
      const newCipher = reEncryptSecret(oldCipher);
      expect(newCipher.startsWith('v2:k2:')).toBe(true);
      expect(decryptSecret(newCipher)).toBe('MY_BINANCE_SECRET_999');
      expect(needsKeyRotationReencrypt(newCipher)).toBe(false);
    } finally {
      (process.env as any).NODE_ENV = prevNodeEnv;
      if (prevVaultKey !== undefined) process.env.EXCHANGE_SECRETS_KEY = prevVaultKey;
      else delete process.env.EXCHANGE_SECRETS_KEY;
      if (prevVaultVer !== undefined) process.env.EXCHANGE_SECRETS_KEY_VERSION = prevVaultVer;
      else delete process.env.EXCHANGE_SECRETS_KEY_VERSION;
      if (prevPrevKey !== undefined) process.env.EXCHANGE_SECRETS_PREVIOUS_KEY = prevPrevKey;
      else delete process.env.EXCHANGE_SECRETS_PREVIOUS_KEY;
      resetVaultCacheForTests();
    }
  });
});
