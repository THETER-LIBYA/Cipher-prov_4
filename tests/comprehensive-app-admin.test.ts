import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';

delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

import { adminService } from '../backend/server/admin-service';
import {
  ADMIN_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  ensureAdminBootstrapToken,
  signSessionToken,
} from '../backend/server/auth-guard';
import { liveEngine } from '../backend/server/live-engine';
import { __resetPlatformLocalStoreForTests, __resetPlatformSupabaseCacheForTests, platformRepo } from '../backend/server/platform-repo';
import { openPaperTrade } from '../backend/server/portfolio-guard';
import { __resetLocalStoreForTests, __setSupabaseAdminForTests } from '../backend/server/repository';
import { POST as adminAuthPost, GET as adminAuthGet } from '../app/api/admin/auth/route';
import { POST as adminCodesPost } from '../app/api/admin/codes/route';
import { POST as adminFinancePost, GET as adminFinanceGet } from '../app/api/admin/finance/route';
import { POST as adminPlansPost } from '../app/api/admin/plans/route';
import { POST as adminUsersPost, GET as adminUsersGet } from '../app/api/admin/users/route';
import { GET as adminOverviewGet } from '../app/api/admin/overview/route';
import { GET as adminAuditGet } from '../app/api/admin/audit/route';
import { GET as authSessionGet } from '../app/api/auth/session/route';
import { POST as activationPost, GET as activationGet } from '../app/api/activation/route';
import { POST as autoTradePost } from '../app/api/auto-trade/route';
import { POST as exchangesPost } from '../app/api/exchanges/route';
import { GET as healthGet } from '../app/api/health/route';
import { GET as liveTradingGet, POST as liveTradingPost } from '../app/api/live-trading/route';
import { GET as notificationsGet, PATCH as notificationsPatch, POST as notificationsPost } from '../app/api/notifications/route';
import { GET as portfolioGet, POST as portfolioPost } from '../app/api/portfolio/route';
import { GET as signalsGet, POST as signalsPost } from '../app/api/signals/route';
import { GET as analyticsGet } from '../app/api/analytics/route';
import { DEFAULTS, MODES, prepare } from '../shared/cx-engine/analyzer';
import { runBacktest } from '../shared/cx-engine/backtest';
import { computeOrderFlowSnapshot } from '../shared/cx-engine/orderflow';
import { evaluate } from '../shared/cx-engine/planner';
import { detectMomentumReversalSignal } from '../shared/cx-engine/smart-tp';
import type {
  Candle,
  OrderBookAnalysis,
  SignalEvaluation,
  SubscriptionRecord,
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

function makeReq(
  url: string,
  opts?: { method?: string; body?: unknown; userToken?: string; adminToken?: string }
) {
  const headers: Record<string, string> = {
    host: 'localhost:3000',
    origin: 'http://localhost:3000',
  };
  if (opts?.body !== undefined) headers['content-type'] = 'application/json';
  const cookies: string[] = [];
  if (opts?.userToken) {
    headers['authorization'] = `Bearer ${opts.userToken}`;
    cookies.push(`${SESSION_COOKIE_NAME}=${opts.userToken}`);
  }
  if (opts?.adminToken) {
    headers['x-admin-token'] = opts.adminToken;
    cookies.push(`${ADMIN_COOKIE_NAME}=${opts.adminToken}`);
  }
  if (cookies.length) headers['cookie'] = cookies.join('; ');
  return new NextRequest(url, {
    method: opts?.method || 'GET',
    headers,
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

function buildSyntheticCandles(
  count: number,
  stepMs: number,
  endMs: number,
  trendPerBar = 1.2
): Candle[] {
  const out: Candle[] = [];
  const startMs = endMs - count * stepMs;
  let px = 60000;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.35) * 95;
    const o = px;
    const c = Math.max(100, o + trendPerBar * 16 + wave * 0.45);
    const hi = Math.max(o, c) + 65 + Math.abs(Math.cos(i)) * 40;
    const lo = Math.min(o, c) - 60 - Math.abs(Math.sin(i)) * 35;
    const v = 1200 + (i % 9) * 180;
    const bv = v * (c >= o ? 0.62 : 0.38);
    out.push({
      t: startMs + i * stepMs,
      o,
      h: hi,
      l: lo,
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

const BTC_META: SymbolMeta = {
  sym: 'BTCUSDT',
  base: 'BTC',
  tick: 0.1,
  step: 0.001,
  minQty: 0.001,
  minNotional: 5,
};

function makeBook(mid: number): OrderBookAnalysis {
  return {
    imb05: 0.25,
    bandPct: 0.5,
    spreadBps: 2.1,
    bid05: 250_000,
    ask05: 180_000,
    bidWall: null,
    askWall: null,
    bids: [[mid - 2.5, 12], [mid - 7.5, 24]],
    asks: [[mid + 2.5, 8], [mid + 7.5, 16]],
    mid,
    t: Date.now(),
  };
}

let claimedAdminToken = '';

describe('Comprehensive App, Admin, Strategy & CSS Audit Tests', () => {
  beforeAll(async () => {
    __setSupabaseAdminForTests(undefined);
    await __resetPlatformLocalStoreForTests();
    await __resetLocalStoreForTests();
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    for (const name of TRACKED_FILES) {
      const p = path.join(DATA_DIR, name);
      backups[name] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  afterAll(async () => {
    __setSupabaseAdminForTests(undefined);
    await __resetPlatformLocalStoreForTests();
    await __resetLocalStoreForTests();
    for (const name of TRACKED_FILES) {
      const p = path.join(DATA_DIR, name);
      const val = backups[name];
      if (val !== null && val !== undefined) {
        fs.writeFileSync(p, val, 'utf8');
      } else if (fs.existsSync(p)) {
        fs.unlinkSync(p);
      }
    }
  });

  test('1. Admin Auth & Security: enforces >=8 char passcode, bootstrap setup, rotation, and isolates user tokens', async () => {
    const statusBefore = await adminAuthGet(makeReq('http://localhost:3000/api/admin/auth'));
    const statusJson = await statusBefore.json();
    expect(statusJson.setupRequired).toBe(true);
    expect(statusJson.authenticated).toBe(false);

    const bootstrap = ensureAdminBootstrapToken();
    const shortRes = await adminAuthPost(
      makeReq('http://localhost:3000/api/admin/auth', {
        method: 'POST',
        body: { action: 'claim_setup', passcode: '123456', bootstrapToken: bootstrap },
      })
    );
    expect(shortRes.status).toBe(400);

    const okSetup = await adminAuthPost(
      makeReq('http://localhost:3000/api/admin/auth', {
        method: 'POST',
        body: { action: 'claim_setup', passcode: 'AdminStrong#2026', bootstrapToken: bootstrap },
      })
    );
    expect(okSetup.status).toBe(200);
    const setupJson = await okSetup.json();
    expect(setupJson.ok).toBe(true);
    expect(typeof setupJson.adminToken).toBe('string');
    claimedAdminToken = setupJson.adminToken;

    // Trader token MUST NOT access /api/admin/overview
    const traderTok = signSessionToken('usr-not-admin');
    const deniedOverview = await adminOverviewGet(
      makeReq('http://localhost:3000/api/admin/overview', { userToken: traderTok })
    );
    expect([401, 403]).toContain(deniedOverview.status);

    // Valid admin token accesses overview + audit
    const allowedOverview = await adminOverviewGet(
      makeReq('http://localhost:3000/api/admin/overview', { adminToken: setupJson.adminToken })
    );
    expect(allowedOverview.status).toBe(200);
    const ovJson = await allowedOverview.json();
    expect(ovJson.ok).toBe(true);
    expect(ovJson.monitoring).toBeDefined();
  });

  test('2. Admin Service Fixes: active subscription precedence, code regenerate failure guard, trimmed userId payment & read-only live balances', async () => {
    const adminToken = claimedAdminToken;
    const plans = await platformRepo.listPlans(true);
    const proPlan = plans.find((p) => p.code === 'PRO_30D') || plans[0];
    expect(proPlan).toBeDefined();

    // Active subscription precedence over an earlier-saved cancelled/expired one
    const uid = 'usr-sub-precedence-1';
    await platformRepo.getOrCreateProfile(uid);
    const now = Date.now();
    const oldSub: SubscriptionRecord = {
      id: 'sub-old-cancel',
      userId: uid,
      planId: proPlan.id,
      status: 'CANCELLED',
      tierType: 'paid',
      startedAt: new Date(now - 60 * 86_400_000).toISOString(),
      expiresAt: new Date(now - 30 * 86_400_000).toISOString(),
      autoRenew: false,
      devicesUsed: [],
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    };
    const activeSub: SubscriptionRecord = {
      id: 'sub-cur-active',
      userId: uid,
      planId: proPlan.id,
      status: 'ACTIVE',
      tierType: 'paid',
      startedAt: new Date(now - 86_400_000).toISOString(),
      expiresAt: new Date(now + 29 * 86_400_000).toISOString(),
      autoRenew: false,
      devicesUsed: [],
      createdAt: new Date(now - 86_400_000).toISOString(),
      updatedAt: new Date(now - 86_400_000).toISOString(),
    };
    // Save active first, cancelled second (cancelled would be element 0 in unshift order)
    await platformRepo.saveSubscription(activeSub);
    await platformRepo.saveSubscription(oldSub);

    const listedUsers = await adminService.listUsersDetailed();
    const matched = listedUsers.find((u) => u.profile.userId === uid);
    expect(matched?.subscription?.id).toBe('sub-cur-active');
    expect(matched?.subscription?.status).toBe('ACTIVE');

    // Code regenerate must gracefully return error if referenced plan does not exist
    const dummyPlanCodeRes = await adminCodesPost(
      makeReq('http://localhost:3000/api/admin/codes', {
        method: 'POST',
        adminToken,
        body: { action: 'generate_batch', planId: proPlan.id, count: 1, durationDays: 14 },
      })
    );
    const dummyCodeJson = await dummyPlanCodeRes.json();
    expect(dummyCodeJson.ok).toBe(true);
    const codeId = dummyCodeJson.generated[0].id;
    const savedCode = await platformRepo.findCodeById(codeId);
    await platformRepo.saveCode({ ...savedCode!, planId: 'plan-deleted-missing' });

    const regenRes = await adminService.manageCode({
      actorUserId: 'admin-root',
      codeId,
      action: 'regenerate',
    });
    expect(regenRes.ok).toBe(false);
    expect(regenRes.error).toBeDefined();

    const finBefore = await (
      await adminFinanceGet(makeReq('http://localhost:3000/api/admin/finance', { adminToken }))
    ).json();
    const baseRev = Number(finBefore.summary?.revenueAllTimeUsd || 0);

    // recordManualPayment stores trimmed userId and separates Paid vs Promotional
    const payRes = await adminFinancePost(
      makeReq('http://localhost:3000/api/admin/finance', {
        method: 'POST',
        adminToken,
        body: {
          userId: `  ${uid}  `,
          planId: proPlan.id,
          amountUsd: 79,
          paymentType: 'Paid',
          paymentSource: 'stripe_manual',
          transactionRef: 'TXN-TEST-79',
        },
      })
    );
    const payJson = await payRes.json();
    expect(payJson.ok).toBe(true);
    expect(payJson.payment.userId).toBe(uid);

    const promoRes = await adminFinancePost(
      makeReq('http://localhost:3000/api/admin/finance', {
        method: 'POST',
        adminToken,
        body: {
          userId: uid,
          amountUsd: 100,
          paymentType: 'Promotional',
        },
      })
    );
    const promoJson = await promoRes.json();
    expect(promoJson.payment.amountUsd).toBe(0);

    const finOverview = await (
      await adminFinanceGet(makeReq('http://localhost:3000/api/admin/finance', { adminToken }))
    ).json();
    expect(finOverview.summary.revenueAllTimeUsd).toBeCloseTo(baseRev + 79, 2);

    // Block live balance edit from admin
    const editBalRes = await adminUsersPost(
      makeReq('http://localhost:3000/api/admin/users', {
        method: 'POST',
        adminToken,
        body: { targetUserId: uid, totalBalanceUsdt: 999999 },
      })
    );
    expect(editBalRes.status).toBe(403);
  });

  test('3. Full Trader End-to-End Flow: Session, Activation, Portfolio, Auto-Trade, Signals, Notifications, Exchange MEXC Guard & Suspend Cascade', async () => {
    const adminToken = claimedAdminToken;

    // Create plan + activation code
    const planRes = await adminPlansPost(
      makeReq('http://localhost:3000/api/admin/plans', {
        method: 'POST',
        adminToken,
        body: {
          code: 'E2E_GOLD',
          name: 'E2E Gold',
          nameAr: 'باقة الاختبار الشامل',
          priceUsd: 99,
          durationDays: 30,
          allowLive: true,
          allowAutoTrade: true,
          allowedExchanges: ['binance', 'mexc'],
        },
      })
    );
    const planJson = await planRes.json();
    expect(planJson.ok).toBe(true);

    const codeRes = await adminCodesPost(
      makeReq('http://localhost:3000/api/admin/codes', {
        method: 'POST',
        adminToken,
        body: {
          action: 'generate_batch',
          planId: planJson.plan.id,
          tierType: 'paid',
          durationDays: 30,
          count: 1,
        },
      })
    );
    const rawCode = (await codeRes.json()).generated[0].rawCode;

    // Issue trader session (token is returned strictly via HttpOnly cookie)
    const sessRes = await authSessionGet(makeReq('http://localhost:3000/api/auth/session?issue=1'));
    const sessJson = await sessRes.json();
    expect(sessJson.ok).toBe(true);
    const userToken = sessRes.cookies.get(SESSION_COOKIE_NAME)?.value as string;
    expect(typeof userToken).toBe('string');
    expect(userToken.length).toBeGreaterThan(20);
    const userId = sessJson.userId as string;

    // Activate code
    const actRes = await activationPost(
      makeReq('http://localhost:3000/api/activation', {
        method: 'POST',
        userToken,
        body: { action: 'activate', code: rawCode, deviceId: 'dev-e2e-1', displayName: 'متداول اختبار' },
      })
    );
    const actJson = await actRes.json();
    expect(actJson.ok).toBe(true);

    const accessCheck = await (
      await activationGet(makeReq('http://localhost:3000/api/activation', { userToken }))
    ).json();
    expect(accessCheck.access.hasAccess).toBe(true);
    expect(accessCheck.access.gateReason).toBe('ACTIVE');
    expect(accessCheck.access.capabilities.allowLive).toBe(true);

    // Paper portfolio capital update + open & close paper trade + analytics + signals + notifications + health
    const setCapRes = await portfolioPost(
      makeReq('http://localhost:3000/api/portfolio', {
        method: 'POST',
        userToken,
        body: { action: 'set_initial_capital', initialCapitalUsdt: 15000 },
      })
    );
    expect(setCapRes.status).toBe(200);

    const mockEval = {
      i: 200,
      t: Date.now() - 60_000,
      tClose: Date.now(),
      price: 65000,
      atr: 450,
      atrp: 0.69,
      dir: 1,
      net: 0.86,
      score: 86,
      rawScore: 86,
      aligned: 5,
      parts: [],
      gates: [],
      warns: [],
      cap: null,
      regime: { type: 'trend', label: 'ترند صاعد', atrPct: 55, adx: 28, squeeze: false, ttmSqueeze: false, squeezeFired: false, dir: 1 },
      regimeHTF: { type: 'trend', label: 'ترند صاعد', atrPct: 55, adx: 28, squeeze: false, ttmSqueeze: false, squeezeFired: false, dir: 1 },
      tf: { trigger: '15m', setup: '1h', trend: '4h', htf: '1d' },
      state: { trigger: null, setup: null, trend: null, htf: null },
      mtfMatrix: [],
      idx: { i: 200, iS: 100, iT: 50, iH: 20 },
      zones: { T: { ob: [], fvg: [], brk: [] }, S: { ob: [], fvg: [], brk: [] } },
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
      pChg1h: 0.4,
      pChg4h: 1.1,
      vwapZ: 0.5,
      zScore: 0.4,
      sessionLabel: 'LONDON',
      btcContext: null,
      deriv: null,
      book: null,
      orderFlow: null,
      tier: 'STRONG',
      grade: 'A+',
      strategyMode: 'early',
      plan: {
        ok: true,
        dir: 1,
        long: true,
        type: 'MARKET',
        entry: 65000,
        price: 65000,
        fillDist: 0,
        stop: 63500,
        stopRef: 'OB',
        risk: 1500,
        riskATR: 3.3,
        riskPct: 1,
        tps: [
          { n: 1, label: 'TP1', price: 66500, r: 1, pct: 40 },
          { n: 2, label: 'TP2', price: 68000, r: 2, pct: 35 },
          { n: 3, label: 'TP3', price: 69500, r: 3, pct: 25 },
        ],
        rr1: 1,
        rr2: 2,
        rr3: 3,
        feeR: 0.04,
        checks: [],
        warnings: [],
        confirmed: true,
        confirmBits: ['SMC'],
        ext: 0.4,
        expireBars: 8,
        size: {
          ok: true,
          note: '',
          qty: 0.1,
          notional: 6500,
          lev: 5,
          safeMax: 15,
          riskUsd: 150,
          effRiskUsd: 150,
          effRiskPct: 1,
          margin: 1300,
          limited: false,
          liq: 52500,
          mmr: 0.005,
          maintenanceMarginUsd: 32.5,
          safetyBufferPct: 88,
          safetyOk: true,
        },
        barrier: null,
      },
    } as unknown as SignalEvaluation;

    const opened = await openPaperTrade({
      userId,
      symbol: 'BTCUSDT',
      evaluation: mockEval,
      meta: BTC_META,
      markPrice: 65000,
      source: 'MANUAL',
    });
    expect(opened.ok).toBe(true);
    expect(opened.position).toBeDefined();

    const portGet = await (
      await portfolioGet(makeReq('http://localhost:3000/api/portfolio', { userToken }))
    ).json();
    expect(portGet.ok).toBe(true);
    expect(portGet.trades.length).toBeGreaterThanOrEqual(1);

    const closeRes = await portfolioPost(
      makeReq('http://localhost:3000/api/portfolio', {
        method: 'POST',
        userToken,
        body: { action: 'close_position', positionId: opened.position!.id, exitPrice: 66200 },
      })
    );
    expect(closeRes.status).toBe(200);
    expect((await closeRes.json()).ok).toBe(true);

    const autoEnable = await autoTradePost(
      makeReq('http://localhost:3000/api/auto-trade', {
        method: 'POST',
        userToken,
        body: { action: 'update_settings', settings: { autoTradeEnabled: true, executionMode: 'AUTO' } },
      })
    );
    expect((await autoEnable.json()).ok).toBe(true);

    expect(
      (
        await signalsPost(
          makeReq('http://localhost:3000/api/signals', {
            method: 'POST',
            userToken,
            body: { action: 'sync', signals: [] },
          })
        )
      ).status
    ).toBe(200);
    expect((await signalsGet(makeReq('http://localhost:3000/api/signals', { userToken }))).status).toBe(200);
    expect((await analyticsGet(makeReq('http://localhost:3000/api/analytics', { userToken }))).status).toBe(200);
    expect((await healthGet(makeReq('http://localhost:3000/api/health', { userToken }))).status).toBe(200);

    // Notifications CRUD
    await notificationsPost(
      makeReq('http://localhost:3000/api/notifications', {
        method: 'POST',
        userToken,
        body: { eventType: 'SYSTEM_ALERT', severity: 'info', title: 'تنبيه اختبار', body: 'رسالة اختبارية' },
      })
    );
    const notifsRes = await (
      await notificationsGet(makeReq('http://localhost:3000/api/notifications', { userToken }))
    ).json();
    expect(notifsRes.notifications.length).toBeGreaterThanOrEqual(1);
    const markRes = await notificationsPatch(
      makeReq('http://localhost:3000/api/notifications', {
        method: 'PATCH',
        userToken,
        body: { markAll: true },
      })
    );
    expect((await markRes.json()).ok).toBe(true);

    // MEXC Testnet MUST be rejected at both /api/exchanges and liveEngine
    const mexcApiErr = await exchangesPost(
      makeReq('http://localhost:3000/api/exchanges', {
        method: 'POST',
        userToken,
        body: {
          action: 'test_connection',
          exchange: 'mexc',
          marketType: 'futures',
          isTestnet: true,
          apiKey: 'MEXC_TEST_KEY_12345',
          apiSecret: 'MEXC_TEST_SECRET_12345',
        },
      })
    );
    expect(mexcApiErr.status).toBe(400);
    const mexcDirectErr = await liveEngine.connectAndSaveExchange({
      userId,
      exchange: 'mexc',
      marketType: 'futures',
      isTestnet: true,
      apiKey: 'MEXC_TEST_KEY_12345',
      apiSecret: 'MEXC_TEST_SECRET_12345',
      testOnly: true,
    });
    expect(mexcDirectErr.ok).toBe(false);

    // Live trading status GET & invalid switch without connection rejected
    expect((await liveTradingGet(makeReq('http://localhost:3000/api/live-trading', { userToken }))).status).toBe(200);
    const invalidLiveSwitch = await liveTradingPost(
      makeReq('http://localhost:3000/api/live-trading', {
        method: 'POST',
        userToken,
        body: { action: 'switch_mode', targetMode: 'LIVE', confirmLive: true },
      })
    );
    expect(invalidLiveSwitch.status).toBeGreaterThanOrEqual(400);
    expect((await invalidLiveSwitch.json()).ok).toBe(false);

    // Admin suspends user -> revokes auto-trade and resets live mode to PAPER
    const suspendRes = await adminUsersPost(
      makeReq('http://localhost:3000/api/admin/users', {
        method: 'POST',
        adminToken,
        body: { targetUserId: userId, action: 'suspend', reason: 'مراجعة أمنية' },
      })
    );
    expect(suspendRes.status).toBe(200);
    const detailRes = await (
      await adminUsersGet(
        makeReq(`http://localhost:3000/api/admin/users?userId=${encodeURIComponent(userId)}`, { adminToken })
      )
    ).json();
    expect(detailRes.details.profile.status).toBe('suspended');
    expect(detailRes.details.liveSettings.tradingMode).toBe('PAPER');
    expect(detailRes.details.liveSettings.autoTradeEnabled).toBe(false);

    const auditRes = await (
      await adminAuditGet(
        makeReq(`http://localhost:3000/api/admin/audit?userId=${encodeURIComponent(userId)}`, { adminToken })
      )
    ).json();
    expect(auditRes.ok).toBe(true);
  });

  test('4. Core Quantitative Engine, Order Flow, Smart TP Reversal & Walk-Forward Backtest Integrity', async () => {
    const endMs = Date.now();
    const cTrig = buildSyntheticCandles(700, 15 * 60_000, endMs, 1.3);
    const cSet = buildSyntheticCandles(250, 60 * 60_000, endMs, 2.0);
    const cTrd = buildSyntheticCandles(230, 4 * 60 * 60_000, endMs, 2.8);
    const cHtf = buildSyntheticCandles(100, 24 * 60 * 60_000, endMs, 3.6);
    const micro1m = buildSyntheticCandles(60, 60_000, endMs, 0.8);
    const book = makeBook(cTrig[cTrig.length - 1].c);

    const flow = computeOrderFlowSnapshot({
      microCandles: { '1m': micro1m },
      triggerCandles: cTrig.slice(-30),
      triggerTf: '15m',
      book,
      vol24h: 240_000_000,
      minVolumeUsdt: 25_000_000,
      maxSpreadBps: 8,
      dirHint: 1,
    });
    expect(flow.liquidity.liquidityPass).toBe(true);
    expect(Number.isFinite(flow.netBias)).toBe(true);

    const ctx = prepare(
      { '15m': cTrig, '1h': cSet, '4h': cTrd, '1d': cHtf },
      MODES.intraday,
      BTC_META,
      DEFAULTS
    );
    expect(ctx.B.trigger).not.toBeNull();
    const rep = evaluate(ctx, ctx.B.trigger!.n - 1, {
      price: cTrig[cTrig.length - 1].c,
      book,
      microCandles: { '1m': micro1m },
      vol24h: 240_000_000,
    });
    expect(rep).not.toBeNull();
    expect(Number.isFinite(rep!.score)).toBe(true);
    expect(['NONE', 'WATCH', 'GOOD', 'STRONG']).toContain(rep!.tier);

    const rev = detectMomentumReversalSignal({
      dir: 1,
      candlesPrimary: micro1m,
      candlesMicro: micro1m,
      orderFlow: flow,
      riskDist: 300,
      curFavR: 1.25,
      peakFavR: 1.5,
      sensitivity: 'balanced',
    });
    expect(['NONE', 'PARTIAL', 'FULL']).toContain(rev.action);
    expect(Number.isFinite(rev.strength)).toBe(true);

    const bt = await runBacktest(
      { '15m': cTrig, '1h': cSet, '4h': cTrd, '1d': cHtf },
      MODES.intraday,
      BTC_META,
      DEFAULTS,
      { sym: 'BTCUSDT', smartTakeProfitEnabled: true }
    );
    expect(bt.bars).toBeGreaterThanOrEqual(50);
    expect(Number.isFinite(bt.stats.n)).toBe(true);
    expect(bt.walkForward).toBeDefined();
  });

  test('5. UI Architecture, CSS Cascade & Admin Isolation Integrity', () => {
    const css = fs.readFileSync(path.join(process.cwd(), 'app/globals.css'), 'utf8');
    expect(css).toContain('@layer components');
    expect(css).toContain('overflow-x: clip');
    expect(css).toContain('input:not([type="checkbox"]):not([type="radio"]):not([type="range"])');
    expect(css).toContain('.cx-mkt-kpis');
    expect(css).toContain('.cx-mkt-toolbar');
    expect(css).toContain('.cx-search-wrap');
    expect(css).toContain('.cx-input-rtl');

    const marketTsx = fs.readFileSync(path.join(process.cwd(), 'frontend/components/MarketTab.tsx'), 'utf8');
    expect(marketTsx).toContain('cx-mkt-kpis');
    expect(marketTsx).toContain('cx-mkt-toolbar');
    expect(marketTsx).toContain('cx-search-wrap');
    expect(marketTsx).toContain('cx-search-icon');
    expect(marketTsx).toContain('cx-search-clear');

    const adminTsx = fs.readFileSync(path.join(process.cwd(), 'frontend/components/admin/AdminDashboard.tsx'), 'utf8');
    expect(adminTsx).toContain('if (passcode.trim().length < 8)');
    expect(adminTsx).not.toContain('[adminFetch, codeGenForm.planId');
    expect(adminTsx).not.toContain("style={{ overflowX: 'auto'");

    // Trader-facing components & home page MUST NOT expose /admin links
    const traderFiles = [
      'app/page.tsx',
      'frontend/components/CipherXApp.tsx',
      'frontend/components/SignalsTab.tsx',
      'frontend/components/MarketTab.tsx',
      'frontend/components/ChartTab.tsx',
      'frontend/components/WalletAutoTab.tsx',
      'frontend/components/PerformanceTab.tsx',
      'frontend/components/SettingsTab.tsx',
    ];
    for (const rel of traderFiles) {
      const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      expect(content).not.toContain('/admin');
    }
  });
});
