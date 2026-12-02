import readline from 'readline';
import type { SignalEvaluation } from '../../shared/cx-engine/types';
import type { HttpFetchLike } from '../../backend/server/exchange-adapter';
import { liveEngine } from '../../backend/server/live-engine';
import { __resetPlatformSupabaseCacheForTests } from '../../backend/server/platform-repo';
import { repo, type WorkerLockLease } from '../../backend/server/repository';

const workerLabel = process.env.WORKER_LABEL || `proc-${process.pid}`;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';

function makeSignalEval(entry = 60000): SignalEvaluation {
  const now = Date.now();
  return {
    i: 100,
    t: now - 60_000,
    tClose: now - 5_000,
    price: entry,
    atr: entry * 0.01,
    atrp: 0.01,
    dir: 1,
    net: 0.8,
    score: 90,
    rawScore: 90,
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

let exchangePlacedOrders: Array<{ clientOrderId: string; orderType: string; side: string; qty: string }> = [];

function makeChildBinanceFetch(origFetch: typeof globalThis.fetch): HttpFetchLike {
  return async (input: string, init?: RequestInit) => {
    const uStr = String(input);
    if (supabaseUrl && uStr.startsWith(supabaseUrl)) {
      return origFetch(input, init);
    }
    const u = new URL(uStr);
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
      return new Response(
        JSON.stringify({
          symbol: 'BTCUSDT',
          markPrice: '60000',
          indexPrice: '59990',
          lastFundingRate: '0.0001',
          nextFundingTime: Date.now() + 3600_000,
          time: Date.now(),
        }),
        { status: 200 }
      );
    }
    if (u.pathname.endsWith('/openOrders') || u.pathname.endsWith('/openAlgoOrders')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.pathname.endsWith('/algoOrder') && init?.method === 'POST') {
      const cid = u.searchParams.get('clientAlgoId') || '';
      const orderType = u.searchParams.get('type') || '';
      const side = u.searchParams.get('side') || '';
      const qty = u.searchParams.get('quantity') || '0';
      exchangePlacedOrders.push({ clientOrderId: cid, orderType, side, qty });
      return new Response(
        JSON.stringify({
          algoId: `${process.pid}${exchangePlacedOrders.length}`,
          clientAlgoId: cid,
          symbol: u.searchParams.get('symbol') || 'BTCUSDT',
          side,
          orderType,
          algoStatus: 'NEW',
          quantity: qty,
          triggerPrice: u.searchParams.get('triggerPrice') || '0',
        }),
        { status: 200 }
      );
    }
    if (u.pathname.endsWith('/algoOrder') && init?.method === 'DELETE') {
      return new Response(JSON.stringify({ algoStatus: 'CANCELED' }), { status: 200 });
    }
    if (u.pathname.endsWith('/order') && init?.method === 'POST') {
      const cid = u.searchParams.get('newClientOrderId') || '';
      const orderType = u.searchParams.get('type') || '';
      const side = u.searchParams.get('side') || '';
      const qty = u.searchParams.get('quantity') || '0';
      exchangePlacedOrders.push({ clientOrderId: cid, orderType, side, qty });
      const isSl = orderType === 'STOP_MARKET' || orderType === 'TAKE_PROFIT_MARKET';
      return new Response(
        JSON.stringify({
          orderId: `${isSl ? 'sl' : 'ex'}-${process.pid}-${exchangePlacedOrders.length}`,
          clientOrderId: cid,
          status: isSl ? 'NEW' : 'FILLED',
          origQty: qty,
          executedQty: isSl ? '0' : qty,
          avgPrice: isSl ? '0' : '60000',
        }),
        { status: 200 }
      );
    }
    if (u.pathname.endsWith('/leverage')) {
      return new Response(JSON.stringify({ leverage: 5 }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
}

let lastLease: WorkerLockLease | null = null;
const origGlobalFetch = globalThis.fetch;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req: any;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const { id, cmd, payload } = req;
  const reply = (res: any) => {
    process.stdout.write(`${JSON.stringify({ id, pid: process.pid, workerLabel, ...res })}\n`);
  };

  try {
    if (cmd === 'ping') {
      reply({
        ok: true,
        pid: process.pid,
        supabaseConfigured: repo.isSupabaseConfigured(),
        distributedLockRequired: repo.isDistributedLockRequired(),
      });
      return;
    }

    if (cmd === 'acquire') {
      if (payload?.atMs && Date.now() < payload.atMs) {
        await new Promise((r) => setTimeout(r, payload.atMs - Date.now()));
      }
      const lease = await repo.acquireWorkerLease(
        payload.lockKey,
        payload.workerId || workerLabel,
        payload.ttlMs ?? 500
      );
      if (lease) lastLease = lease;
      reply({ ok: Boolean(lease), lease });
      return;
    }

    if (cmd === 'renew') {
      const target = payload?.lease || lastLease;
      const ok = target
        ? await repo.renewWorkerLock(target.lockKey, target.ownerId, payload.ttlMs ?? 500, target.fencingToken)
        : false;
      reply({ ok });
      return;
    }

    if (cmd === 'verify') {
      const target = payload?.lease || lastLease;
      const ok = target
        ? await repo.verifyWorkerLease(target.lockKey, target.ownerId, target.fencingToken)
        : false;
      reply({ ok });
      return;
    }

    if (cmd === 'release') {
      const target = payload?.lease || lastLease;
      const ok = target
        ? await repo.releaseWorkerLock(target.lockKey, target.ownerId, target.fencingToken)
        : false;
      reply({ ok });
      return;
    }

    if (cmd === 'executeLiveSignal') {
      __resetPlatformSupabaseCacheForTests();
      const customFetch = makeChildBinanceFetch(origGlobalFetch);
      if (payload?.atMs && Date.now() < payload.atMs) {
        await new Promise((r) => setTimeout(r, payload.atMs - Date.now()));
      }
      const countBefore = exchangePlacedOrders.length;
      const res = await liveEngine.executeLiveSignal(
        {
          userId: payload.userId,
          symbol: payload.symbol || 'BTCUSDT',
          evaluation: makeSignalEval(60000),
          markPrice: 60000,
          feedTs: Date.now(),
          priceSource: 'binance:futures',
          vol24h: 500_000_000,
          spreadBps: 1.5,
          clientOrderId: payload.clientOrderId,
          source: payload.source || 'AUTO',
          workerLease: payload.workerLease ?? (lastLease ? {
            lockKey: lastLease.lockKey,
            ownerId: lastLease.ownerId,
            fencingToken: lastLease.fencingToken,
          } : undefined),
        },
        customFetch
      );
      const newOrders = exchangePlacedOrders.slice(countBefore);
      reply({ ok: res.ok, reason: res.reason, newOrders, totalExchangeOrders: exchangePlacedOrders.length });
      return;
    }

    if (cmd === 'quit') {
      reply({ ok: true });
      process.exit(0);
    }

    reply({ ok: false, error: `Unknown command: ${cmd}` });
  } catch (err: any) {
    reply({ ok: false, error: String(err?.message || err) });
  }
});
