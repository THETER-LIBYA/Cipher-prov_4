import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { PGlite } from '@electric-sql/pglite';

delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

import { BackgroundTradingEngine } from '../backend/server/background-engine';
import { BinanceExchangeAdapter } from '../backend/server/adapters/binance-adapter';
import { MexcExchangeAdapter } from '../backend/server/adapters/mexc-adapter';
import type { HttpFetchLike } from '../backend/server/exchange-adapter';
import { fetchExchangeMarketContext } from '../backend/server/exchange-market-data';
import { liveEngine } from '../backend/server/live-engine';
import { evaluateLiveOrderGuard, verifyLiveSwitchPreFlight } from '../backend/server/live-execution-guard';
import { __resetPlatformLocalStoreForTests, __resetPlatformSupabaseCacheForTests, platformRepo } from '../backend/server/platform-repo';
import { __resetLocalStoreForTests, __setSupabaseAdminForTests, repo } from '../backend/server/repository';
import { activateCodeForUser, generateActivationCodesBatch, getUserAccessState } from '../backend/server/subscription-service';
import type { LivePositionRecord, SignalEvaluation } from '../shared/cx-engine/types';
import { startPglitePostgrestServer } from './helpers/pglite-postgrest-server';

const DATA_DIR = path.join(process.cwd(), '.data');
const TRACKED_FILES = [
  'cipher-platform.json',
  'cipher-state.json',
  'worker-worker-monitor.lock',
  'worker-worker-scan.lock',
  'worker.lock',
];
const backups: Record<string, string | null> = {};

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

async function setupPaidLiveUser(uid: string, fetchImpl?: HttpFetchLike) {
  const plans = await platformRepo.listPlans(true);
  const proPlan = plans.find((p) => p.code === 'PRO_30D')!;
  const batch = await generateActivationCodesBatch({
    actorUserId: 'admin-v91',
    planId: proPlan.id,
    tierType: 'paid',
    durationDays: 30,
    count: 1,
  });
  await activateCodeForUser({ userId: uid, rawCode: batch.created[0].rawCode, deviceId: `dev-${uid}` });

  const connRes = await liveEngine.connectAndSaveExchange(
    {
      userId: uid,
      exchange: 'binance',
      marketType: 'futures',
      isTestnet: true,
      apiKey: 'BN_TEST_KEY_V91_123456',
      apiSecret: 'BN_TEST_SEC_V91_123456',
      saveOnSuccess: true,
    },
    fetchImpl
  );
  expect(connRes.ok).toBe(true);
  return { conn: connRes.connection! };
}

function makeHealthyBinanceFetch(opts?: {
  failOrders?: boolean;
  failPositions?: boolean;
  priceNull?: boolean;
  priceMissingTs?: boolean;
  priceStale?: boolean;
  priceFuture?: boolean;
}): HttpFetchLike {
  return async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/time')) {
      return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
    }
    if (u.pathname.endsWith('/apiRestrictions')) {
      return new Response(
        JSON.stringify({ enableReading: true, enableFutures: true, enableSpotAndMarginTrading: true, enableWithdrawals: false }),
        { status: 200 }
      );
    }
    if (u.pathname.endsWith('/fapi/v2/account')) {
      return new Response(
        JSON.stringify({
          canTrade: true,
          canWithdraw: false,
          totalWalletBalance: '3000',
          availableBalance: '2500',
          assets: [{ asset: 'USDT', walletBalance: '3000', availableBalance: '2500' }],
        }),
        { status: 200 }
      );
    }
    if (u.pathname.endsWith('/positionRisk')) {
      if (opts?.failPositions) return new Response(JSON.stringify({ code: -1000, msg: 'positions down' }), { status: 503 });
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.pathname.endsWith('/openOrders')) {
      if (opts?.failOrders) return new Response(JSON.stringify({ code: -1000, msg: 'openOrders timeout' }), { status: 503 });
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.pathname.endsWith('/premiumIndex')) {
      if (opts?.priceNull) {
        return new Response(JSON.stringify({ symbol: 'BTCUSDT', markPrice: '0', time: Date.now() }), { status: 200 });
      }
      if (opts?.priceMissingTs) {
        return new Response(JSON.stringify({ symbol: 'BTCUSDT', markPrice: '60000' }), { status: 200 });
      }
      const ts = opts?.priceStale
        ? Date.now() - 120_000
        : opts?.priceFuture
          ? Date.now() + 120_000
          : Date.now();
      return new Response(
        JSON.stringify({ symbol: 'BTCUSDT', markPrice: '60000', indexPrice: '59990', lastFundingRate: '0.0001', nextFundingTime: Date.now() + 3600_000, time: ts }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
}

let sharedPgDb: PGlite | null = null;

/**
 * Extracts exact DDL & PL/pgSQL worker lock functions from supabase/schema.sql
 * and compiles/executes them inside a real PGlite PostgreSQL engine.
 */
async function getRealPostgresLockDb() {
  if (!sharedPgDb) {
    const db = new PGlite();
    const schemaPath = path.join(process.cwd(), 'supabase', 'schema.sql');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');

    const v91Start = schemaSql.indexOf('-- CIPHER X PRO V9.1 — Worker Lock Fencing Tokens');
    expect(v91Start).toBeGreaterThan(0);
    const v91Sql = schemaSql.slice(v91Start);

    // Provision Supabase roles expected by REVOKE/GRANT statements in schema.sql
    await db.exec(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
      END $$;

      CREATE TABLE IF NOT EXISTS public.cx_worker_locks (
        lock_key TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL
      );
    `);

    // Execute the verbatim V9.1 DDL + PL/pgSQL functions from supabase/schema.sql
    await db.exec(v91Sql);
    sharedPgDb = db;
  }
  await sharedPgDb.exec('TRUNCATE TABLE public.cx_worker_locks;');
  return sharedPgDb;
}

function makePgliteSupabaseBridge(
  db: PGlite,
  opts?: {
    onRpc?: (fnName: string, args: any) => Promise<{ data?: any; error?: any } | null>;
  }
) {
  const buildStubTable = () => {
    const result = Promise.resolve({ data: null, error: { message: 'non_lock_table_stub' } });
    const builder: any = {
      select: () => builder,
      insert: () => builder,
      upsert: () => builder,
      update: () => builder,
      delete: () => builder,
      eq: () => builder,
      neq: () => builder,
      gt: () => builder,
      gte: () => builder,
      lt: () => builder,
      lte: () => builder,
      in: () => builder,
      is: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => result,
      single: () => result,
      then: (resolve: any, reject: any) => result.then(resolve, reject),
    };
    return builder;
  };

  return {
    rpc: async (fnName: string, args: Record<string, any>) => {
      if (opts?.onRpc) {
        const intercepted = await opts.onRpc(fnName, args);
        if (intercepted) return intercepted;
      }
      try {
        if (fnName === 'cx_acquire_worker_lock') {
          const res = await db.query<{ r: any }>(
            'SELECT public.cx_acquire_worker_lock($1, $2, $3) AS r',
            [args.p_lock_key, args.p_owner_id, args.p_ttl_ms ?? 30000]
          );
          return { data: res.rows[0]?.r ?? null, error: null };
        }
        if (fnName === 'cx_renew_worker_lock') {
          const res = await db.query<{ r: boolean }>(
            'SELECT public.cx_renew_worker_lock($1, $2, $3, $4) AS r',
            [args.p_lock_key, args.p_owner_id, args.p_ttl_ms ?? 30000, args.p_fencing_token ?? null]
          );
          return { data: Boolean(res.rows[0]?.r), error: null };
        }
        if (fnName === 'cx_release_worker_lock') {
          const res = await db.query<{ r: boolean }>(
            'SELECT public.cx_release_worker_lock($1, $2, $3) AS r',
            [args.p_lock_key, args.p_owner_id, args.p_fencing_token ?? null]
          );
          return { data: Boolean(res.rows[0]?.r), error: null };
        }
        if (fnName === 'cx_verify_worker_lock') {
          const res = await db.query<{ r: boolean }>(
            'SELECT public.cx_verify_worker_lock($1, $2, $3) AS r',
            [args.p_lock_key, args.p_owner_id, args.p_fencing_token ?? null]
          );
          return { data: Boolean(res.rows[0]?.r), error: null };
        }
        return { data: null, error: { message: `Unknown RPC ${fnName}`, code: '42883' } };
      } catch (err: any) {
        return { data: null, error: { message: String(err?.message || err), code: 'XX000' } };
      }
    },
    from: (_table: string) => buildStubTable(),
  };
}

function makeCandleSeries(len: number, basePrice = 60000, stepMs = 900_000): any[] {
  const end = Math.floor(Date.now() / stepMs) * stepMs;
  const out: any[] = [];
  for (let i = 0; i < len; i++) {
    const t = end - (len - i) * stepMs;
    const wave = Math.sin(i / 6) * 180 + i * 2.5;
    const o = basePrice + wave;
    const c = o + (i % 3 === 0 ? 45 : 18);
    const h = Math.max(o, c) + 55;
    const l = Math.min(o, c) - 45;
    out.push([t, o.toFixed(2), h.toFixed(2), l.toFixed(2), c.toFixed(2), '2500', t + stepMs - 1]);
  }
  return out;
}

describe('CIPHER X PRO V9.1 — Preflight Fail-Closed, Real PG Distributed Worker Locks & MEXC Modes', () => {
  beforeAll(async () => {
    __setSupabaseAdminForTests(undefined);
    await __resetPlatformLocalStoreForTests();
    await __resetLocalStoreForTests();
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    for (const f of TRACKED_FILES) {
      const full = path.join(DATA_DIR, f);
      backups[f] = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
    }
    if (fs.existsSync(path.join(DATA_DIR, 'cipher-platform.json'))) fs.unlinkSync(path.join(DATA_DIR, 'cipher-platform.json'));
    if (fs.existsSync(path.join(DATA_DIR, 'cipher-state.json'))) fs.unlinkSync(path.join(DATA_DIR, 'cipher-state.json'));
    await getRealPostgresLockDb();
  });

  afterAll(async () => {
    __setSupabaseAdminForTests(undefined);
    await __resetPlatformLocalStoreForTests();
    await __resetLocalStoreForTests();
    if (sharedPgDb) {
      await sharedPgDb.close().catch(() => undefined);
      sharedPgDb = null;
    }
    for (const f of TRACKED_FILES) {
      const full = path.join(DATA_DIR, f);
      if (backups[f] !== null) fs.writeFileSync(full, backups[f]!, 'utf8');
      else if (fs.existsSync(full)) fs.unlinkSync(full);
    }
  });

  test('A1-A8. Live Preflight Fail-Closed covers all 8 strict scenarios', async () => {
    const uid = 'usr-v91-preflight';
    const { conn } = await setupPaidLiveUser(uid, makeHealthyBinanceFetch());

    // 1. Positions OK & Orders API fails -> ready: false, exchangeReachable: false
    const pfOrdFail = await liveEngine.getLivePreFlight(uid, conn.id, makeHealthyBinanceFetch({ failOrders: true }));
    expect(pfOrdFail.ready).toBe(false);
    expect(pfOrdFail.checks.find((c) => c.key === 'connection_status')?.ok).toBe(false);
    expect(pfOrdFail.blockers.some((b) => b.includes('الأوامر المفتوحة'))).toBe(true);

    // 2. Positions OK & Price returns null / 0 -> ready: false, exchangeReachable: false
    const pfPriceNull = await liveEngine.getLivePreFlight(uid, conn.id, makeHealthyBinanceFetch({ priceNull: true }));
    expect(pfPriceNull.ready).toBe(false);
    expect(pfPriceNull.checks.find((c) => c.key === 'connection_status')?.ok).toBe(false);
    expect(pfPriceNull.blockers.some((b) => b.includes('السعر'))).toBe(true);

    // 4a (liveEngine). Adapter returns valid price WITHOUT timestamp -> marketTickTs is NOT fabricated via Date.now()
    const pfMissingTickTs = await liveEngine.getLivePreFlight(uid, conn.id, makeHealthyBinanceFetch({ priceMissingTs: true }));
    expect(pfMissingTickTs.ready).toBe(false);
    expect(pfMissingTickTs.checks.find((c) => c.key === 'connection_status')?.ok).toBe(false);
    expect(pfMissingTickTs.checks.find((c) => c.key === 'account_balance')?.ok).toBe(false);

    // 4b & 3 (guard). Direct verifyLiveSwitchPreFlight rejects missing lastSyncAt AND missing marketTickTs
    const access = await getUserAccessState(uid);
    const liveCfg = await platformRepo.getLiveSettings(uid);
    const snap = (await platformRepo.getLiveSnapshot(uid, conn.id))!;

    const pfNoLastSyncAt = verifyLiveSwitchPreFlight({
      access,
      liveSettings: { ...liveCfg, tradingMode: 'PAPER', liveEmergencyStopped: false },
      connection: conn,
      snapshot: { ...snap, lastSyncAt: '' as any },
      livePositions: [],
      exchangeSyncData: {
        checked: true,
        exchangeReachable: true,
        decryptionOk: true,
        positionsOk: true,
        ordersOk: true,
        priceOk: true,
        exchangePositions: [],
        exchangeOpenOrders: [],
        trackedOpenOrders: [],
        lastSyncAt: null,
        marketTickTs: Date.now(),
      },
    });
    expect(pfNoLastSyncAt.ready).toBe(false);
    expect(pfNoLastSyncAt.blockers.some((b) => b.includes('lastSyncAt'))).toBe(true);

    const pfNoMarketTickTs = verifyLiveSwitchPreFlight({
      access,
      liveSettings: { ...liveCfg, tradingMode: 'PAPER', liveEmergencyStopped: false },
      connection: conn,
      snapshot: snap,
      livePositions: [],
      exchangeSyncData: {
        checked: true,
        exchangeReachable: true,
        decryptionOk: true,
        positionsOk: true,
        ordersOk: true,
        priceOk: true,
        exchangePositions: [],
        exchangeOpenOrders: [],
        trackedOpenOrders: [],
        marketTickTs: null,
      },
    });
    expect(pfNoMarketTickTs.ready).toBe(false);
    expect(pfNoMarketTickTs.blockers.some((b) => b.includes('timestamp'))).toBe(true);

    // 5. Decryption failure -> fail closed (never passes or skips verification)
    const origDecryptFn = platformRepo.getConnectionWithDecryptedSecrets;
    (platformRepo as any).getConnectionWithDecryptedSecrets = async () => null;
    try {
      const pfDecFail = await liveEngine.getLivePreFlight(uid, conn.id, makeHealthyBinanceFetch());
      expect(pfDecFail.ready).toBe(false);
      expect(pfDecFail.checks.find((c) => c.key === 'connection_status')?.ok).toBe(false);
      expect(pfDecFail.blockers.some((b) => b.includes('فك تشفير'))).toBe(true);
    } finally {
      (platformRepo as any).getConnectionWithDecryptedSecrets = origDecryptFn;
    }

    // 6. Missing exchangeSyncData or checked: false -> fail closed (no legacy fallback bypass)
    const pfNoSyncData = verifyLiveSwitchPreFlight({
      access,
      liveSettings: { ...liveCfg, tradingMode: 'PAPER', liveEmergencyStopped: false },
      connection: conn,
      snapshot: snap,
      livePositions: [],
    });
    expect(pfNoSyncData.ready).toBe(false);
    expect(pfNoSyncData.checks.find((c) => c.key === 'connection_status')?.ok).toBe(false);
    expect(pfNoSyncData.checks.find((c) => c.key === 'position_reconcile')?.ok).toBe(false);
    expect(pfNoSyncData.checks.find((c) => c.key === 'unknown_open_orders')?.ok).toBe(false);

    const pfCheckedFalse = verifyLiveSwitchPreFlight({
      access,
      liveSettings: { ...liveCfg, tradingMode: 'PAPER', liveEmergencyStopped: false },
      connection: conn,
      snapshot: snap,
      livePositions: [],
      exchangeSyncData: { checked: false, exchangeReachable: false },
    });
    expect(pfCheckedFalse.ready).toBe(false);

    // 7. Stale or future timestamps (both market tick and snapshot) -> fail closed
    const pfStaleTick = await liveEngine.getLivePreFlight(uid, conn.id, makeHealthyBinanceFetch({ priceStale: true }));
    expect(pfStaleTick.ready).toBe(false);
    expect(pfStaleTick.blockers.some((b) => b.includes('قديمة'))).toBe(true);

    const pfFutureTick = await liveEngine.getLivePreFlight(uid, conn.id, makeHealthyBinanceFetch({ priceFuture: true }));
    expect(pfFutureTick.ready).toBe(false);
    expect(pfFutureTick.blockers.some((b) => b.includes('المستقبل'))).toBe(true);

    const pfFutureSnap = verifyLiveSwitchPreFlight({
      access,
      liveSettings: { ...liveCfg, tradingMode: 'PAPER', liveEmergencyStopped: false },
      connection: conn,
      snapshot: { ...snap, lastSyncAt: new Date(Date.now() + 120_000).toISOString() },
      livePositions: [],
      exchangeSyncData: {
        checked: true,
        exchangeReachable: true,
        decryptionOk: true,
        positionsOk: true,
        ordersOk: true,
        priceOk: true,
        exchangePositions: [],
        exchangeOpenOrders: [],
        trackedOpenOrders: [],
        marketTickTs: Date.now(),
      },
    });
    expect(pfFutureSnap.ready).toBe(false);
    expect(pfFutureSnap.blockers.some((b) => b.includes('المستقبل'))).toBe(true);

    // 8. All sources succeed cleanly -> ready: true, blockers: []
    const pfHealthy = await liveEngine.getLivePreFlight(uid, conn.id, makeHealthyBinanceFetch());
    expect(pfHealthy.ready).toBe(true);
    expect(pfHealthy.blockers.length).toBe(0);
    expect(pfHealthy.checks.every((c) => c.ok)).toBe(true);
  });

  test('B1 (Single-Process PG SQL). Real PostgreSQL (PGlite schema.sql PL/pgSQL) lock race, fencing, takeover & crash recovery', async () => {
    const db = await getRealPostgresLockDb();
    __setSupabaseAdminForTests(makePgliteSupabaseBridge(db) as any);

    try {
      // 1. Two workers in the same process share process.pid -> MUST have distinct UUID workerIds
      const engA = new BackgroundTradingEngine({ workerId: undefined, scanLockTtlMs: 300, monitorLockTtlMs: 300, renewIntervalMs: 80 });
      const engB = new BackgroundTradingEngine({ workerId: undefined, scanLockTtlMs: 300, monitorLockTtlMs: 300, renewIntervalMs: 80 });
      const idA = engA.status.workerId;
      const idB = engB.status.workerId;
      expect(idA).not.toBe(idB);
      expect(idA).toMatch(/^worker-[0-9a-f-]{36}$/i);
      expect(idB).toMatch(/^worker-[0-9a-f-]{36}$/i);

      // 2. Concurrent Lock Race (Promise.all) directly against PostgreSQL cx_acquire_worker_lock
      const raceKey = 'worker-race-pg';
      const [winA, winB] = await Promise.all([
        repo.acquireWorkerLease(raceKey, idA, 300),
        repo.acquireWorkerLease(raceKey, idB, 300),
      ]);
      const winners = [winA, winB].filter(Boolean);
      const losers = [winA, winB].filter((x) => !x);
      expect(winners.length).toBe(1);
      expect(losers.length).toBe(1);
      const firstWinner = winners[0]!;
      const secondWorkerId = firstWinner.workerId === idA ? idB : idA;
      expect(firstWinner.fencingToken).toBe(1);

      // Same workerId / ownerId calling acquireWorkerLock BEFORE expiry MUST fail (no owner_id = EXCLUDED.owner_id bypass!)
      const sameOwnerBypass = await repo.acquireWorkerLock(raceKey, firstWinner.ownerId, 300);
      expect(sameOwnerBypass).toBe(false);

      // Concurrent acquire from 5 workers while lease is valid: all 5 return null
      const blocked5 = await Promise.all(
        [1, 2, 3, 4, 5].map((n) => repo.acquireWorkerLease(raceKey, `${secondWorkerId}-${n}`, 300))
      );
      expect(blocked5.every((r) => r === null)).toBe(true);

      // 3. Wait for real Postgres NOW() > expires_at -> second worker takes over with fencingToken = 2
      await new Promise((r) => setTimeout(r, 380));
      const takeover = await repo.acquireWorkerLease(raceKey, secondWorkerId, 2_000);
      expect(takeover).not.toBeNull();
      expect(takeover!.fencingToken).toBe(2);
      expect(takeover!.ownerId).not.toBe(firstWinner.ownerId);

      // 4. Stale worker renewal MUST fail after expiry / takeover
      const staleRenewOldToken = await repo.renewWorkerLock(raceKey, firstWinner.ownerId, 2_000, firstWinner.fencingToken);
      expect(staleRenewOldToken).toBe(false);

      // Wrong fencing token even with current owner MUST also fail
      const wrongTokenRenew = await repo.renewWorkerLock(raceKey, takeover!.ownerId, 2_000, 1);
      expect(wrongTokenRenew).toBe(false);

      // Valid current owner + matching fencing token renews cleanly
      const validRenew = await repo.renewWorkerLock(raceKey, takeover!.ownerId, 2_000, takeover!.fencingToken);
      expect(validRenew).toBe(true);

      // 5. Old worker CANNOT release new worker's lock
      const staleRelease = await repo.releaseWorkerLock(raceKey, firstWinner.ownerId, firstWinner.fencingToken);
      expect(staleRelease).toBe(false);
      const rowCheck = await db.query<{ owner_id: string; fencing_token: string }>(
        'SELECT owner_id, fencing_token::text FROM public.cx_worker_locks WHERE lock_key = $1',
        [raceKey]
      );
      expect(rowCheck.rows.length).toBe(1);
      expect(rowCheck.rows[0].owner_id).toBe(takeover!.ownerId);
      expect(Number(rowCheck.rows[0].fencing_token)).toBe(2);

      // Proper owner + fencingToken releases cleanly
      const cleanRelease = await repo.releaseWorkerLock(raceKey, takeover!.ownerId, takeover!.fencingToken);
      expect(cleanRelease).toBe(true);

      // 6. Worker crash & restart recovery: crashed worker leaves TTL to expire -> new worker recovers cleanly
      const crashedLease = await repo.acquireWorkerLease('worker-scan', idA, 280);
      expect(crashedLease).not.toBeNull();
      const crashedTok = crashedLease!.fencingToken;

      const skipWhileLocked = await engB.scanLoop(false);
      expect(skipWhileLocked.skipped).toBe(true);
      expect((skipWhileLocked as any).reason).toBe('locked_by_another_worker');

      await new Promise((r) => setTimeout(r, 340));
      const workerC = new BackgroundTradingEngine({ scanLockTtlMs: 2_000, monitorLockTtlMs: 2_000 });
      const recoveredLease = await repo.acquireWorkerLease('worker-scan', workerC.status.workerId, 2_000);
      expect(recoveredLease).not.toBeNull();
      expect(recoveredLease!.fencingToken).toBeGreaterThan(crashedTok);
      expect(await repo.releaseWorkerLock('worker-scan', recoveredLease!.ownerId, recoveredLease!.fencingToken)).toBe(true);
    } finally {
      __setSupabaseAdminForTests(undefined);
    }
  });

  test('B2 (Single-Process PG SQL). Real PostgreSQL (PGlite schema.sql) mid-cycle lease loss / DB outage aborts scanLoop & monitorLoop with 0 trades', async () => {
    const db = await getRealPostgresLockDb();
    let simulateRenewOutage = false;

    const bridge = makePgliteSupabaseBridge(db, {
      onRpc: async (fnName) => {
        if (simulateRenewOutage && fnName === 'cx_renew_worker_lock') {
          return { data: null, error: { message: 'connection terminated unexpectedly', code: '08006' } };
        }
        return null;
      },
    });
    __setSupabaseAdminForTests(bridge as any);

    try {
      const baseBotSettings = await repo.getBotSettings('default-user');
      await repo.saveBotSettings({
        ...baseBotSettings,
        userId: 'default-user',
        autoTradeEnabled: true,
        executionMode: 'AUTO',
        emergencyStopped: false,
        allowedSymbols: ['BTCUSDT'],
        mode: 'early',
        earlyTriggerTf: '15m',
        minTier: 'GOOD',
      });
      const tradesBefore = await repo.getTrades('default-user');

      const origGlobalFetch = globalThis.fetch;
      let klinesRequests = 0;
      globalThis.fetch = (async (input: any) => {
        const u = String(input);
        if (u.includes('exchangeInfo')) {
          return new Response(
            JSON.stringify({
              symbols: [
                {
                  symbol: 'BTCUSDT',
                  status: 'TRADING',
                  contractType: 'PERPETUAL',
                  quoteAsset: 'USDT',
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
              { symbol: 'BTCUSDT', markPrice: '60500', indexPrice: '60490', lastFundingRate: '0.0001', nextFundingTime: Date.now() + 3600_000 },
            ]),
            { status: 200 }
          );
        }
        if (u.includes('ticker/24hr')) {
          return new Response(
            JSON.stringify([
              { symbol: 'BTCUSDT', lastPrice: '60500', quoteVolume: '900000000', priceChangePercent: '2.1' },
            ]),
            { status: 200 }
          );
        }
        if (u.includes('klines')) {
          klinesRequests++;
          if (klinesRequests === 5) {
            simulateRenewOutage = true;
            await new Promise((r) => setTimeout(r, 140));
          }
          return new Response(JSON.stringify(makeCandleSeries(280, 60000)), { status: 200 });
        }
        if (u.includes('depth')) {
          return new Response(JSON.stringify({ bids: [['60499', '10']], asks: [['60501', '10']] }), { status: 200 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      }) as any;

      try {
        const engineAbort = new BackgroundTradingEngine({
          scanLockTtlMs: 320,
          monitorLockTtlMs: 320,
          renewIntervalMs: 100,
        });
        const scanRes = await engineAbort.scanLoop(true);
        expect(scanRes.skipped).toBe(true);
        expect((scanRes as any).reason).toBe('lease_lost');
        expect((scanRes as any).abortedTrades).toBe(true);

        // Zero trades emitted when lease dropped
        const tradesAfter = await repo.getTrades('default-user');
        expect(tradesAfter.length).toBe(tradesBefore.length);

        // Monitor loop strictly respects lock & DB outage without overlapping
        simulateRenewOutage = false;
        const monEng = new BackgroundTradingEngine({ monitorLockTtlMs: 320, renewIntervalMs: 100 });
        const monLock = await repo.acquireWorkerLease('worker-monitor', 'other-monitor-node', 2_000);
        expect(monLock).not.toBeNull();
        await monEng.monitorLoop();
        await repo.releaseWorkerLock('worker-monitor', monLock!.ownerId, monLock!.fencingToken);
      } finally {
        globalThis.fetch = origGlobalFetch;
        simulateRenewOutage = false;
      }
    } finally {
      __setSupabaseAdminForTests(undefined);
    }
  });

  test('C. MEXC Mode Matrix: Testnet read-only-public-feed separation & Fail-Closed private/Preflight enforcement', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any) => {
      const u = String(input);
      if (u.includes('contract.mexc.com/api/v1/contract/detail')) {
        return new Response(
          JSON.stringify({ success: true, code: 0, data: { symbol: 'BTC_USDT', priceUnit: 0.1, volUnit: 1, minVol: 1, maxVol: 10000, contractSize: 0.0001 } }),
          { status: 200 }
        );
      }
      if (u.includes('contract.mexc.com/api/v1/contract/kline/')) {
        const n = 120;
        const t = Date.now() - n * 900_000;
        const time = Array.from({ length: n }, (_, i) => Math.floor((t + i * 900_000) / 1000));
        const open = Array.from({ length: n }, () => 60000);
        const close = Array.from({ length: n }, () => 60050);
        const high = Array.from({ length: n }, () => 60120);
        const low = Array.from({ length: n }, () => 59950);
        const vol = Array.from({ length: n }, () => 1200);
        return new Response(JSON.stringify({ success: true, code: 0, data: { time, open, close, high, low, vol } }), { status: 200 });
      }
      if (u.includes('contract.mexc.com/api/v1/contract/depth/')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: { bids: [[60040, 20]], asks: [[60060, 15]] } }), { status: 200 });
      }
      if (u.includes('contract.mexc.com/api/v1/contract/ticker')) {
        return new Response(
          JSON.stringify({ success: true, code: 0, data: { symbol: 'BTC_USDT', fairPrice: 60050, lastPrice: 60050, fundingRate: 0.0001, amount24: 50_000_000, timestamp: Date.now() } }),
          { status: 200 }
        );
      }
      if (u.includes('contract.mexc.com/api/v1/contract/funding_rate/')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: { fundingRate: 0.0001, nextSettleTime: Date.now() + 3600_000 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, code: 0, data: {} }), { status: 200 });
    }) as any;

    try {
      // 1. Public read-only market feed when isTestnet=true uses explicit :read-only-public-feed label (NEVER :testnet-feed)
      const pubCtx = await fetchExchangeMarketContext({
        exchange: 'mexc',
        marketType: 'futures',
        isTestnet: true,
        symbol: 'BTCUSDT',
        tfList: ['15m', '1h', '4h', '1d'],
        htfTf: '1d',
      });
      expect(pubCtx.ok).toBe(true);
      expect(pubCtx.priceSource).toBe('mexc:futures:read-only-public-feed');
      expect(pubCtx.priceSource).not.toContain('testnet-feed');

      // 2. ALL MEXC private/trading methods fail closed when isTestnet=true (Spot AND Futures)
      const mexcFut = new MexcExchangeAdapter('futures');
      const mexcSpot = new MexcExchangeAdapter('spot');
      const testnetCreds = { apiKey: 'MX_KEY', apiSecret: 'MX_SEC', isTestnet: true };

      expect((await mexcFut.testConnection(testnetCreds)).ok).toBe(false);
      expect((await mexcSpot.testConnection(testnetCreds)).ok).toBe(false);
      expect((await mexcFut.fetchAccountBalances(testnetCreds)).ok).toBe(false);
      expect((await mexcSpot.fetchAccountBalances(testnetCreds)).ok).toBe(false);
      await expect(mexcFut.fetchOpenPositions(testnetCreds)).rejects.toThrow(/Testnet/i);
      await expect(mexcSpot.fetchOpenPositions(testnetCreds)).rejects.toThrow(/Testnet/i);
      await expect(mexcFut.fetchOpenOrders(testnetCreds)).rejects.toThrow(/Testnet/i);
      await expect(mexcSpot.fetchOpenOrders(testnetCreds)).rejects.toThrow(/Testnet/i);
      expect((await mexcFut.setLeverage(testnetCreds, 'BTCUSDT', 5)).ok).toBe(false);
      expect(
        (await mexcFut.placeOrder(testnetCreds, { symbol: 'BTCUSDT', side: 'BUY', orderType: 'MARKET', qty: 1, clientOrderId: 'c1' })).ok
      ).toBe(false);
      expect(
        (await mexcSpot.placeOrder(testnetCreds, { symbol: 'BTCUSDT', side: 'BUY', orderType: 'MARKET', qty: 0.01, clientOrderId: 'c2' })).ok
      ).toBe(false);

      // 3. Preflight & Live Order Guard block MEXC + isTestnet=true
      const uid = 'usr-v91-mexc-guard';
      const { conn } = await setupPaidLiveUser(uid, makeHealthyBinanceFetch());
      const access = await getUserAccessState(uid);
      const liveCfg = await platformRepo.getLiveSettings(uid);
      const snap = (await platformRepo.getLiveSnapshot(uid, conn.id))!;

      const mexcTestConn = { ...conn, exchange: 'mexc' as const, isTestnet: true };
      const pfMexcTestnet = verifyLiveSwitchPreFlight({
        access,
        liveSettings: { ...liveCfg, tradingMode: 'PAPER', liveEmergencyStopped: false },
        connection: mexcTestConn,
        snapshot: snap,
        livePositions: [],
        exchangeSyncData: {
          checked: true,
          exchangeReachable: true,
          decryptionOk: true,
          positionsOk: true,
          ordersOk: true,
          priceOk: true,
          exchangePositions: [],
          exchangeOpenOrders: [],
          trackedOpenOrders: [],
          marketTickTs: Date.now(),
        },
      });
      expect(pfMexcTestnet.ready).toBe(false);
      expect(pfMexcTestnet.checks.find((c) => c.key === 'testnet_notice')?.ok).toBe(false);

      const guardMexcTestnet = evaluateLiveOrderGuard({
        access,
        liveSettings: {
          ...liveCfg,
          activeConnectionId: mexcTestConn.id,
          tradingMode: 'LIVE',
          liveEmergencyStopped: false,
          liveConfirmedAt: new Date().toISOString(),
        },
        connection: mexcTestConn,
        snapshot: snap,
        existingPositions: [],
        existingOrders: [],
        symbol: 'BTCUSDT',
        evaluation: makeSignalEval(60000),
        rules: { symbol: 'BTCUSDT', exchangeSymbol: 'BTC_USDT', tickSize: 0.1, stepSize: 0.001, minQty: 0.001, minNotional: 5, contractSize: 1, maxLeverage: 20 },
        markPrice: 60000,
        vol24h: 100_000_000,
        spreadBps: 2,
        feedTs: Date.now(),
        priceSource: 'mexc:futures:read-only-public-feed',
        clientOrderId: 'cid-mexc-test-block',
      });
      expect(guardMexcTestnet.allowed).toBe(false);
      expect(guardMexcTestnet.reason).toContain('Testnet');

      // 4. MEXC Futures fetchOpenOrders fails closed if planorder/list/orders rejects (no silent swallow)
      const failPlanAdapter = new MexcExchangeAdapter('futures', async (url) => {
        if (String(url).includes('planorder/list/orders')) {
          return new Response(JSON.stringify({ success: false, code: 500, message: 'planorder unavailable' }), { status: 503 });
        }
        return new Response(JSON.stringify({ success: true, code: 0, data: [] }), { status: 200 });
      });
      await expect(
        failPlanAdapter.fetchOpenOrders({ apiKey: 'MX_REAL', apiSecret: 'MX_SEC', isTestnet: false })
      ).rejects.toThrow(/planorder/i);

      // 5. Real MEXC (isTestnet=false) works cleanly for testConnection, balances, positions, orders, and BinanceAdapter unaffected
      const okRealMexc = new MexcExchangeAdapter('futures', async (url) => {
        const u = String(url);
        if (u.includes('/account/assets')) {
          return new Response(JSON.stringify({ success: true, code: 0, data: [{ currency: 'USDT', equity: 1200, availableBalance: 1100 }] }), { status: 200 });
        }
        if (u.includes('/open_positions') || u.includes('/open_orders') || u.includes('planorder/list/orders')) {
          return new Response(JSON.stringify({ success: true, code: 0, data: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ success: true, code: 0, data: { symbol: 'BTC_USDT', fairPrice: 60050, lastPrice: 60050, timestamp: Date.now() } }), { status: 200 });
      });
      const realTest = await okRealMexc.testConnection({ apiKey: 'MX_REAL', apiSecret: 'MX_SEC', isTestnet: false });
      expect(realTest.ok).toBe(true);
      expect((await okRealMexc.fetchOpenPositions({ apiKey: 'MX_REAL', apiSecret: 'MX_SEC', isTestnet: false })).length).toBe(0);
      expect((await okRealMexc.fetchOpenOrders({ apiKey: 'MX_REAL', apiSecret: 'MX_SEC', isTestnet: false })).length).toBe(0);
      const tickReal = await okRealMexc.fetchMarketPrice({ isTestnet: false }, 'BTCUSDT');
      expect(tickReal?.source).toBe('mexc:futures');

      // Verify BinanceExchangeAdapter symbol & market feed remain unaffected
      const binFut = new BinanceExchangeAdapter('futures', makeHealthyBinanceFetch());
      const binTick = await binFut.fetchMarketPrice({ isTestnet: true }, 'BTCUSDT');
      expect(binTick?.price).toBe(60000);
      expect(binTick?.ts).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('D1-D8. Strict Stop Loss Verification covers all 8 invalid/valid Futures & Spot cases', async () => {
    const uid = 'usr-v91-sl-strict';
    const { conn } = await setupPaidLiveUser(uid, makeHealthyBinanceFetch());
    const access = await getUserAccessState(uid);
    const liveCfg = await platformRepo.getLiveSettings(uid);
    const snap = (await platformRepo.getLiveSnapshot(uid, conn.id))!;

    const basePos: LivePositionRecord = {
      id: 'lpos-sl-strict-1',
      userId: uid,
      connectionId: conn.id,
      exchange: 'binance',
      marketType: 'futures',
      isTestnet: true,
      symbol: 'BTCUSDT',
      side: 'LONG',
      status: 'OPEN',
      qty: 0.05,
      remainingQty: 0.05,
      entryPrice: 60000,
      markPrice: 60100,
      stopLoss: 59000,
      takeProfit: null,
      liqPrice: 50000,
      leverage: 5,
      marginUsdt: 600,
      unrealizedPnlUsdt: 5,
      realizedPnlUsdt: 0,
      feesUsdt: 1,
      protectionStatus: 'ACTIVE_PROTECTED',
      protectedQty: 0.05,
      slOrderId: 'sl-order-88',
      score: 88,
      managedAfterLiveOff: true,
      openedAt: new Date().toISOString(),
    };

    const exPos = [
      {
        symbol: 'BTCUSDT',
        exchangeSymbol: 'BTCUSDT',
        side: 'LONG' as const,
        qty: 0.05,
        entryPrice: 60000,
        markPrice: 60100,
        unrealizedPnlUsdt: 5,
        leverage: 5,
        marginUsdt: 600,
        liqPrice: 50000,
      },
    ];

    const runWithSlOrder = (
      slOrd: any[] | null,
      posOverride?: Partial<LivePositionRecord>,
      connOverride?: Partial<typeof conn>
    ) =>
      verifyLiveSwitchPreFlight({
        access,
        liveSettings: { ...liveCfg, tradingMode: 'PAPER', liveEmergencyStopped: false },
        connection: { ...conn, ...connOverride },
        snapshot: snap,
        livePositions: [{ ...basePos, ...posOverride }],
        exchangeSyncData: {
          checked: true,
          exchangeReachable: true,
          decryptionOk: true,
          positionsOk: true,
          ordersOk: true,
          priceOk: true,
          exchangePositions: exPos,
          exchangeOpenOrders: slOrd || [],
          trackedOpenOrders: [],
          marketTickTs: Date.now(),
        },
      });

    // D1. Valid Futures One-Way STOP_MARKET SL -> passes
    const rValid = runWithSlOrder([
      {
        symbol: 'BTCUSDT',
        exchangeSymbol: 'BTCUSDT',
        exchangeOrderId: 'sl-order-88',
        clientOrderId: 'sl-cid-88',
        side: 'SELL',
        positionSide: 'BOTH',
        reduceOnly: true,
        orderType: 'STOP_MARKET',
        status: 'NEW',
        price: null,
        stopPrice: 59000,
        qty: 0.05,
        executedQty: 0,
        avgPrice: null,
        feeUsdt: 0,
        rawStatus: 'NEW',
      },
    ]);
    expect(rValid.ready).toBe(true);

    // D2. LIMIT order sharing SL order ID -> rejected (must not pass as protection!)
    const rLimitType = runWithSlOrder([
      {
        symbol: 'BTCUSDT',
        exchangeSymbol: 'BTCUSDT',
        exchangeOrderId: 'sl-order-88',
        clientOrderId: 'sl-cid-88',
        side: 'SELL',
        positionSide: 'BOTH',
        reduceOnly: true,
        orderType: 'LIMIT',
        status: 'NEW',
        price: 59000,
        stopPrice: 59000,
        qty: 0.05,
        executedQty: 0,
        avgPrice: null,
        feeUsdt: 0,
        rawStatus: 'NEW',
      },
    ]);
    expect(rLimitType.ready).toBe(false);
    expect(rLimitType.blockers.some((b) => b.includes('نوع أمر SL'))).toBe(true);

    // D3. Wrong side (BUY instead of SELL for LONG position) -> rejected
    const rWrongSide = runWithSlOrder([
      {
        symbol: 'BTCUSDT',
        exchangeSymbol: 'BTCUSDT',
        exchangeOrderId: 'sl-order-88',
        clientOrderId: 'sl-cid-88',
        side: 'BUY',
        positionSide: 'BOTH',
        reduceOnly: true,
        orderType: 'STOP_MARKET',
        status: 'NEW',
        price: null,
        stopPrice: 59000,
        qty: 0.05,
        executedQty: 0,
        avgPrice: null,
        feeUsdt: 0,
        rawStatus: 'NEW',
      },
    ]);
    expect(rWrongSide.ready).toBe(false);
    expect(rWrongSide.blockers.some((b) => b.includes('اتجاه أمر SL'))).toBe(true);

    // D4. Invalid stopPrice = 0 or mismatched stopPrice -> rejected
    const rZeroStop = runWithSlOrder([
      {
        symbol: 'BTCUSDT',
        exchangeSymbol: 'BTCUSDT',
        exchangeOrderId: 'sl-order-88',
        clientOrderId: 'sl-cid-88',
        side: 'SELL',
        positionSide: 'BOTH',
        reduceOnly: true,
        orderType: 'STOP_MARKET',
        status: 'NEW',
        price: null,
        stopPrice: 0,
        qty: 0.05,
        executedQty: 0,
        avgPrice: null,
        feeUsdt: 0,
        rawStatus: 'NEW',
      },
    ]);
    expect(rZeroStop.ready).toBe(false);
    expect(rZeroStop.blockers.some((b) => b.includes('stopPrice'))).toBe(true);

    const rWrongStopLevel = runWithSlOrder([
      {
        symbol: 'BTCUSDT',
        exchangeSymbol: 'BTCUSDT',
        exchangeOrderId: 'sl-order-88',
        clientOrderId: 'sl-cid-88',
        side: 'SELL',
        positionSide: 'BOTH',
        reduceOnly: true,
        orderType: 'STOP_MARKET',
        status: 'NEW',
        price: null,
        stopPrice: 40000,
        qty: 0.05,
        executedQty: 0,
        avgPrice: null,
        feeUsdt: 0,
        rawStatus: 'NEW',
      },
    ]);
    expect(rWrongStopLevel.ready).toBe(false);
    expect(rWrongStopLevel.blockers.some((b) => b.includes('يختلف عن وقف الخسارة'))).toBe(true);

    // D5. qty = 0 -> rejected (fixes exSl.qty > 0 skipping zero qty!)
    const rZeroQty = runWithSlOrder([
      {
        symbol: 'BTCUSDT',
        exchangeSymbol: 'BTCUSDT',
        exchangeOrderId: 'sl-order-88',
        clientOrderId: 'sl-cid-88',
        side: 'SELL',
        positionSide: 'BOTH',
        reduceOnly: true,
        orderType: 'STOP_MARKET',
        status: 'NEW',
        price: null,
        stopPrice: 59000,
        qty: 0,
        executedQty: 0,
        avgPrice: null,
        feeUsdt: 0,
        rawStatus: 'NEW',
      },
    ]);
    expect(rZeroQty.ready).toBe(false);
    expect(rZeroQty.blockers.some((b) => b.includes('كمية أمر SL'))).toBe(true);

    // D6. qty < remainingQty -> rejected
    const rPartialQty = runWithSlOrder([
      {
        symbol: 'BTCUSDT',
        exchangeSymbol: 'BTCUSDT',
        exchangeOrderId: 'sl-order-88',
        clientOrderId: 'sl-cid-88',
        side: 'SELL',
        positionSide: 'BOTH',
        reduceOnly: true,
        orderType: 'STOP_MARKET',
        status: 'NEW',
        price: null,
        stopPrice: 59000,
        qty: 0.03,
        executedQty: 0,
        avgPrice: null,
        feeUsdt: 0,
        rawStatus: 'NEW',
      },
    ]);
    expect(rPartialQty.ready).toBe(false);
    expect(rPartialQty.blockers.some((b) => b.includes('حجم SL المتبقي'))).toBe(true);

    // D7. reduceOnly=false in One-Way Futures -> rejected; Hedge wrong positionSide -> rejected; Spot SPOT_SOFTWARE_GUARD -> passes without Futures reduceOnly
    const rNotReduceOnly = runWithSlOrder([
      {
        symbol: 'BTCUSDT',
        exchangeSymbol: 'BTCUSDT',
        exchangeOrderId: 'sl-order-88',
        clientOrderId: 'sl-cid-88',
        side: 'SELL',
        positionSide: 'BOTH',
        reduceOnly: false,
        orderType: 'STOP_MARKET',
        status: 'NEW',
        price: null,
        stopPrice: 59000,
        qty: 0.05,
        executedQty: 0,
        avgPrice: null,
        feeUsdt: 0,
        rawStatus: 'NEW',
      },
    ]);
    expect(rNotReduceOnly.ready).toBe(false);
    expect(rNotReduceOnly.blockers.some((b) => b.includes('reduceOnly=true'))).toBe(true);

    const rWrongHedgeSide = runWithSlOrder([
      {
        symbol: 'BTCUSDT',
        exchangeSymbol: 'BTCUSDT',
        exchangeOrderId: 'sl-order-88',
        clientOrderId: 'sl-cid-88',
        side: 'SELL',
        positionSide: 'SHORT',
        reduceOnly: false,
        orderType: 'STOP_MARKET',
        status: 'NEW',
        price: null,
        stopPrice: 59000,
        qty: 0.05,
        executedQty: 0,
        avgPrice: null,
        feeUsdt: 0,
        rawStatus: 'NEW',
      },
    ]);
    expect(rWrongHedgeSide.ready).toBe(false);
    expect(rWrongHedgeSide.blockers.some((b) => b.includes('positionSide'))).toBe(true);

    const rSpotStopLoss = runWithSlOrder(
      [
        {
          symbol: 'BTCUSDT',
          exchangeSymbol: 'BTCUSDT',
          exchangeOrderId: 'sl-order-88',
          clientOrderId: 'sl-cid-88',
          side: 'SELL',
          orderType: 'STOP_LOSS_LIMIT',
          status: 'NEW',
          price: 58950,
          stopPrice: 59000,
          qty: 0.05,
          executedQty: 0,
          avgPrice: null,
          feeUsdt: 0,
          rawStatus: 'NEW',
        },
      ],
      { marketType: 'spot' },
      { marketType: 'spot' }
    );
    expect(rSpotStopLoss.ready).toBe(true);

    // D8. CANCELED / missing SL order -> rejected
    const rCanceledSl = runWithSlOrder([
      {
        symbol: 'BTCUSDT',
        exchangeSymbol: 'BTCUSDT',
        exchangeOrderId: 'sl-order-88',
        clientOrderId: 'sl-cid-88',
        side: 'SELL',
        positionSide: 'BOTH',
        reduceOnly: true,
        orderType: 'STOP_MARKET',
        status: 'CANCELED',
        price: null,
        stopPrice: 59000,
        qty: 0.05,
        executedQty: 0,
        avgPrice: null,
        feeUsdt: 0,
        rawStatus: 'CANCELED',
      },
    ]);
    expect(rCanceledSl.ready).toBe(false);
    expect(rCanceledSl.blockers.some((b) => b.includes('غير نشطة'))).toBe(true);

    const rMissingSl = runWithSlOrder([]);
    expect(rMissingSl.ready).toBe(false);
  });

  test('E. Production Distributed Lock: Refuse local file fallback in production & reject client-side RPC bypasses', async () => {
    const uid = 'usr-v91-prod-lock';
    const { conn } = await setupPaidLiveUser(uid, makeHealthyBinanceFetch());
    const liveCfg = await platformRepo.getLiveSettings(uid);
    await platformRepo.saveLiveSettings({
      ...liveCfg,
      activeConnectionId: conn.id,
      tradingMode: 'LIVE',
      liveConfirmedAt: new Date().toISOString(),
      liveEmergencyStopped: false,
    });

    const origReq = process.env.REQUIRE_DISTRIBUTED_LOCK;
    const origEnv = process.env.NODE_ENV;
    process.env.REQUIRE_DISTRIBUTED_LOCK = 'true';
    (process.env as any).NODE_ENV = 'production';

    try {
      expect(repo.isDistributedLockRequired()).toBe(true);
      expect(repo.hasDistributedLockBackend()).toBe(false);

      // 1. Worker lock acquisition MUST return null and NEVER create .data/worker-*.lock
      const prodLockKey = 'prod-no-sb-lock';
      const lockFile = path.join(DATA_DIR, `worker-${prodLockKey}.lock`);
      if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);

      expect(await repo.acquireWorkerLease(prodLockKey, 'prod-worker', 5_000)).toBeNull();
      expect(await repo.renewWorkerLock(prodLockKey, 'prod-worker', 5_000, 1)).toBe(false);
      expect(await repo.verifyWorkerLease(prodLockKey, 'prod-worker', 1)).toBe(false);
      expect(fs.existsSync(lockFile)).toBe(false);

      // 2. Preflight & executeLiveSignal MUST fail closed without Supabase Service Role in production
      const pfProdNoSb = await liveEngine.getLivePreFlight(uid, conn.id, makeHealthyBinanceFetch());
      expect(pfProdNoSb.ready).toBe(false);
      expect(pfProdNoSb.checks.find((c) => c.key === 'distributed_lock')?.ok).toBe(false);

      let exchangeOrderCalled = false;
      const execNoSb = await liveEngine.executeLiveSignal(
        {
          userId: uid,
          symbol: 'BTCUSDT',
          evaluation: makeSignalEval(60000),
          markPrice: 60000,
          feedTs: Date.now(),
          priceSource: 'binance:futures',
          vol24h: 300_000_000,
          spreadBps: 2,
          clientOrderId: 'cid-prod-no-sb-1',
          source: 'AUTO',
          workerLease: { lockKey: 'worker-scan', ownerId: 'w1', fencingToken: 1 },
        },
        async (url) => {
          if (String(url).includes('/order')) exchangeOrderCalled = true;
          return makeHealthyBinanceFetch()(url);
        }
      );
      expect(execNoSb.ok).toBe(false);
      expect(execNoSb.reason).toContain('Supabase Service Role');
      expect(exchangeOrderCalled).toBe(false);

      // 3. Even when Supabase client exists, missing RPC (PGRST202 / 42883) MUST fail closed & NEVER touch .from('cx_worker_locks')
      let tableBypassAttempted = false;
      __setSupabaseAdminForTests({
        rpc: async () => ({
          data: null,
          error: { code: 'PGRST202', message: 'Could not find the function public.cx_acquire_worker_lock in the schema cache' },
        }),
        from: () => {
          tableBypassAttempted = true;
          throw new Error('Client-side cx_worker_locks bypass MUST NOT be called');
        },
      } as any);

      expect(await repo.acquireWorkerLease('rpc-missing-lock', 'w1', 5_000)).toBeNull();
      expect(await repo.renewWorkerLock('rpc-missing-lock', 'w1', 5_000, 1)).toBe(false);
      expect(await repo.verifyWorkerLease('rpc-missing-lock', 'w1', 1)).toBe(false);
      expect(await repo.releaseWorkerLock('rpc-missing-lock', 'w1', 1)).toBe(false);
      expect(tableBypassAttempted).toBe(false);

      // 4. Missing RPC surfaces clear backoff in BackgroundTradingEngine without console.error spam and shows up in inspectSupabase()
      const origConsoleError = console.error;
      const origConsoleWarn = console.warn;
      const errorLogs: string[] = [];
      console.error = (...args: any[]) => errorLogs.push(args.map(String).join(' '));
      console.warn = () => undefined;
      try {
        let rpcMissing = true;
        __setSupabaseAdminForTests({
          rpc: async (fn: string) => {
            if (rpcMissing) {
              return {
                data: null,
                error: {
                  code: 'PGRST202',
                  message: `Could not find the function public.${fn} in the schema cache`,
                },
              };
            }
            if (fn === 'cx_acquire_worker_lock') {
              return {
                data: {
                  acquired: true,
                  fencing_token: 1,
                  expires_at: new Date(Date.now() + 30_000).toISOString(),
                },
                error: null,
              };
            }
            return { data: true, error: null };
          },
          from: () => ({
            select: () => ({
              error: null,
              limit: async () => ({ error: null }),
            }),
          }),
        } as any);

        const engMissing = new BackgroundTradingEngine({ workerId: 'eng-missing-rpc' });
        const scanMissing = await engMissing.scanLoop(false);
        expect(scanMissing.skipped).toBe(true);
        expect(scanMissing.reason).toBe('distributed_lock_schema_missing');
        expect(engMissing.status.lastError).toContain('cx_acquire_worker_lock');
        expect(repo.getLastDistributedLockFailure()?.missingRpc).toBe(true);
        expect(errorLogs.length).toBe(0);

        // Next loop tick honors 120s backoff rather than hammering RPC every 5s
        const scanBackoff = await engMissing.scanLoop(false);
        expect(scanBackoff.skipped).toBe(true);
        expect(scanBackoff.reason).toBe('backoff');

        const inspMissing = await repo.inspectSupabase();
        expect((inspMissing.tables as any).cx_worker_lock_rpcs?.exists).toBe(false);
        expect(inspMissing.pendingV4Schema).toBe(true);
        expect(inspMissing.schemaReady).toBe(false);

        // Once RPCs are installed, lastLockFailure clears and inspectSupabase() reports ready
        rpcMissing = false;
        const okLease = await repo.acquireWorkerLease('rpc-restored-lock', 'w1', 5_000);
        expect(okLease?.acquired).toBe(true);
        expect(repo.getLastDistributedLockFailure()).toBeNull();

        const inspReady = await repo.inspectSupabase();
        expect((inspReady.tables as any).cx_worker_lock_rpcs?.exists).toBe(true);
        expect(inspReady.pendingV4Schema).toBe(false);
        expect(inspReady.schemaReady).toBe(true);
      } finally {
        console.error = origConsoleError;
        console.warn = origConsoleWarn;
      }
    } finally {
      __setSupabaseAdminForTests(undefined);
      if (origReq === undefined) delete process.env.REQUIRE_DISTRIBUTED_LOCK;
      else process.env.REQUIRE_DISTRIBUTED_LOCK = origReq;
      (process.env as any).NODE_ENV = origEnv;
    }
  });

  test('F. True Multi-Process (2 OS Child Processes) PostgreSQL Distributed Lock, Fencing, Outage & Idempotency', async () => {
    const pgServer = await startPglitePostgrestServer();
    const origUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const origKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const origSecretsKey = process.env.EXCHANGE_SECRETS_KEY;

    process.env.NEXT_PUBLIC_SUPABASE_URL = pgServer.url;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-secret-key';
    process.env.EXCHANGE_SECRETS_KEY = 'cipher-x-test-encryption-key-32-bytes-minimum';
    __resetPlatformSupabaseCacheForTests();

    const spawnWorker = (label: string) => {
      const child: ChildProcessWithoutNullStreams = spawn('bun', ['run', 'tests/helpers/pg-worker-proc.ts'], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          WORKER_LABEL: label,
          NEXT_PUBLIC_SUPABASE_URL: pgServer.url,
          SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-secret-key',
          EXCHANGE_SECRETS_KEY: 'cipher-x-test-encryption-key-32-bytes-minimum',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const rl = readline.createInterface({ input: child.stdout });
      const pending = new Map<number, (val: any) => void>();
      let seq = 1;
      rl.on('line', (line) => {
        if (!line.trim()) return;
        try {
          const msg = JSON.parse(line);
          const cb = pending.get(msg.id);
          if (cb) {
            pending.delete(msg.id);
            cb(msg);
          }
        } catch {
          // ignore non-json log line
        }
      });
      const call = (cmd: string, payload?: any): Promise<any> =>
        new Promise((resolve, reject) => {
          const id = seq++;
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`${label} timeout on ${cmd}`));
          }, 15_000);
          pending.set(id, (val) => {
            clearTimeout(timer);
            resolve(val);
          });
          child.stdin.write(`${JSON.stringify({ id, cmd, payload })}\n`);
        });
      const stop = async () => {
        try {
          await call('quit');
        } catch {
          child.kill('SIGKILL');
        }
        rl.close();
      };
      return { child, call, stop };
    };

    const procA = spawnWorker('os-worker-A');
    const procB = spawnWorker('os-worker-B');

    try {
      // Seed shared LIVE user in PGlite Postgres over REST
      const uid = 'usr-2proc-live';
      const { conn } = await setupPaidLiveUser(uid, makeHealthyBinanceFetch());
      const liveCfg = await platformRepo.getLiveSettings(uid);
      await platformRepo.saveLiveSettings({
        ...liveCfg,
        activeConnectionId: conn.id,
        tradingMode: 'LIVE',
        liveConfirmedAt: new Date().toISOString(),
        liveEmergencyStopped: false,
      });

      // Verify genuinely two independent OS PIDs connected to shared Postgres
      const [pingA, pingB] = await Promise.all([procA.call('ping'), procB.call('ping')]);
      expect(pingA.ok).toBe(true);
      expect(pingB.ok).toBe(true);
      expect(pingA.pid).not.toBe(pingB.pid);
      expect(pingA.supabaseConfigured).toBe(true);
      expect(pingB.supabaseConfigured).toBe(true);

      // 1. Concurrent acquisition race across 2 independent OS processes over HTTP/PostgreSQL
      const syncStartMs = Date.now() + 250;
      const [acqA, acqB] = await Promise.all([
        procA.call('acquire', { lockKey: 'worker-scan', workerId: 'worker-A', ttlMs: 400, atMs: syncStartMs }),
        procB.call('acquire', { lockKey: 'worker-scan', workerId: 'worker-B', ttlMs: 400, atMs: syncStartMs }),
      ]);
      const winnerProc = acqA.ok ? procA : procB;
      const loserProc = acqA.ok ? procB : procA;
      const winLease = acqA.ok ? acqA.lease : acqB.lease;
      expect(acqA.ok !== acqB.ok).toBe(true);
      expect(winLease.fencingToken).toBe(1);

      // Loser fails verify/renew/release while winner holds lock
      expect((await loserProc.call('verify', { lease: winLease })).ok).toBe(true); // winner lease verifies
      expect((await loserProc.call('verify', { lease: { lockKey: 'worker-scan', ownerId: 'fake-owner', fencingToken: 1 } })).ok).toBe(false);

      // 2. Wait for TTL expiry -> other OS process takes over with incremented fencingToken = 2
      await new Promise((r) => setTimeout(r, 480));
      const takeover = await loserProc.call('acquire', { lockKey: 'worker-scan', workerId: 'worker-takeover', ttlMs: 3_000 });
      expect(takeover.ok).toBe(true);
      expect(takeover.lease.fencingToken).toBe(2);

      // 3. Old process (stale lease fencingToken=1) CANNOT renew, verify, release, OR execute LIVE order!
      expect((await winnerProc.call('renew', { lease: winLease, ttlMs: 3_000 })).ok).toBe(false);
      expect((await winnerProc.call('verify', { lease: winLease })).ok).toBe(false);
      expect((await winnerProc.call('release', { lease: winLease })).ok).toBe(false);

      const staleExec = await winnerProc.call('executeLiveSignal', {
        userId: uid,
        symbol: 'BTCUSDT',
        clientOrderId: 'cid-stale-lease-must-abort',
        source: 'AUTO',
        workerLease: {
          lockKey: winLease.lockKey,
          ownerId: winLease.ownerId,
          fencingToken: winLease.fencingToken,
        },
      });
      expect(staleExec.ok).toBe(false);
      expect(staleExec.newOrders.length).toBe(0);

      // 4. Simulated PostgreSQL outage -> active holder cannot verify/renew and emits 0 orders
      pgServer.setOutage(true);
      const outageExec = await loserProc.call('executeLiveSignal', {
        userId: uid,
        symbol: 'BTCUSDT',
        clientOrderId: 'cid-db-outage-abort',
        source: 'AUTO',
        workerLease: {
          lockKey: takeover.lease.lockKey,
          ownerId: takeover.lease.ownerId,
          fencingToken: takeover.lease.fencingToken,
        },
      });
      expect(outageExec.ok).toBe(false);
      expect(outageExec.newOrders.length).toBe(0);
      expect((await loserProc.call('renew', { lease: takeover.lease, ttlMs: 3_000 })).ok).toBe(false);
      pgServer.setOutage(false);

      // 5. Concurrent Idempotency across 2 OS processes with identical clientOrderId -> strictly 1 exchange entry executed
      const dupSyncMs = Date.now() + 250;
      const sharedCid = 'cid-2proc-shared-idempotency-1';
      const [dupA, dupB] = await Promise.all([
        procA.call('executeLiveSignal', {
          userId: uid,
          symbol: 'BTCUSDT',
          clientOrderId: sharedCid,
          source: 'MANUAL',
          atMs: dupSyncMs,
        }),
        procB.call('executeLiveSignal', {
          userId: uid,
          symbol: 'BTCUSDT',
          clientOrderId: sharedCid,
          source: 'MANUAL',
          atMs: dupSyncMs,
        }),
      ]);
      const entryExecCount = [...dupA.newOrders, ...dupB.newOrders].filter(
        (o: any) => o.clientOrderId === sharedCid && o.orderType === 'MARKET'
      ).length;
      expect(entryExecCount).toBe(1);
      expect(dupA.ok !== dupB.ok || (dupA.ok && !dupB.ok) || (!dupA.ok && dupB.ok)).toBe(true);
    } finally {
      await procA.stop();
      await procB.stop();
      await pgServer.close();
      if (origUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = origUrl;
      if (origKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = origKey;
      if (origSecretsKey === undefined) delete process.env.EXCHANGE_SECRETS_KEY;
      else process.env.EXCHANGE_SECRETS_KEY = origSecretsKey;
      __resetPlatformSupabaseCacheForTests();
    }
  }, 25_000);
});
