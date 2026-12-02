import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';

// Force isolated local storage in tests (never touch external Supabase)
delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

import {
  ADMIN_COOKIE_NAME,
  checkAdminAuthRateLimit,
  revokeUserSessions,
  signAdminToken,
  signSessionToken,
} from '../backend/server/auth-guard';
import { __resetPlatformLocalStoreForTests, platformRepo } from '../backend/server/platform-repo';
import { __resetLocalStoreForTests, repo } from '../backend/server/repository';
import { activateCodeForUser, generateActivationCodesBatch, getUserAccessState } from '../backend/server/subscription-service';
import { BinanceExchangeAdapter } from '../backend/server/adapters/binance-adapter';
import { MexcExchangeAdapter } from '../backend/server/adapters/mexc-adapter';
import type { HttpFetchLike } from '../backend/server/exchange-adapter';
import { evaluateLiveOrderGuard } from '../backend/server/live-execution-guard';
import { liveEngine } from '../backend/server/live-engine';
import { monitorPositionWithMarket, openPaperTrade } from '../backend/server/portfolio-guard';
import { runBacktest, stats as calcBacktestStats } from '../shared/cx-engine/backtest';
import type { Candle, SignalEvaluation, SimulatedTrade } from '../shared/cx-engine/types';

import { GET as healthGet } from '../app/api/health/route';
import { GET as portfolioGet } from '../app/api/portfolio/route';
import { GET as supabaseStatusGet } from '../app/api/supabase/status/route';
import { GET as liveTradingGet, POST as liveTradingPost } from '../app/api/live-trading/route';
import { GET as adminOverviewGet } from '../app/api/admin/overview/route';
import { POST as adminUsersPost } from '../app/api/admin/users/route';
import { GET as adminAuthGet, POST as adminAuthPost } from '../app/api/admin/auth/route';

const DATA_DIR = path.join(process.cwd(), '.data');
const TRACKED_FILES = [
  'cipher-platform.json',
  'cipher-state.json',
  'admin-cred.json',
  'admin-bootstrap.token',
  'admin-rl.json',
  'revoked-tokens.json',
  'worker.lock',
];

const backups: Record<string, string | null> = {};

function readIfExists(p: string): string | null {
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

function restoreFile(p: string, data: string | null) {
  if (data !== null) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, data, 'utf8');
  } else if (fs.existsSync(p)) {
    fs.unlinkSync(p);
  }
}

function makeEval(entry = 60000): SignalEvaluation {
  const now = Date.now();
  return {
    i: 100,
    t: now - 60_000,
    tClose: now - 5_000,
    price: entry,
    atr: entry * 0.01,
    atrp: 0.01,
    dir: 1,
    net: 0.75,
    score: 88,
    rawScore: 88,
    aligned: 3,
    parts: [],
    gates: [],
    warns: [],
    cap: 100,
    regime: {
      type: 'TREND',
      adx: 34,
      bwPct: 0.5,
      atrPct: 0.015,
      squeeze: false,
      expansion: false,
    },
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
    pChg1h: 0.9,
    pChg4h: 1.8,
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
      stop: entry * 0.985,
      risk: entry * 0.015,
      riskPct: 1.5,
      tps: [
        { p: entry * 1.02, label: 'TP1', real: true, r: 1.33, pct: 40 },
        { p: entry * 1.04, label: 'TP2', real: true, r: 2.66, pct: 35 },
        { p: entry * 1.06, label: 'TP3', real: true, r: 4, pct: 25 },
      ],
      rr1: 1.33,
      rr2: 2.66,
      rr3: 4,
      expireBars: 6,
    },
  };
}

function makeSyntheticCandles(count15m: number): Record<string, Candle[]> {
  const startMs = Date.UTC(2025, 0, 1, 0, 0, 0);
  const tf15: Candle[] = [];
  let px = 50000;
  for (let i = 0; i < count15m; i++) {
    // Mix trending waves and mean-reverting oscillations
    const wave = Math.sin(i / 28) * 180 + Math.cos(i / 73) * 260;
    const drift = i < count15m * 0.65 ? 12 : -8;
    const o = px;
    const c = Math.max(1000, o + drift + wave * 0.08 + ((i % 5) - 2) * 35);
    const h = Math.max(o, c) + 95 + (i % 3) * 25;
    const l = Math.min(o, c) - 90 - (i % 4) * 20;
    const v = 120 + (i % 15) * 18;
    tf15.push({
      t: startMs + i * 900_000,
      o,
      h,
      l,
      c,
      v,
      q: v * c,
      V: v * (c >= o ? 0.62 : 0.38),
      x: true,
    });
    px = c;
  }

  const aggregate = (bars: Candle[], group: number): Candle[] => {
    const out: Candle[] = [];
    for (let i = 0; i + group <= bars.length; i += group) {
      const slice = bars.slice(i, i + group);
      out.push({
        t: slice[0].t,
        o: slice[0].o,
        h: Math.max(...slice.map((b) => b.h)),
        l: Math.min(...slice.map((b) => b.l)),
        c: slice[slice.length - 1].c,
        v: slice.reduce((s, b) => s + b.v, 0),
        q: slice.reduce((s, b) => s + (b.q || 0), 0),
        V: slice.reduce((s, b) => s + (b.V || 0), 0),
        x: true,
      });
    }
    return out;
  };

  return {
    '15m': tf15,
    '1h': aggregate(tf15, 4),
    '4h': aggregate(tf15, 16),
  };
}

describe('CIPHER X PRO V7 — Security, Trading Integrity & Production Hardening', () => {
  beforeAll(async () => {
    await __resetPlatformLocalStoreForTests();
    await __resetLocalStoreForTests();
    for (const f of TRACKED_FILES) {
      const p = path.join(DATA_DIR, f);
      backups[f] = readIfExists(p);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  afterAll(async () => {
    await __resetPlatformLocalStoreForTests();
    await __resetLocalStoreForTests();
    for (const f of TRACKED_FILES) {
      const p = path.join(DATA_DIR, f);
      restoreFile(p, backups[f] ?? null);
    }
  });

  test('1. Strict Auth (401), Minimal Unauth Health, CSRF Same-Origin (403), IDOR (403) & Session Revocation', async () => {
    // Unauthenticated protected endpoints MUST return 401
    expect((await portfolioGet(new NextRequest('http://127.0.0.1:3000/api/portfolio'))).status).toBe(401);
    expect((await supabaseStatusGet(new NextRequest('http://127.0.0.1:3000/api/supabase/status'))).status).toBe(401);
    expect((await liveTradingGet(new NextRequest('http://127.0.0.1:3000/api/live-trading'))).status).toBe(401);
    expect((await adminOverviewGet(new NextRequest('http://127.0.0.1:3000/api/admin/overview'))).status).toBe(401);

    // Unauthenticated /api/health returns minimal status WITHOUT diagnostics
    const unauthHealthRes = await healthGet(new NextRequest('http://127.0.0.1:3000/api/health'));
    expect(unauthHealthRes.status).toBe(200);
    const unauthHealth = await unauthHealthRes.json();
    expect(unauthHealth.ok).toBe(true);
    expect(unauthHealth.status).toBe('ok');
    expect(unauthHealth.supabase).toBeUndefined();
    expect(unauthHealth.engine).toBeUndefined();
    expect(unauthHealth.workerState).toBeUndefined();

    // Authenticated /api/health returns full diagnostics
    const uid = 'usr-v7-auth-1';
    const userTok = signSessionToken(uid, undefined, { role: 'user' });
    const authHealthRes = await healthGet(
      new NextRequest('http://127.0.0.1:3000/api/health', {
        headers: { authorization: `Bearer ${userTok}` },
      })
    );
    const authHealth = await authHealthRes.json();
    expect(authHealthRes.status).toBe(200);
    expect(authHealth.supabase).toBeDefined();
    expect(authHealth.engine).toBeDefined();

    // Cross-origin POST -> 403 CSRF guard
    const csrfRes = await liveTradingPost(
      new NextRequest('http://127.0.0.1:3000/api/live-trading', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userTok}`,
          host: '127.0.0.1:3000',
          origin: 'https://evil-attacker.example',
        },
        body: JSON.stringify({ action: 'sync_account' }),
      })
    );
    expect(csrfRes.status).toBe(403);

    // IDOR: attempting to query another userId -> 403
    const idorRes = await portfolioGet(
      new NextRequest('http://127.0.0.1:3000/api/portfolio?userId=usr-victim-99', {
        headers: { authorization: `Bearer ${userTok}` },
      })
    );
    expect(idorRes.status).toBe(403);

    // Session revocation via revokeUserSessions + admin suspend immediately invalidates existing JWT
    const beforeRevRes = await portfolioGet(
      new NextRequest('http://127.0.0.1:3000/api/portfolio', {
        headers: { authorization: `Bearer ${userTok}` },
      })
    );
    expect(beforeRevRes.status).toBe(200);

    revokeUserSessions(uid);
    const afterRevRes = await portfolioGet(
      new NextRequest('http://127.0.0.1:3000/api/portfolio', {
        headers: { authorization: `Bearer ${userTok}` },
      })
    );
    expect(afterRevRes.status).toBe(401);

    // Admin suspend also revokes newly minted tokens via revokeUserSessions
    const freshUserTok = signSessionToken(uid, undefined, { role: 'user' });
    const adminProf = await platformRepo.getOrCreateProfile('admin-owner');
    adminProf.role = 'admin';
    await platformRepo.saveProfile(adminProf);
    const adminTok = signAdminToken('admin-owner');

    const suspRes = await adminUsersPost(
      new NextRequest('http://127.0.0.1:3000/api/admin/users', {
        method: 'POST',
        headers: { 'x-admin-token': adminTok },
        body: JSON.stringify({ targetUserId: uid, action: 'suspend', reason: 'V7 revocation check' }),
      })
    );
    expect(suspRes.status).toBe(200);

    const afterAdminSuspRes = await portfolioGet(
      new NextRequest('http://127.0.0.1:3000/api/portfolio', {
        headers: { authorization: `Bearer ${freshUserTok}` },
      })
    );
    expect(afterAdminSuspRes.status).toBe(401);
  });

  test('2. Admin Auth Hardening: Bootstrap secret, 5-failure 429 rate-limit, passcode change & JTI logout revocation', async () => {
    const prevEnvPass = process.env.ADMIN_PASSCODE;
    const prevEnvBoot = process.env.ADMIN_BOOTSTRAP_TOKEN;
    const BOOT_FILE = path.join(DATA_DIR, 'admin-bootstrap.token');
    const CRED_FILE = path.join(DATA_DIR, 'admin-cred.json');
    const RL_FILE = path.join(DATA_DIR, 'admin-rl.json');
    delete process.env.ADMIN_PASSCODE;
    delete process.env.ADMIN_BOOTSTRAP_TOKEN;
    if (fs.existsSync(CRED_FILE)) fs.unlinkSync(CRED_FILE);
    if (fs.existsSync(BOOT_FILE)) fs.unlinkSync(BOOT_FILE);
    if (fs.existsSync(RL_FILE)) fs.unlinkSync(RL_FILE);

    try {
      const getInit = await adminAuthGet(new NextRequest('http://127.0.0.1:3000/api/admin/auth'));
      const initJson = await getInit.json();
      expect(initJson.setupRequired).toBe(true);
      expect(initJson.bootstrapToken).toBeUndefined();
      const realBoot = fs.readFileSync(BOOT_FILE, 'utf8').trim();
      expect(realBoot.length).toBeGreaterThanOrEqual(16);

      // Wrong bootstrap token rejected with 403
      const badClaim = await adminAuthPost(
        new NextRequest('http://127.0.0.1:3000/api/admin/auth', {
          method: 'POST',
          body: JSON.stringify({ action: 'claim_setup', passcode: 'V7StrongPass!', bootstrapToken: 'wrong-boot' }),
        })
      );
      expect(badClaim.status).toBe(403);

      // Valid bootstrap token claims admin & deletes file
      const goodClaim = await adminAuthPost(
        new NextRequest('http://127.0.0.1:3000/api/admin/auth', {
          method: 'POST',
          body: JSON.stringify({ action: 'claim_setup', passcode: 'V7StrongPass!', bootstrapToken: realBoot }),
        })
      );
      expect(goodClaim.status).toBe(200);
      const claimData = await goodClaim.json();
      expect(fs.existsSync(BOOT_FILE)).toBe(false);

      // Change passcode invalidates old token and returns fresh token
      const chgRes = await adminAuthPost(
        new NextRequest('http://127.0.0.1:3000/api/admin/auth', {
          method: 'POST',
          headers: { 'x-admin-token': claimData.adminToken },
          body: JSON.stringify({
            action: 'change_passcode',
            currentPasscode: 'V7StrongPass!',
            newPasscode: 'V7RotatedPass#22',
          }),
        })
      );
      expect(chgRes.status).toBe(200);
      const chgData = await chgRes.json();

      // Old token before rotation MUST fail (401/403)
      const oldTokCheck = await adminOverviewGet(
        new NextRequest('http://127.0.0.1:3000/api/admin/overview', {
          headers: { 'x-admin-token': claimData.adminToken },
        })
      );
      expect(oldTokCheck.status).toBe(401);

      // Logout revokes the new token's JTI immediately
      const logoutRes = await adminAuthPost(
        new NextRequest('http://127.0.0.1:3000/api/admin/auth', {
          method: 'POST',
          headers: { 'x-admin-token': chgData.adminToken },
          body: JSON.stringify({ action: 'logout' }),
        })
      );
      expect(logoutRes.status).toBe(200);

      const postLogoutOverview = await adminOverviewGet(
        new NextRequest('http://127.0.0.1:3000/api/admin/overview', {
          headers: { 'x-admin-token': chgData.adminToken },
        })
      );
      expect(postLogoutOverview.status).toBe(401);

      // Rate limiter: 5 failed login attempts trigger 429 with Retry-After
      const rlHeaders = { 'x-forwarded-for': '203.0.113.77' };
      for (let k = 0; k < 4; k++) {
        const failRes = await adminAuthPost(
          new NextRequest('http://127.0.0.1:3000/api/admin/auth', {
            method: 'POST',
            headers: rlHeaders,
            body: JSON.stringify({ action: 'login', passcode: 'BadPass123' }),
          })
        );
        expect(failRes.status).toBe(401);
      }
      const lockRes = await adminAuthPost(
        new NextRequest('http://127.0.0.1:3000/api/admin/auth', {
          method: 'POST',
          headers: rlHeaders,
          body: JSON.stringify({ action: 'login', passcode: 'BadPass123' }),
        })
      );
      expect(lockRes.status).toBe(429);
      expect(lockRes.headers.get('Retry-After')).toBeTruthy();

      const rlState = checkAdminAuthRateLimit(
        new NextRequest('http://127.0.0.1:3000/api/admin/auth', { headers: rlHeaders })
      );
      expect(rlState.allowed).toBe(false);
    } finally {
      if (prevEnvPass !== undefined) process.env.ADMIN_PASSCODE = prevEnvPass;
      if (prevEnvBoot !== undefined) process.env.ADMIN_BOOTSTRAP_TOKEN = prevEnvBoot;
      if (fs.existsSync(BOOT_FILE)) fs.unlinkSync(BOOT_FILE);
      if (fs.existsSync(RL_FILE)) fs.unlinkSync(RL_FILE);
    }
  });

  test('3. SQL RPC Hardening, Local Wallet Invariants & MANUAL Paper Position Monitoring', async () => {
    // Static check of supabase/schema.sql security & locking guarantees
    const sql = fs.readFileSync(path.join(process.cwd(), 'supabase', 'schema.sql'), 'utf8');
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.cx_apply_wallet_op');
    expect(sql).toContain('FROM PUBLIC, anon, authenticated');
    expect(sql).toContain('TO service_role');
    expect(sql).toContain('FOR UPDATE');
    expect(sql).toContain('INSUFFICIENT_BALANCE');
    expect(sql).toContain('INSUFFICIENT_AVAILABLE_MARGIN');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS public.cx_worker_locks');

    const uid = 'usr-v7-wallet';
    await repo.setInitialCapital(uid, 500);

    // Invalid opType rejected
    await expect(
      repo.applyWalletOp({
        userId: uid,
        idempotencyKey: 'bad-op-1',
        opType: 'HACK_OP',
        balanceDelta: 100,
        marginDelta: 0,
        realizedDelta: 0,
        feeDelta: 0,
        fundingDelta: 0,
        note: 'bad op',
      })
    ).rejects.toThrow('INVALID_OP_TYPE');

    // NaN delta rejected
    await expect(
      repo.applyWalletOp({
        userId: uid,
        idempotencyKey: 'nan-op-1',
        opType: 'CLOSE_PNL',
        balanceDelta: Number.NaN,
        marginDelta: 0,
        realizedDelta: 0,
        feeDelta: 0,
        fundingDelta: 0,
        note: 'nan',
      })
    ).rejects.toThrow('INVALID_NUMERIC_DELTA');

    // Unbacked debit rejected
    await expect(
      repo.applyWalletOp({
        userId: uid,
        idempotencyKey: 'overdraw-1',
        opType: 'SET_CAPITAL',
        balanceDelta: -1000,
        marginDelta: 0,
        realizedDelta: 0,
        feeDelta: 0,
        fundingDelta: 0,
        note: 'overdraw',
      })
    ).rejects.toThrow('INSUFFICIENT_BALANCE');

    // Margin overdraw rejected
    await expect(
      repo.applyWalletOp({
        userId: uid,
        idempotencyKey: 'margin-over-1',
        opType: 'OPEN_TRADE',
        balanceDelta: 0,
        marginDelta: 800,
        realizedDelta: 0,
        feeDelta: 0,
        fundingDelta: 0,
        note: 'margin over',
      })
    ).rejects.toThrow('INSUFFICIENT_AVAILABLE_MARGIN');

    // Concurrent idempotent operations apply exactly ONCE
    const [r1, r2] = await Promise.all([
      repo.applyWalletOp({
        userId: uid,
        idempotencyKey: 'idem-concurrent-1',
        opType: 'CLOSE_PNL',
        balanceDelta: 25,
        marginDelta: 0,
        realizedDelta: 25,
        feeDelta: 0,
        fundingDelta: 0,
        note: 'concurrent pnl',
      }),
      repo.applyWalletOp({
        userId: uid,
        idempotencyKey: 'idem-concurrent-1',
        opType: 'CLOSE_PNL',
        balanceDelta: 25,
        marginDelta: 0,
        realizedDelta: 25,
        feeDelta: 0,
        fundingDelta: 0,
        note: 'concurrent pnl',
      }),
    ]);
    expect([r1.applied, r2.applied].filter(Boolean).length).toBe(1);
    expect((await repo.getWallet(uid)).balanceUsdt).toBeCloseTo(525, 4);

    // MANUAL user with open paper trade MUST be included in getAllActiveAutoUsers() and monitored
    const manualUid = 'usr-v7-manual-monitored';
    await repo.setInitialCapital(manualUid, 1000);
    const settings = await repo.getBotSettings(manualUid);
    settings.autoTradeEnabled = false;
    settings.executionMode = 'MANUAL';
    await repo.saveBotSettings(settings);

    const openRes = await openPaperTrade({
      userId: manualUid,
      symbol: 'ETHUSDT',
      evaluation: makeEval(3000),
      markPrice: 3000,
      source: 'MANUAL',
    });
    expect(openRes.ok).toBe(true);
    expect(openRes.position).toBeDefined();

    const monitoredUsers = await repo.getAllActiveAutoUsers();
    expect(monitoredUsers).toContain(manualUid);

    // Trigger SL hit via monitorPositionWithMarket even while user is MANUAL
    const pos = openRes.position!;
    const closed = await monitorPositionWithMarket({
      userId: manualUid,
      pos,
      markPrice: pos.stopLoss - 5,
      lastPrice: pos.stopLoss - 5,
    });
    expect(closed.status).toBe('CLOSED');
  });

  test('4. Live Trading Integrity: Server-side recompute, Futures SL fail-safe -> Emergency Close / Lock, Staleness & Order Lifecycle', async () => {
    const uid = 'usr-v7-live-integrity';
    const plans = await platformRepo.listPlans(true);
    const proPlan = plans.find((p) => p.code === 'PRO_30D')!;
    const batch = await generateActivationCodesBatch({
      actorUserId: 'admin-owner',
      planId: proPlan.id,
      tierType: 'paid',
      durationDays: 30,
      count: 1,
    });
    await activateCodeForUser({ userId: uid, rawCode: batch.created[0].rawCode, deviceId: 'dev-v7-1' });

    let slShouldFail = false;
    let emergencyCloseShouldFail = false;
    let limitOrderStatusOnExchange: 'NEW' | 'FILLED' | 'PARTIALLY_FILLED' = 'NEW';
    let recentTradesToReturn: any[] = [];
    let openExchangePositions: any[] = [];
    const placedOrders: any[] = [];

    const mockFetch: HttpFetchLike = async (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/time')) {
        return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      }
      if (u.pathname.endsWith('/exchangeInfo')) {
        return new Response(
          JSON.stringify({
            symbols: ['BTCUSDT', 'ETHUSDT'].map((sym) => ({
              symbol: sym,
              filters: [
                { filterType: 'PRICE_FILTER', tickSize: '0.10' },
                { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '100' },
                { filterType: 'MIN_NOTIONAL', notional: '5' },
              ],
            })),
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/premiumIndex')) {
        const sym = u.searchParams.get('symbol') || 'BTCUSDT';
        const px = sym === 'ETHUSDT' ? '3000' : '60000';
        return new Response(JSON.stringify({ symbol: sym, markPrice: px, time: Date.now() }), { status: 200 });
      }
      if (u.pathname.endsWith('/fapi/v2/account')) {
        return new Response(
          JSON.stringify({
            canTrade: true,
            canWithdraw: false,
            totalWalletBalance: '2000',
            availableBalance: '1800',
            totalUnrealizedProfit: '0',
            assets: [{ asset: 'USDT', walletBalance: '2000', availableBalance: '1800', unrealizedProfit: '0' }],
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/positionRisk')) {
        return new Response(JSON.stringify(openExchangePositions), { status: 200 });
      }
      if (u.pathname.endsWith('/openOrders') || u.pathname.endsWith('/openAlgoOrders')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (u.pathname.endsWith('/leverage')) {
        return new Response(JSON.stringify({ leverage: 5 }), { status: 200 });
      }
      if (u.pathname.endsWith('/userTrades')) {
        return new Response(JSON.stringify(recentTradesToReturn), { status: 200 });
      }
      if (u.pathname.endsWith('/algoOrder') && init?.method === 'POST') {
        const type = u.searchParams.get('type') || 'STOP_MARKET';
        if (type === 'STOP_MARKET' && slShouldFail) {
          return new Response(JSON.stringify({ code: -2021, msg: 'Order would immediately trigger' }), { status: 400 });
        }
        const algoId = 900000 + placedOrders.length;
        const rec = {
          algoId,
          orderId: algoId,
          clientAlgoId: u.searchParams.get('clientAlgoId') || `cid-${placedOrders.length}`,
          symbol: u.searchParams.get('symbol') || 'BTCUSDT',
          side: u.searchParams.get('side') || 'SELL',
          orderType: type,
          algoStatus: 'NEW',
          quantity: u.searchParams.get('quantity') || '0.010',
          triggerPrice: u.searchParams.get('triggerPrice') || '59000',
          reduceOnly: true,
        };
        placedOrders.push(rec);
        return new Response(JSON.stringify(rec), { status: 200 });
      }
      if (u.pathname.endsWith('/algoOrder') && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ algoStatus: 'CANCELED' }), { status: 200 });
      }
      if (u.pathname.endsWith('/order') && init?.method === 'POST') {
        const type = u.searchParams.get('type') || 'MARKET';
        const reduceOnly = u.searchParams.get('reduceOnly') === 'true';
        if (type === 'STOP_MARKET' && slShouldFail) {
          return new Response(JSON.stringify({ code: -2021, msg: 'Order would immediately trigger' }), { status: 400 });
        }
        if (type === 'MARKET' && reduceOnly && emergencyCloseShouldFail) {
          return new Response(JSON.stringify({ code: -1001, msg: 'Emergency close failed' }), { status: 500 });
        }
        const rec = {
          orderId: 800000 + placedOrders.length,
          clientOrderId: u.searchParams.get('newClientOrderId') || `cid-${placedOrders.length}`,
          symbol: u.searchParams.get('symbol') || 'BTCUSDT',
          side: u.searchParams.get('side') || 'BUY',
          type,
          status: type === 'MARKET' ? 'FILLED' : 'NEW',
          origQty: u.searchParams.get('quantity') || '0.010',
          executedQty: type === 'MARKET' ? u.searchParams.get('quantity') || '0.010' : '0',
          avgPrice: '60000',
        };
        placedOrders.push(rec);
        return new Response(JSON.stringify(rec), { status: 200 });
      }
      if (u.pathname.endsWith('/order') && init?.method === 'GET') {
        const execQty =
          limitOrderStatusOnExchange === 'FILLED'
            ? '0.010'
            : limitOrderStatusOnExchange === 'PARTIALLY_FILLED'
              ? '0.005'
              : '0';
        return new Response(
          JSON.stringify({
            orderId: u.searchParams.get('orderId') || '777111',
            clientOrderId: u.searchParams.get('origClientOrderId') || 'lim-cid-1',
            symbol: 'BTCUSDT',
            side: 'BUY',
            type: 'LIMIT',
            status: limitOrderStatusOnExchange,
            origQty: '0.010',
            executedQty: execQty,
            avgPrice: execQty !== '0' ? '59800' : '0',
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/order') && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ status: 'CANCELED' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const connRes = await liveEngine.connectAndSaveExchange(
      {
        userId: uid,
        exchange: 'binance',
        marketType: 'futures',
        isTestnet: true,
        apiKey: 'GOOD_V7_BIN_KEY_12345',
        apiSecret: 'GOOD_V7_BIN_SEC_12345',
        saveOnSuccess: true,
      },
      mockFetch
    );
    expect(connRes.ok).toBe(true);
    const conn = connRes.connection!;

    const swRes = await liveEngine.switchTradingMode(
      { userId: uid, targetMode: 'LIVE', connectionId: conn.id, confirmLive: true },
      mockFetch
    );
    expect(swRes.ok).toBe(true);

    // 4a. Guard rejects stale feed (>15s) and mismatched exchange priceSource
    const access = await getUserAccessState(uid);
    const liveCfg = await platformRepo.getLiveSettings(uid);
    const snap = await platformRepo.getLiveSnapshot(uid, conn.id);
    const rules = {
      symbol: 'BTCUSDT',
      exchangeSymbol: 'BTCUSDT',
      tickSize: 0.1,
      stepSize: 0.001,
      minQty: 0.001,
      minNotional: 5,
      contractSize: 1,
      maxLeverage: 20,
    };

    const staleGuard = evaluateLiveOrderGuard({
      access,
      liveSettings: liveCfg,
      connection: conn,
      snapshot: snap,
      existingPositions: [],
      existingOrders: [],
      symbol: 'BTCUSDT',
      evaluation: makeEval(60000),
      rules,
      markPrice: 60000,
      feedTs: Date.now() - 25_000,
      priceSource: 'binance:futures',
      clientOrderId: 'stale-cid-1',
    });
    expect(staleGuard.allowed).toBe(false);

    const mismatchGuard = evaluateLiveOrderGuard({
      access,
      liveSettings: liveCfg,
      connection: conn,
      snapshot: snap,
      existingPositions: [],
      existingOrders: [],
      symbol: 'BTCUSDT',
      evaluation: makeEval(60000),
      rules,
      markPrice: 60000,
      feedTs: Date.now(),
      priceSource: 'mexc:futures',
      clientOrderId: 'mismatch-cid-1',
    });
    expect(mismatchGuard.allowed).toBe(false);

    // 4b. Server-side recomputation in /api/live-trading ignores forged body.evaluation when Binance data fails/unavailable
    const origFetch = globalThis.fetch;
    const userTok = signSessionToken(uid, undefined, { role: 'user' });
    try {
      // Return empty/insufficient klines so server recomputation fails regardless of forged body.evaluation
      globalThis.fetch = (async (input: any) => {
        const u = String(input);
        if (u.includes('/klines')) return new Response(JSON.stringify([]), { status: 200 });
        if (u.includes('/premiumIndex')) {
          return new Response(JSON.stringify([{ symbol: 'BTCUSDT', markPrice: '60000', indexPrice: '60000', lastFundingRate: '0.0001', nextFundingTime: Date.now() + 3600000 }]), { status: 200 });
        }
        return mockFetch(u, undefined);
      }) as any;

      const forgedReq = new NextRequest('http://127.0.0.1:3000/api/live-trading', {
        method: 'POST',
        headers: { authorization: `Bearer ${userTok}` },
        body: JSON.stringify({
          action: 'execute_live',
          symbol: 'BTCUSDT',
          evaluation: makeEval(60000), // forged permissive evaluation
        }),
      });
      const forgedRes = await liveTradingPost(forgedReq);
      expect(forgedRes.status).toBe(400);
    } finally {
      globalThis.fetch = origFetch;
    }

    // 4c. Futures SL failure -> immediate Emergency Close (position closed, fail-safe triggered)
    slShouldFail = true;
    emergencyCloseShouldFail = false;
    recentTradesToReturn = [
      { orderId: '800000', price: '60000', qty: '0.010', commission: '0.24', commissionAsset: 'USDT', realizedPnl: '0', time: Date.now() },
    ];
    const slFailRes = await liveEngine.executeLiveSignal(
      {
        userId: uid,
        symbol: 'BTCUSDT',
        evaluation: makeEval(60000),
        markPrice: 60000,
        feedTs: Date.now(),
        priceSource: 'binance:futures',
        clientOrderId: 'sl-fail-close-1',
      },
      mockFetch
    );
    expect(slFailRes.ok).toBe(false);
    expect(slFailRes.position?.status).toBe('CLOSED');
    expect(slFailRes.position?.protectionStatus).toBe('UNPROTECTED');

    // 4d. Both SL AND Emergency Close fail -> triggers liveEmergencyStopped lock!
    slShouldFail = true;
    emergencyCloseShouldFail = true;
    const doubleFailRes = await liveEngine.executeLiveSignal(
      {
        userId: uid,
        symbol: 'ETHUSDT',
        evaluation: makeEval(3000),
        markPrice: 3000,
        feedTs: Date.now(),
        priceSource: 'binance:futures',
        clientOrderId: 'sl-double-fail-1',
      },
      mockFetch
    );
    expect(doubleFailRes.ok).toBe(false);
    expect((await platformRepo.getLiveSettings(uid)).liveEmergencyStopped).toBe(true);

    // Clear emergency and test real fee & feeUnknown tracking + LIMIT expiry cancel-vs-fill race
    const cfgClear = await platformRepo.getLiveSettings(uid);
    cfgClear.liveEmergencyStopped = false;
    cfgClear.liveEmergencyReason = null;
    await platformRepo.saveLiveSettings(cfgClear);

    // Verify Binance adapter computes real USDT fees from userTrades and marks feeUnknown when absent
    const binAdapter = new BinanceExchangeAdapter('futures', mockFetch);
    recentTradesToReturn = [
      { orderId: '800005', price: '60000', qty: '0.010', commission: '0.30', commissionAsset: 'USDT', realizedPnl: '0', time: Date.now() },
    ];
    const fillWithFee = await binAdapter.fetchOrderFills(
      { apiKey: 'k', apiSecret: 's', isTestnet: true },
      { symbol: 'BTCUSDT', exchangeOrderId: '800005' }
    );
    expect(fillWithFee?.feeUsdt).toBeCloseTo(0.3, 4);
    expect(fillWithFee?.feeUnknown).toBe(false);

    recentTradesToReturn = [
      { orderId: '800006', price: '60000', qty: '0.010', commission: '0.001', commissionAsset: 'BNB', realizedPnl: '0', time: Date.now() },
    ];
    const fillUnknownFee = await binAdapter.fetchOrderFills(
      { apiKey: 'k', apiSecret: 's', isTestnet: true },
      { symbol: 'BTCUSDT', exchangeOrderId: '800006' }
    );
    expect(fillUnknownFee?.feeUnknown).toBe(true);

    // LIMIT order expired on clock, but exchange reports FILLED -> opens position instead of canceling!
    slShouldFail = false;
    emergencyCloseShouldFail = false;
    recentTradesToReturn = [
      { orderId: '777111', price: '59800', qty: '0.010', commission: '0.12', commissionAsset: 'USDT', realizedPnl: '0', time: Date.now() },
    ];
    await platformRepo.saveLiveOrder({
      id: 'lord-limit-race-1',
      userId: uid,
      connectionId: conn.id,
      exchange: 'binance',
      marketType: 'futures',
      symbol: 'BTCUSDT',
      clientOrderId: 'lim-race-cid-1',
      exchangeOrderId: '777111',
      side: 'BUY',
      orderType: 'LIMIT',
      purpose: 'ENTRY',
      status: 'NEW',
      price: 59800,
      qty: 0.01,
      executedQty: 0,
      feeUsdt: 0,
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
      createdAt: new Date(Date.now() - 120_000).toISOString(),
      updatedAt: new Date().toISOString(),
      meta: { stopLoss: 59000, takeProfit: 61500, leverage: 5 },
    });
    limitOrderStatusOnExchange = 'FILLED';
    await liveEngine.syncOpenOrdersAndPositions(uid, mockFetch);
    const ordersAfterRace = await platformRepo.listLiveOrders(uid, 50);
    const raceOrd = ordersAfterRace.find((o) => o.id === 'lord-limit-race-1');
    expect(raceOrd?.status).toBe('FILLED');
    const posAfterRace = (await platformRepo.listLivePositions(uid)).find(
      (p) => p.status === 'OPEN' && p.meta?.entryOrderId === 'lord-limit-race-1'
    );
    expect(posAfterRace).toBeDefined();
    expect(posAfterRace?.protectionStatus).toBe('ACTIVE_PROTECTED');

    // monitorLivePositions MUST ignore mismatched exchange prices and stale (>20s) prices
    await liveEngine.monitorLivePositions(
      uid,
      {
        'mexc:futures:BTCUSDT': { mark: 50000, ts: Date.now(), source: 'mexc:futures' },
        'binance:futures:BTCUSDT': { mark: 50000, ts: Date.now() - 30_000, source: 'binance:futures' },
      },
      mockFetch
    );
    const stillOpen = (await platformRepo.listLivePositions(uid)).find((p) => p.id === posAfterRace!.id);
    expect(stillOpen?.status).toBe('OPEN');

    // Fresh matching-exchange price crossing SL closes position
    await liveEngine.monitorLivePositions(
      uid,
      {
        'binance:futures:BTCUSDT': { mark: 58900, ts: Date.now(), source: 'binance:futures' },
      },
      mockFetch
    );
    const closedByMonitor = (await platformRepo.listLivePositions(uid)).find((p) => p.id === posAfterRace!.id);
    expect(closedByMonitor?.status).toBe('CLOSED');

    // External close reconciliation when no confirmed trades exist marks feeUnknown: true
    await platformRepo.saveLivePosition({
      id: 'lpos-ext-close-1',
      userId: uid,
      connectionId: conn.id,
      exchange: 'binance',
      marketType: 'futures',
      isTestnet: true,
      symbol: 'SOLUSDT',
      side: 'LONG',
      status: 'OPEN',
      qty: 1,
      remainingQty: 1,
      entryPrice: 150,
      markPrice: 150,
      stopLoss: 140,
      takeProfit: 170,
      liqPrice: null,
      leverage: 3,
      marginUsdt: 50,
      unrealizedPnlUsdt: 0,
      realizedPnlUsdt: 0,
      feesUsdt: 0,
      protectionStatus: 'ACTIVE_PROTECTED',
      score: 0,
      managedAfterLiveOff: true,
      openedAt: new Date().toISOString(),
    });
    openExchangePositions = [];
    recentTradesToReturn = [];
    await liveEngine.syncLiveAccount(uid, conn.id, mockFetch);
    const extPos = (await platformRepo.listLivePositions(uid)).find((p) => p.id === 'lpos-ext-close-1');
    expect(extPos?.status).toBe('CLOSED');
    expect(extPos?.feeUnknown).toBe(true);

    // Also verify MEXC Futures adapter sends STOP_MARKET as plan order path
    let mexcPlanCalled = false;
    const mexcAdapter = new MexcExchangeAdapter('futures', async (url) => {
      if (String(url).includes('/planorder/place')) mexcPlanCalled = true;
      if (String(url).includes('/contract/detail')) {
        return new Response(
          JSON.stringify({ success: true, code: 0, data: { symbol: 'BTC_USDT', priceUnit: 0.1, volUnit: 1, minVol: 1, maxVol: 1000, contractSize: 0.001 } }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ success: true, code: 0, data: 'plan-ord-1' }), { status: 200 });
    });
    await mexcAdapter.placeOrder(
      { apiKey: 'k', apiSecret: 's', isTestnet: false },
      { symbol: 'BTCUSDT', side: 'SELL', orderType: 'STOP_MARKET', qty: 0.01, stopPrice: 59000, clientOrderId: 'mx-sl-1' }
    );
    expect(mexcPlanCalled).toBe(true);
  });

  test('5. Quantitative Backtest: Zero IS/OOS Boundary Crossing, Rolling Folds, RiskOfRuin & Negative-OOS Guard', async () => {
    const candles = makeSyntheticCandles(4000);
    const res = await runBacktest(
      candles,
      { trigger: '15m', setup: '1h', trend: '4h', htf: '1d', label: 'EARLY' },
      { sym: 'BTCUSDT', tick: 0.1, step: 0.001, minQty: 0.001 },
      { mode: 'early', earlyTriggerTf: '15m' },
      { sym: 'BTCUSDT' }
    );

    const splitTs = res.walkForward.splitTs;
    // Strict IS/OOS isolation: NO trade opens before splitTs and closes at/after splitTs
    const crossingTrades = res.trades.filter(
      (t) => t.t0 < splitTs && t.tEnd !== null && t.tEnd >= splitTs
    );
    expect(crossingTrades.length).toBe(0);

    // Rolling Walk-Forward Folds populated
    expect(Array.isArray(res.walkForward.folds)).toBe(true);
    expect(res.walkForward.folds.length).toBeGreaterThanOrEqual(1);

    // Check negative OOS cannot emit positive stability conclusion
    const fakeIs: SimulatedTrade[] = Array.from({ length: 5 }, (_, idx) => ({
      id: `is-${idx}`,
      sym: 'BTCUSDT',
      dir: 1,
      type: 'MARKET',
      tier: 'STRONG',
      score: 85,
      entry: 100,
      stop: 95,
      stopCur: 95,
      risk: 5,
      feeR: 0.05,
      tps: [],
      status: 'CLOSED',
      t0: 1000 + idx,
      tFill: 1000 + idx,
      tEnd: 2000 + idx,
      expireAt: 5000,
      lastT: 2000 + idx,
      realized: 2,
      remaining: 0,
      maxFav: 2,
      maxAdv: -0.2,
      outcome: 'TP2',
      exitPrice: 110,
      R: 1.5,
      bars: 5,
      fundingR: 0,
      isOos: false,
    }));
    const fakeOosNeg: SimulatedTrade[] = Array.from({ length: 5 }, (_, idx) => ({
      ...fakeIs[0],
      id: `oos-${idx}`,
      R: -1.1,
      outcome: 'SL',
      isOos: true,
    }));
    const oosNegStats = calcBacktestStats(fakeOosNeg);
    expect(oosNegStats.riskOfRuin).toBe(100);
    expect(oosNegStats.sumR).toBeLessThan(0);

    // Extreme fee/slip backtest forcing negative OOS must mark degraded = true and never positive note
    const highFeeRes = await runBacktest(
      candles,
      { trigger: '15m', setup: '1h', trend: '4h', htf: '1d', label: 'EARLY' },
      { sym: 'BTCUSDT', tick: 0.1, step: 0.001, minQty: 0.001 },
      { mode: 'early', earlyTriggerTf: '15m', takerFee: 0.02, makerFee: 0.02, slip: 0.01 },
      { sym: 'BTCUSDT' }
    );
    if (highFeeRes.walkForward.outOfSample.n >= 3 && highFeeRes.walkForward.outOfSample.sumR <= 0) {
      expect(highFeeRes.walkForward.degraded).toBe(true);
      expect(highFeeRes.walkForward.note).not.toContain('ثبات جيد');
    }
  });

  test('6. Distributed Worker Lock Lease & Zero Gemini Static Scan', async () => {
    const lockOkA = await repo.acquireWorkerLock('main-worker', 'worker-A', 30_000);
    expect(lockOkA).toBe(true);

    // Different worker blocked while lease active
    const lockOkB = await repo.acquireWorkerLock('main-worker', 'worker-B', 30_000);
    expect(lockOkB).toBe(false);

    // Same worker cannot bypass TTL via acquireWorkerLock, must renew via renewWorkerLock
    const reAcquireA = await repo.acquireWorkerLock('main-worker', 'worker-A', 30_000);
    expect(reAcquireA).toBe(false);
    const renewA = await repo.renewWorkerLock('main-worker', 'worker-A', 30_000);
    expect(renewA).toBe(true);

    await repo.releaseWorkerLock('main-worker', 'worker-A');
    const lockOkBAfterRelease = await repo.acquireWorkerLock('main-worker', 'worker-B', 30_000);
    expect(lockOkBAfterRelease).toBe(true);
    await repo.releaseWorkerLock('main-worker', 'worker-B');

    // Static Zero-Gemini check across config & codebase
    const pkg = fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8');
    const meta = fs.readFileSync(path.join(process.cwd(), 'metadata.json'), 'utf8');
    const envEx = fs.readFileSync(path.join(process.cwd(), '.env.example'), 'utf8');
    expect(pkg).not.toContain('@google/genai');
    expect(meta).not.toContain('GEMINI');
    expect(envEx).not.toContain('GEMINI_API_KEY');
  });
});
