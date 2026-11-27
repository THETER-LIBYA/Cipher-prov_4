import { afterEach, describe, expect, test } from 'bun:test';
import { NextRequest } from 'next/server';
import {
  buildSessionCookieOptions,
  isHttpsRequest,
} from '../backend/server/auth-guard';
import { assertVaultReady, encryptSecret } from '../backend/server/crypto-vault';
import { __setPlatformSupabaseForTests, platformRepo } from '../backend/server/platform-repo';
import { openPaperTrade } from '../backend/server/portfolio-guard';
import { __setSupabaseAdminForTests, repo } from '../backend/server/repository';
import { GET as getSession } from '../app/api/auth/session/route';
import { register as registerInstrumentation } from '../instrumentation';

function makeFailingSupabaseStub(message = 'simulated postgres write failure') {
  const errObj = { code: 'XX000', message };
  const queryResult = { data: null, error: errObj };

  const builder: any = {
    select: () => builder,
    insert: () => Promise.resolve(queryResult),
    upsert: () => Promise.resolve(queryResult),
    update: () => builder,
    delete: () => builder,
    eq: () => builder,
    in: () => builder,
    is: () => builder,
    order: () => builder,
    limit: () => builder,
    maybeSingle: () => Promise.resolve(queryResult),
    then: (resolve: (val: any) => void) => resolve(queryResult),
  };

  return {
    from: () => builder,
    rpc: () => Promise.resolve(queryResult),
  } as any;
}

describe('V10 Production Audit — Single-Server Auth, Cookies, Tenant Isolation & Fail-Closed DB', () => {
  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    EXCHANGE_SECRETS_KEY: process.env.EXCHANGE_SECRETS_KEY,
    NEXT_RUNTIME: process.env.NEXT_RUNTIME,
    APP_URL: process.env.APP_URL,
  };

  afterEach(() => {
    __setSupabaseAdminForTests(undefined);
    __setPlatformSupabaseForTests(undefined);
    (process.env as Record<string, string | undefined>).NODE_ENV = prevEnv.NODE_ENV;
    if (prevEnv.EXCHANGE_SECRETS_KEY === undefined) {
      delete process.env.EXCHANGE_SECRETS_KEY;
    } else {
      process.env.EXCHANGE_SECRETS_KEY = prevEnv.EXCHANGE_SECRETS_KEY;
    }
    if (prevEnv.NEXT_RUNTIME === undefined) {
      delete process.env.NEXT_RUNTIME;
    } else {
      process.env.NEXT_RUNTIME = prevEnv.NEXT_RUNTIME;
    }
    if (prevEnv.APP_URL === undefined) {
      delete process.env.APP_URL;
    } else {
      process.env.APP_URL = prevEnv.APP_URL;
    }
  });

  test('1. Adaptive session cookies: http:// LAN uses secure:false & sameSite:lax; https uses secure:true & sameSite:none', () => {
    const httpReq = new NextRequest('http://192.168.1.50:3000/api/auth/session?issue=1', {
      headers: { host: '192.168.1.50:3000', origin: 'http://192.168.1.50:3000' },
    });
    expect(isHttpsRequest(httpReq)).toBe(false);
    const httpOpts = buildSessionCookieOptions(httpReq, 3600);
    expect(httpOpts.secure).toBe(false);
    expect(httpOpts.sameSite).toBe('lax');
    expect(httpOpts.httpOnly).toBe(true);

    const httpsProxyReq = new NextRequest('http://internal:3000/api/auth/session?issue=1', {
      headers: {
        host: 'cipher.example.com',
        'x-forwarded-proto': 'https',
        origin: 'https://cipher.example.com',
      },
    });
    expect(isHttpsRequest(httpsProxyReq)).toBe(true);
    const httpsOpts = buildSessionCookieOptions(httpsProxyReq, 3600);
    expect(httpsOpts.secure).toBe(true);
    expect(httpsOpts.sameSite).toBe('none');
    expect(httpsOpts.httpOnly).toBe(true);
  });

  test('2. Session endpoint rejects missing auth (401), rejects cross-origin ?issue=1 (403), and rate-limits rapid ?issue=1 (429)', async () => {
    const unauthReq = new NextRequest('http://localhost:3000/api/auth/session', {
      headers: { host: 'localhost:3000' },
    });
    const unauthRes = await getSession(unauthReq);
    expect(unauthRes.status).toBe(401);

    const crossOriginReq = new NextRequest('http://localhost:3000/api/auth/session?issue=1', {
      headers: { host: 'localhost:3000', origin: 'https://evil.example.com' },
    });
    const crossOriginRes = await getSession(crossOriginReq);
    expect(crossOriginRes.status).toBe(403);

    const rateLimitIp = '198.51.100.77';
    let lastStatus = 200;
    for (let i = 0; i < 35; i++) {
      const rlReq = new NextRequest('http://192.168.1.10:3000/api/auth/session?issue=1', {
        headers: {
          host: '192.168.1.10:3000',
          origin: 'http://192.168.1.10:3000',
          'x-forwarded-for': rateLimitIp,
        },
      });
      const res = await getSession(rlReq);
      lastStatus = res.status;
      if (i < 30) {
        expect(res.status).toBe(200);
        const setCookie = res.headers.get('set-cookie') || '';
        expect(setCookie).toContain('cx_session=');
        expect(setCookie.toLowerCase()).toContain('samesite=lax');
        expect(setCookie.toLowerCase()).not.toContain('; secure');
      } else {
        expect(res.status).toBe(429);
        break;
      }
    }
    expect(lastStatus).toBe(429);
  });

  test('3. Tenant isolation: repository and portfolio-guard fail closed with INVALID_USER_ID when userId is missing or blank', async () => {
    await expect(repo.getWallet('')).rejects.toThrow('INVALID_USER_ID');
    await expect(repo.getBotSettings('   ')).rejects.toThrow('INVALID_USER_ID');
    await expect(repo.getTrades('')).rejects.toThrow('INVALID_USER_ID');
    await expect(
      openPaperTrade({
        userId: '',
        symbol: 'BTCUSDT',
        evaluation: {} as any,
        source: 'MANUAL',
      })
    ).rejects.toThrow('INVALID_USER_ID');
  });

  test('4. Fail-closed DB writes: repo and platformRepo throw instead of silently falling back to local store on Supabase errors', async () => {
    const failing = makeFailingSupabaseStub('simulated db outage');
    __setSupabaseAdminForTests(failing);
    __setPlatformSupabaseForTests(failing);

    const uid = `usr-failclosed-${Date.now()}`;
    await expect(repo.setInitialCapital(uid, 5000)).rejects.toThrow('[supabase:');
    await expect(
      repo.addNotification({
        id: 'notif-fail-1',
        userId: uid,
        eventType: 'TRADE_OPEN',
        severity: 'info',
        symbol: 'BTCUSDT',
        title: 't',
        body: 'b',
        isRead: false,
        createdAt: new Date().toISOString(),
      })
    ).rejects.toThrow('[supabase:addNotification]');

    await expect(
      platformRepo.saveLiveSettings({
        userId: uid,
        tradingMode: 'PAPER',
        activeConnectionId: null,
        liveConfirmedAt: null,
        liveEmergencyStopped: false,
        liveEmergencyReason: null,
        liveEmergencyAt: null,
        liveEmergencyCloseOnStop: false,
        manageOpenOnLiveOff: true,
        autoTradeEnabled: false,
        riskPct: 1,
        maxLeverage: 5,
        maxOpenPositions: 2,
        maxPortfolioHeatPct: 3,
        maxPositionSizeUsdt: 500,
        maxAssetExposurePct: 25,
        maxSameSidePositions: 2,
        dailyLossLimitUsdt: 100,
        maxSpreadBps: 6,
        minVolumeUsdt: 50_000_000,
        minLiqSafetyPct: 30,
        cooldownSec: 120,
        allowedSymbols: ['BTCUSDT'],
        updatedAt: new Date().toISOString(),
      })
    ).rejects.toThrow('[platform-db:saveLiveSettings]');

    await expect(
      platformRepo.appendAuditLog({
        actorUserId: uid,
        actorRole: 'user',
        action: 'TEST_FAIL_CLOSED',
        outcome: 'DENIED',
      })
    ).rejects.toThrow('[platform-db:appendAuditLog]');
  });

  test('5. Production boot resilience: instrumentation register() does NOT throw without EXCHANGE_SECRETS_KEY, while vault encryption stays fail-closed', async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    delete process.env.EXCHANGE_SECRETS_KEY;
    process.env.NEXT_RUNTIME = 'nodejs';

    await expect(registerInstrumentation()).resolves.toBeUndefined();
    expect(() => assertVaultReady()).toThrow();
    expect(() => encryptSecret('api-secret-value')).toThrow();
  });
});
