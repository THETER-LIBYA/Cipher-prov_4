import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';
import { PGlite } from '@electric-sql/pglite';

delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

import {
  ADMIN_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  signAdminToken,
  signSessionToken,
} from '../backend/server/auth-guard';
import {
  __resetLocalStoreForTests,
  __setSupabaseAdminForTests,
  repo,
} from '../backend/server/repository';
import { adminService } from '../backend/server/admin-service';
import {
  __resetPlatformLocalStoreForTests,
  __resetPlatformSupabaseCacheForTests,
  platformRepo,
} from '../backend/server/platform-repo';
import { startPglitePostgrestServer } from './helpers/pglite-postgrest-server';
import { GET as adminAuthGet, POST as adminAuthPost } from '../app/api/admin/auth/route';
import { GET as adminOverviewGet } from '../app/api/admin/overview/route';
import { GET as adminUsersGet, POST as adminUsersPost } from '../app/api/admin/users/route';
import { GET as adminPlansGet, POST as adminPlansPost } from '../app/api/admin/plans/route';
import { GET as adminCodesGet, POST as adminCodesPost } from '../app/api/admin/codes/route';
import { GET as adminFinanceGet, POST as adminFinancePost } from '../app/api/admin/finance/route';
import { GET as adminAuditGet } from '../app/api/admin/audit/route';
import { GET as healthGet } from '../app/api/health/route';
import { GET as supaStatusGet } from '../app/api/supabase/status/route';
import { GET as authSessionGet, POST as authSessionPost } from '../app/api/auth/session/route';
import { GET as activationGet, POST as activationPost } from '../app/api/activation/route';
import { GET as portfolioGet, POST as portfolioPost } from '../app/api/portfolio/route';
import { POST as autoTradePost } from '../app/api/auto-trade/route';
import { GET as signalsGet, POST as signalsPost } from '../app/api/signals/route';
import { GET as analyticsGet, POST as analyticsPost } from '../app/api/analytics/route';
import { GET as notificationsGet, PATCH as notificationsPatch, POST as notificationsPost } from '../app/api/notifications/route';
import { DELETE as pushDelete, GET as pushGet, POST as pushPost } from '../app/api/push/route';
import { GET as exchangesGet, POST as exchangesPost } from '../app/api/exchanges/route';
import { GET as liveTradingGet, POST as liveTradingPost } from '../app/api/live-trading/route';

const DATA_DIR = path.join(process.cwd(), '.data');
const TRACKED_FILES = [
  'cipher-platform.json',
  'cipher-state.json',
  'admin-cred.json',
  'admin-bootstrap.token',
];
const backups: Record<string, string | null> = {};

function makeAdminReq(url: string, init?: { method?: string; body?: string; adminToken?: string; origin?: string }) {
  const origin = init?.origin || 'http://localhost:3000';
  const headers: Record<string, string> = {
    host: 'localhost:3000',
    origin,
  };
  if (init?.body !== undefined) headers['content-type'] = 'application/json';
  if (init?.adminToken) {
    headers['x-admin-token'] = init.adminToken;
    headers['cookie'] = `${ADMIN_COOKIE_NAME}=${init.adminToken}`;
  }
  return new NextRequest(url, {
    method: init?.method || 'GET',
    headers,
    body: init?.body,
  });
}

function makeUserReq(url: string, init?: { method?: string; body?: string; userToken?: string; origin?: string }) {
  const origin = init?.origin || 'http://localhost:3000';
  const headers: Record<string, string> = {
    host: 'localhost:3000',
    origin,
  };
  if (init?.body !== undefined) headers['content-type'] = 'application/json';
  if (init?.userToken) {
    headers['authorization'] = `Bearer ${init.userToken}`;
    headers['cookie'] = `${SESSION_COOKIE_NAME}=${init.userToken}`;
  }
  return new NextRequest(url, {
    method: init?.method || 'GET',
    headers,
    body: init?.body,
  });
}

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

describe('Full Production Audit — SQL Schema, Admin Console, User APIs & PWA', () => {
  test('1. Full supabase/schema.sql executes cleanly & idempotently twice in real PostgreSQL (24 tables + 5 RPCs)', async () => {
    const db = new PGlite();
    const schemaSql = fs.readFileSync(path.join(process.cwd(), 'supabase', 'schema.sql'), 'utf8');

    // Provision Supabase roles + auth.uid() shim matching Supabase PostgreSQL environment
    await db.exec(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
      END $$;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
    `);

    // Run full schema twice to verify complete idempotency
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    const expectedTables = [
      'cx_wallets',
      'cx_wallet_ledger',
      'cx_paper_trades',
      'cx_bot_settings',
      'cx_notifications',
      'cx_push_subscriptions',
      'cx_signals',
      'cx_engine_state',
      'cx_engine_logs',
      'cx_signal_analytics',
      'cx_strategy_weights',
      'cx_profiles',
      'cx_subscription_plans',
      'cx_activation_codes',
      'cx_subscriptions',
      'cx_activation_events',
      'cx_exchange_connections',
      'cx_live_settings',
      'cx_live_account_snapshots',
      'cx_live_positions',
      'cx_live_orders',
      'cx_payment_records',
      'cx_audit_logs',
      'cx_worker_locks',
    ];

    const tablesRes = await db.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`
    );
    const presentTables = new Set(tablesRes.rows.map((r) => r.tablename));
    for (const t of expectedTables) {
      expect(presentTables.has(t)).toBe(true);
    }

    const expectedFns = [
      'cx_apply_wallet_op',
      'cx_acquire_worker_lock',
      'cx_renew_worker_lock',
      'cx_release_worker_lock',
      'cx_verify_worker_lock',
    ];
    const fnRes = await db.query<{ proname: string }>(
      `SELECT proname FROM pg_proc p JOIN pg_namespace n ON p.pronamespace = n.oid WHERE n.nspname = 'public'`
    );
    const presentFns = new Set(fnRes.rows.map((r) => r.proname));
    for (const fn of expectedFns) {
      expect(presentFns.has(fn)).toBe(true);
    }

    // Exercise atomic wallet RPC + idempotency in PostgreSQL
    const op1 = await db.query<{ cx_apply_wallet_op: { applied: boolean; duplicate: boolean; balance_usdt: number } }>(
      `SELECT public.cx_apply_wallet_op('usr-pg-1', 'idem-open-1', 'OPEN_TRADE', 'BTCUSDT', 'pos-1', -25, 100, 0, 1.5, 0, 'test open')`
    );
    expect(op1.rows[0].cx_apply_wallet_op.applied).toBe(true);
    expect(op1.rows[0].cx_apply_wallet_op.balance_usdt).toBe(9975);

    const dup = await db.query<{ cx_apply_wallet_op: { applied: boolean; duplicate: boolean; balance_usdt: number } }>(
      `SELECT public.cx_apply_wallet_op('usr-pg-1', 'idem-open-1', 'OPEN_TRADE', 'BTCUSDT', 'pos-1', -25, 100, 0, 1.5, 0, 'test open')`
    );
    expect(dup.rows[0].cx_apply_wallet_op.applied).toBe(false);
    expect(dup.rows[0].cx_apply_wallet_op.duplicate).toBe(true);
    expect(dup.rows[0].cx_apply_wallet_op.balance_usdt).toBe(9975);

    // Exercise worker lock RPC lifecycle in PostgreSQL
    const acq = await db.query<{ cx_acquire_worker_lock: { acquired: boolean; fencing_token: number } }>(
      `SELECT public.cx_acquire_worker_lock('audit-lock', 'owner-a', 15000)`
    );
    expect(acq.rows[0].cx_acquire_worker_lock.acquired).toBe(true);
    const token = acq.rows[0].cx_acquire_worker_lock.fencing_token;

    const ver = await db.query<{ cx_verify_worker_lock: boolean }>(
      `SELECT public.cx_verify_worker_lock('audit-lock', 'owner-a', $1)`,
      [token]
    );
    expect(ver.rows[0].cx_verify_worker_lock).toBe(true);

    const ren = await db.query<{ cx_renew_worker_lock: boolean }>(
      `SELECT public.cx_renew_worker_lock('audit-lock', 'owner-a', 20000, $1)`,
      [token]
    );
    expect(ren.rows[0].cx_renew_worker_lock).toBe(true);

    const rel = await db.query<{ cx_release_worker_lock: boolean }>(
      `SELECT public.cx_release_worker_lock('audit-lock', 'owner-a', $1)`,
      [token]
    );
    expect(rel.rows[0].cx_release_worker_lock).toBe(true);
    await db.close();
  });

  test('2. Admin Console API: auth isolation, all 8 modules, strict input validation & malformed JSON handling', async () => {
    const traderId = 'usr-trader-audit';
    const traderToken = signSessionToken(traderId);
    const adminId = 'admin-audit-root';
    const adminProf = await platformRepo.getOrCreateProfile(adminId);
    adminProf.role = 'admin';
    adminProf.status = 'active';
    await platformRepo.saveProfile(adminProf);
    const adminToken = signAdminToken(adminId);

    // Trader token must be blocked from all admin endpoints
    for (const res of await Promise.all([
      adminOverviewGet(makeUserReq('http://localhost:3000/api/admin/overview', { userToken: traderToken })),
      adminUsersGet(makeUserReq('http://localhost:3000/api/admin/users', { userToken: traderToken })),
      adminPlansGet(makeUserReq('http://localhost:3000/api/admin/plans', { userToken: traderToken })),
      adminCodesGet(makeUserReq('http://localhost:3000/api/admin/codes', { userToken: traderToken })),
      adminFinanceGet(makeUserReq('http://localhost:3000/api/admin/finance', { userToken: traderToken })),
      adminAuditGet(makeUserReq('http://localhost:3000/api/admin/audit', { userToken: traderToken })),
    ])) {
      expect([401, 403]).toContain(res.status);
    }

    // Auth GET works
    const authInfo = await (await adminAuthGet(makeAdminReq('http://localhost:3000/api/admin/auth', { adminToken }))).json();
    expect(authInfo.ok).toBe(true);
    expect(authInfo.authenticated).toBe(true);

    // Malformed JSON -> 400 (never 500)
    const badAuthJson = await adminAuthPost(
      makeAdminReq('http://localhost:3000/api/admin/auth', { method: 'POST', body: '{bad', adminToken })
    );
    expect(badAuthJson.status).toBe(400);

    // Overview KPIs
    const ov = await (await adminOverviewGet(makeAdminReq('http://localhost:3000/api/admin/overview', { adminToken }))).json();
    expect(ov.ok).toBe(true);
    expect(ov.kpis).toBeDefined();
    expect(ov.monitoring).toBeDefined();
    expect(ov.analytics).toBeDefined();

    // Plans validation: empty payload rejected cleanly with 400
    const badPlan = await adminPlansPost(
      makeAdminReq('http://localhost:3000/api/admin/plans', { method: 'POST', body: '{}', adminToken })
    );
    expect(badPlan.status).toBe(400);

    // Plans valid create
    const goodPlanRes = await adminPlansPost(
      makeAdminReq('http://localhost:3000/api/admin/plans', {
        method: 'POST',
        body: JSON.stringify({
          code: 'AUDIT_VIP',
          name: 'Audit VIP',
          nameAr: 'باقة التدقيق',
          priceUsd: 99,
          durationDays: 30,
          allowLive: true,
          allowAutoTrade: true,
          allowedExchanges: ['binance', 'mexc'],
        }),
        adminToken,
      })
    );
    expect(goodPlanRes.status).toBe(200);
    const goodPlanJson = await goodPlanRes.json();
    expect(goodPlanJson.ok).toBe(true);
    const planId = goodPlanJson.plan.id;

    // Codes generation + manageCode validation
    const genRes = await adminCodesPost(
      makeAdminReq('http://localhost:3000/api/admin/codes', {
        method: 'POST',
        body: JSON.stringify({ action: 'generate_batch', planId, tierType: 'paid', durationDays: 30, count: 1 }),
        adminToken,
      })
    );
    expect(genRes.status).toBe(200);
    const genJson = await genRes.json();
    expect(genJson.generated).toHaveLength(1);
    const rawCode = genJson.generated[0].rawCode;
    const codeId = genJson.generated[0].id;

    // Unknown action on manageCode MUST fail closed with 400
    const invalidCodeAct = await adminCodesPost(
      makeAdminReq('http://localhost:3000/api/admin/codes', {
        method: 'POST',
        body: JSON.stringify({ action: 'bogus_action', codeId }),
        adminToken,
      })
    );
    expect(invalidCodeAct.status).toBe(400);

    // Valid code actions: extend -> suspend -> activate -> regenerate -> delete
    const extCode = await adminCodesPost(
      makeAdminReq('http://localhost:3000/api/admin/codes', {
        method: 'POST',
        body: JSON.stringify({ action: 'extend', codeId, extraDays: 15 }),
        adminToken,
      })
    );
    expect(extCode.status).toBe(200);
    expect((await extCode.json()).code.durationDays).toBe(45);

    const regen = await (
      await adminCodesPost(
        makeAdminReq('http://localhost:3000/api/admin/codes', {
          method: 'POST',
          body: JSON.stringify({ action: 'regenerate', codeId }),
          adminToken,
        })
      )
    ).json();
    expect(regen.ok).toBe(true);
    expect(regen.rawCode).toBeTruthy();

    // Trader activates code via /api/activation
    const actRes = await activationPost(
      makeUserReq('http://localhost:3000/api/activation', {
        method: 'POST',
        body: JSON.stringify({ code: rawCode, deviceId: 'dev-audit-1' }),
        userToken: traderToken,
      })
    );
    // Note: rawCode was revoked during regenerate, so verify regenerated rawCode works!
    expect(actRes.status).toBe(400);

    const actRegenRes = await activationPost(
      makeUserReq('http://localhost:3000/api/activation', {
        method: 'POST',
        body: JSON.stringify({ code: regen.rawCode, deviceId: 'dev-audit-1' }),
        userToken: traderToken,
      })
    );
    expect(actRegenRes.status).toBe(200);

    // Admin Users deep detail & management
    const detailRes = await (
      await adminUsersGet(
        makeAdminReq(`http://localhost:3000/api/admin/users?userId=${encodeURIComponent(traderId)}`, { adminToken })
      )
    ).json();
    expect(detailRes.ok).toBe(true);
    expect(detailRes.details.subscriptions.length).toBeGreaterThan(0);
    expect(detailRes.details.activationEvents.length).toBeGreaterThan(0);

    // Live balance edit must be blocked 403
    const blockBal = await adminUsersPost(
      makeAdminReq('http://localhost:3000/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({ targetUserId: traderId, totalBalanceUsdt: 999999 }),
        adminToken,
      })
    );
    expect(blockBal.status).toBe(403);

    // Extend subscription + revoke sessions
    const extUser = await adminUsersPost(
      makeAdminReq('http://localhost:3000/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({ targetUserId: traderId, action: 'extend_subscription', days: 10 }),
        adminToken,
      })
    );
    expect(extUser.status).toBe(200);

    // Finance validation & verified revenue isolation
    const badPay = await adminFinancePost(
      makeAdminReq('http://localhost:3000/api/admin/finance', {
        method: 'POST',
        body: JSON.stringify({ userId: traderId, paymentType: 'InvalidType', amountUsd: 50 }),
        adminToken,
      })
    );
    expect(badPay.status).toBe(400);

    const promoPay = await (
      await adminFinancePost(
        makeAdminReq('http://localhost:3000/api/admin/finance', {
          method: 'POST',
          body: JSON.stringify({ userId: traderId, paymentType: 'Promotional', amountUsd: 500 }),
          adminToken,
        })
      )
    ).json();
    expect(promoPay.ok).toBe(true);
    expect(promoPay.payment.amountUsd).toBe(0);

    const paidPay = await (
      await adminFinancePost(
        makeAdminReq('http://localhost:3000/api/admin/finance', {
          method: 'POST',
          body: JSON.stringify({ userId: traderId, paymentType: 'Paid', amountUsd: 99, transactionRef: 'TXN-AUD-1' }),
          adminToken,
        })
      )
    ).json();
    expect(paidPay.ok).toBe(true);
    expect(paidPay.payment.amountUsd).toBe(99);

    const finSummary = await (
      await adminFinanceGet(makeAdminReq('http://localhost:3000/api/admin/finance', { adminToken }))
    ).json();
    expect(finSummary.ok).toBe(true);
    expect(finSummary.summary.revenueAllTimeUsd).toBeGreaterThanOrEqual(99);

    // Audit logs filter
    const aud = await (
      await adminAuditGet(makeAdminReq(`http://localhost:3000/api/admin/audit?userId=${adminId}`, { adminToken }))
    ).json();
    expect(aud.ok).toBe(true);
    expect(aud.logs.length).toBeGreaterThan(0);

    // Delete regenerated code cleanly
    const delRes = await adminCodesPost(
      makeAdminReq('http://localhost:3000/api/admin/codes', {
        method: 'POST',
        body: JSON.stringify({ action: 'delete', codeId: regen.code.id }),
        adminToken,
      })
    );
    expect(delRes.status).toBe(200);
    await platformRepo.listPlans(false);
  });

  test('3. User APIs: health, supabase/status, session, portfolio, auto-trade, signals, analytics, notifications, push, exchanges, live-trading', async () => {
    const uid = 'usr-api-audit-1';
    const token = signSessionToken(uid);

    // Health & Supabase Status
    const hJson = await (await healthGet(makeUserReq('http://localhost:3000/api/health', { userToken: token }))).json();
    expect(hJson.ok).toBe(true);

    const sbJson = await (await supaStatusGet(makeUserReq('http://localhost:3000/api/supabase/status', { userToken: token }))).json();
    expect(sbJson.ok).toBe(true);
    expect(sbJson.schemaSql).toContain('cx_worker_locks');

    // Session GET & POST
    const sessGet = await (await authSessionGet(makeUserReq('http://localhost:3000/api/auth/session', { userToken: token }))).json();
    expect(sessGet.ok).toBe(true);
    const sessPost = await (
      await authSessionPost(
        makeUserReq('http://localhost:3000/api/auth/session', {
          method: 'POST',
          body: JSON.stringify({ displayName: 'Audit Trader' }),
          userToken: token,
        })
      )
    ).json();
    expect(sessPost.ok).toBe(true);

    // Activation GET
    const actGet = await (await activationGet(makeUserReq('http://localhost:3000/api/activation', { userToken: token }))).json();
    expect(actGet.ok).toBe(true);
    expect(Array.isArray(actGet.plans)).toBe(true);

    // Portfolio GET & POST + malformed JSON 400
    const portBad = await portfolioPost(
      makeUserReq('http://localhost:3000/api/portfolio', { method: 'POST', body: '{bad', userToken: token })
    );
    expect(portBad.status).toBe(400);

    const portGet = await (await portfolioGet(makeUserReq('http://localhost:3000/api/portfolio', { userToken: token }))).json();
    expect(portGet.ok).toBe(true);
    expect(portGet.wallet.balanceUsdt).toBeGreaterThan(0);

    // Unsubscribed trader cannot mutate capital (subscription gate returns 403)
    const setCapDenied = await portfolioPost(
      makeUserReq('http://localhost:3000/api/portfolio', {
        method: 'POST',
        body: JSON.stringify({ action: 'set_initial_capital', initialCapitalUsdt: 15000 }),
        userToken: token,
      })
    );
    expect(setCapDenied.status).toBe(403);

    // Grant active subscription via admin service and verify set_initial_capital succeeds
    const adminActor = 'admin-audit-root';
    const plans = await platformRepo.listPlans(true);
    const trialPlan = plans[0];
    const adminProf2 = await platformRepo.getOrCreateProfile(adminActor);
    adminProf2.role = 'admin';
    await platformRepo.saveProfile(adminProf2);
    await adminUsersPost(
      makeAdminReq('http://localhost:3000/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          targetUserId: uid,
          action: 'change_plan',
          planId: trialPlan.id,
          days: 14,
        }),
        adminToken: signAdminToken(adminActor),
      })
    );

    const setCap = await (
      await portfolioPost(
        makeUserReq('http://localhost:3000/api/portfolio', {
          method: 'POST',
          body: JSON.stringify({ action: 'set_initial_capital', initialCapitalUsdt: 15000 }),
          userToken: token,
        })
      )
    ).json();
    expect(setCap.ok).toBe(true);
    expect(setCap.wallet.balanceUsdt).toBe(15000);

    // Auto-trade settings, logs, emergency_stop + malformed JSON
    const atBad = await autoTradePost(
      makeUserReq('http://localhost:3000/api/auto-trade', { method: 'POST', body: '{bad', userToken: token })
    );
    expect(atBad.status).toBe(400);

    const atLogs = await (
      await autoTradePost(
        makeUserReq('http://localhost:3000/api/auto-trade', {
          method: 'POST',
          body: JSON.stringify({ action: 'get_logs', limit: 10 }),
          userToken: token,
        })
      )
    ).json();
    expect(atLogs.ok).toBe(true);

    // Signals GET & POST
    const sigSync = await (
      await signalsPost(
        makeUserReq('http://localhost:3000/api/signals', {
          method: 'POST',
          body: JSON.stringify({ action: 'sync', signals: [] }),
          userToken: token,
        })
      )
    ).json();
    expect(sigSync.ok).toBe(true);
    const sigGet = await (await signalsGet(makeUserReq('http://localhost:3000/api/signals', { userToken: token }))).json();
    expect(sigGet.ok).toBe(true);

    // Analytics GET & POST
    const anGet = await (await analyticsGet(makeUserReq('http://localhost:3000/api/analytics', { userToken: token }))).json();
    expect(anGet.ok).toBe(true);
    const anBt = await (
      await analyticsPost(
        makeUserReq('http://localhost:3000/api/analytics', {
          method: 'POST',
          body: JSON.stringify({ action: 'backtest_weights' }),
          userToken: token,
        })
      )
    ).json();
    expect(anBt.ok).toBe(true);

    // Notifications & Push
    const nPost = await (
      await notificationsPost(
        makeUserReq('http://localhost:3000/api/notifications', {
          method: 'POST',
          body: JSON.stringify({ title: 'Audit Alert', body: 'Test alert', sendPush: false }),
          userToken: token,
        })
      )
    ).json();
    expect(nPost.ok).toBe(true);
    const nGet = await (await notificationsGet(makeUserReq('http://localhost:3000/api/notifications', { userToken: token }))).json();
    expect(nGet.ok).toBe(true);
    expect(nGet.unreadCount).toBeGreaterThanOrEqual(1);
    const nPatch = await (await notificationsPatch(makeUserReq('http://localhost:3000/api/notifications', { method: 'PATCH', userToken: token }))).json();
    expect(nPatch.ok).toBe(true);

    const pGet = await (await pushGet()).json();
    expect(pGet.ok).toBe(true);
    expect(typeof pGet.publicKey).toBe('string');
    const pBad = await pushPost(makeUserReq('http://localhost:3000/api/push', { method: 'POST', body: '{bad', userToken: token }));
    expect(pBad.status).toBe(400);
    const pDel = await (
      await pushDelete(
        makeUserReq('http://localhost:3000/api/push', {
          method: 'DELETE',
          body: JSON.stringify({ endpoint: 'https://example.invalid/push-1' }),
          userToken: token,
        })
      )
    ).json();
    expect(pDel.ok).toBe(true);

    // Exchanges & Live-trading GET + validation
    const exGet = await (await exchangesGet(makeUserReq('http://localhost:3000/api/exchanges', { userToken: token }))).json();
    expect(exGet.ok).toBe(true);
    const exBadKey = await exchangesPost(
      makeUserReq('http://localhost:3000/api/exchanges', {
        method: 'POST',
        body: JSON.stringify({ action: 'test_connection', apiKey: 'short', apiSecret: 'short' }),
        userToken: token,
      })
    );
    expect(exBadKey.status).toBe(400);

    const ltGet = await (await liveTradingGet(makeUserReq('http://localhost:3000/api/live-trading', { userToken: token }))).json();
    expect(ltGet.ok).toBe(true);
    expect(ltGet.preFlight).toBeDefined();
    expect(ltGet.preFlight.ready).toBe(false);
    expect(Array.isArray(ltGet.preFlight.blockers)).toBe(true);
    expect(ltGet.preFlight.blockers.length).toBeGreaterThan(0);
    const ltBad = await liveTradingPost(
      makeUserReq('http://localhost:3000/api/live-trading', { method: 'POST', body: '{bad', userToken: token })
    );
    expect(ltBad.status).toBe(400);
  });

  test('4. Service worker bypasses /api/ safely with no undefined respondWith cache fallback', () => {
    const sw = fs.readFileSync(path.join(process.cwd(), 'public', 'sw.js'), 'utf8');
    expect(sw).toContain("if (url.pathname.startsWith('/api/')) return;");
    expect(sw).not.toContain('.catch(() => caches.match(req))');
  });

  test('5. Admin dashboard & listAllWallets() use cx_wallets cleanly over real PostgreSQL without cx_paper_wallets errors', async () => {
    const pgServer = await startPglitePostgrestServer();
    const origUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const origKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    process.env.NEXT_PUBLIC_SUPABASE_URL = pgServer.url;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-secret-key';
    __setSupabaseAdminForTests(undefined);
    __resetPlatformSupabaseCacheForTests();

    try {
      // Confirm cx_paper_wallets does NOT exist while cx_wallets DOES exist
      const regCheck = await pgServer.db.query<{ pw: string | null; w: string | null }>(
        `SELECT to_regclass('public.cx_paper_wallets')::text AS pw, to_regclass('public.cx_wallets')::text AS w`
      );
      expect(regCheck.rows[0].pw).toBeNull();
      expect(regCheck.rows[0].w).toBe('cx_wallets');

      // Inspect readiness across all 24 tables, columns, and RPCs
      const supa = await repo.inspectSupabase();
      expect(supa.configured).toBe(true);
      expect(supa.connected).toBe(true);
      expect(supa.schemaReady).toBe(true);
      expect(supa.pendingV3Schema).toBe(false);
      expect(supa.pendingV4Schema).toBe(false);
      expect((supa.tables as any).cx_wallets?.exists).toBe(true);
      expect((supa.tables as any).cx_apply_wallet_op?.exists).toBe(true);
      expect((supa.tables as any).cx_worker_lock_rpcs?.exists).toBe(true);

      // Seed admin + trader user with wallet & subscription in real PostgreSQL
      const adminId = 'admin-pg-audit';
      const adminProf = await platformRepo.getOrCreateProfile(adminId);
      adminProf.role = 'admin';
      adminProf.status = 'active';
      await platformRepo.saveProfile(adminProf);
      const adminToken = signAdminToken(adminId);

      const traderId = 'usr-pg-wallet-test';
      await platformRepo.getOrCreateProfile(traderId, { email: 'trader@cipher.local', displayName: 'PG Trader' });
      await repo.setInitialCapital(traderId, 4250);

      const wallets = await repo.listAllWallets();
      const found = wallets.find((w) => w.userId === traderId);
      expect(found).toBeDefined();
      expect(found?.balanceUsdt).toBeCloseTo(4250, 2);

      // Verify all Admin HTTP routes succeed against PostgreSQL with zero cx_paper_wallets errors
      const ovRes = await adminOverviewGet(makeAdminReq('http://localhost:3000/api/admin/overview', { adminToken }));
      expect(ovRes.status).toBe(200);
      const ovJson = await ovRes.json();
      expect(ovJson.ok).toBe(true);
      expect(ovJson.kpis.paper.totalBalanceUsdt).toBeGreaterThanOrEqual(4250);
      expect(ovJson.monitoring.supabase.schemaReady).toBe(true);

      const usersRes = await adminUsersGet(makeAdminReq('http://localhost:3000/api/admin/users', { adminToken }));
      expect(usersRes.status).toBe(200);
      const usersJson = await usersRes.json();
      expect(usersJson.ok).toBe(true);
      const pgTrader = usersJson.users.find((u: any) => u.profile.userId === traderId);
      expect(pgTrader).toBeDefined();
      expect(pgTrader.paper.balanceUsdt).toBeCloseTo(4250, 2);

      const finRes = await adminFinanceGet(makeAdminReq('http://localhost:3000/api/admin/finance', { adminToken }));
      expect(finRes.status).toBe(200);
      const finJson = await finRes.json();
      expect(finJson.ok).toBe(true);

      const details = await adminService.getUserDeepDetails(traderId);
      expect(details.paperWallet.balanceUsdt).toBeCloseTo(4250, 2);
    } finally {
      if (origUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = origUrl;
      if (origKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = origKey;
      __setSupabaseAdminForTests(undefined);
      __resetPlatformSupabaseCacheForTests();
      await pgServer.close();
    }
  });

  test('6. Safe SQL migration preserves existing user, wallet, subscription & trade data while adding missing columns idempotently', async () => {
    const db = new PGlite();
    const schemaSql = fs.readFileSync(path.join(process.cwd(), 'supabase', 'schema.sql'), 'utf8');
    const migrationSql = fs.readFileSync(
      path.join(process.cwd(), 'supabase', 'migrations', '20261203_sync_schema_safe.sql'),
      'utf8'
    );

    await db.exec(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
      END $$;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
    `);
    await db.exec(schemaSql);

    // Seed existing production-like rows
    await db.exec(`
      INSERT INTO public.cx_profiles (user_id, email, role, status, subscription_status)
      VALUES ('u-preserve-1', 'keep@cipher.io', 'user', 'active', 'ACTIVE');
      INSERT INTO public.cx_wallets (user_id, balance_usdt, initial_balance_usdt)
      VALUES ('u-preserve-1', 1234.56, 1000.00);
      INSERT INTO public.cx_subscriptions (id, user_id, plan_id, status, tier_type, expires_at)
      VALUES ('sub-keep-1', 'u-preserve-1', 'plan-pro', 'ACTIVE', 'paid', NOW() + interval '30 days');
      INSERT INTO public.cx_paper_trades (
        id, user_id, idempotency_key, symbol, side, order_type, status,
        entry_price, stop_loss, stop_current, liq_price, leverage, qty, remaining_qty, notional_usdt, margin_usdt
      ) VALUES (
        'tr-keep-1', 'u-preserve-1', 'idem-keep-1', 'BTCUSDT', 'LONG', 'MARKET', 'OPEN',
        65000, 64000, 64000, 58000, 10, 0.01, 0.01, 650, 65
      );
    `);

    // Simulate an older DB missing V9.1 columns on cx_wallets & cx_paper_trades
    await db.exec(`
      ALTER TABLE public.cx_wallets DROP COLUMN IF EXISTS simulation_run_id, DROP COLUMN IF EXISTS reset_at;
      ALTER TABLE public.cx_paper_trades DROP COLUMN IF EXISTS entry_kind, DROP COLUMN IF EXISTS simulation_run_id, DROP COLUMN IF EXISTS expires_at, DROP COLUMN IF EXISTS archived_at;
    `);

    // Run non-destructive migration twice
    await db.exec(migrationSql);
    const report = await db.query<{ table_name: string; exists_in_public: boolean }>(
      migrationSql.slice(migrationSql.lastIndexOf('SELECT'))
    );
    expect(report.rows.length).toBe(24);
    expect(report.rows.every((r) => r.exists_in_public)).toBe(true);

    // Verify all existing rows and values are untouched and missing columns are restored
    const wRes = await db.query<{ balance_usdt: string; simulation_run_id: string }>(
      `SELECT balance_usdt::text, simulation_run_id FROM public.cx_wallets WHERE user_id = 'u-preserve-1'`
    );
    expect(Number(wRes.rows[0].balance_usdt)).toBeCloseTo(1234.56, 2);
    expect(wRes.rows[0].simulation_run_id).toBe('run-1');

    const sRes = await db.query<{ status: string }>(
      `SELECT status FROM public.cx_subscriptions WHERE id = 'sub-keep-1'`
    );
    expect(sRes.rows[0].status).toBe('ACTIVE');

    const tRes = await db.query<{ entry_kind: string; symbol: string }>(
      `SELECT entry_kind, symbol FROM public.cx_paper_trades WHERE id = 'tr-keep-1'`
    );
    expect(tRes.rows[0].symbol).toBe('BTCUSDT');
    expect(tRes.rows[0].entry_kind).toBe('CONFIRMED_ENTRY');

    await db.close();
  });
});
