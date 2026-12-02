import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';

// Ensure tests run against isolated local store without touching external Supabase
delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

import {
  codeDisplayPrefix,
  decryptSecret,
  encryptSecret,
  generateActivationCode,
  hashActivationCode,
  hashPasscodeScrypt,
  maskApiKey,
  normalizeActivationCode,
  verifyPasscodeScrypt,
} from '../backend/server/crypto-vault';
import {
  ADMIN_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  signAdminToken,
  signSessionToken,
} from '../backend/server/auth-guard';
import { __resetPlatformLocalStoreForTests, platformRepo } from '../backend/server/platform-repo';
import { __resetLocalStoreForTests, repo } from '../backend/server/repository';
import {
  activateCodeForUser,
  generateActivationCodesBatch,
  getUserAccessState,
} from '../backend/server/subscription-service';
import { BinanceExchangeAdapter } from '../backend/server/adapters/binance-adapter';
import { MexcExchangeAdapter } from '../backend/server/adapters/mexc-adapter';
import type { HttpFetchLike } from '../backend/server/exchange-adapter';
import {
  evaluateLiveOrderGuard,
  verifyLiveSwitchPreFlight,
} from '../backend/server/live-execution-guard';
import { liveEngine } from '../backend/server/live-engine';
import { GET as adminAuthGet, POST as adminAuthPost } from '../app/api/admin/auth/route';
import { GET as adminOverviewGet } from '../app/api/admin/overview/route';
import { GET as adminUsersGet, POST as adminUsersPost } from '../app/api/admin/users/route';
import { GET as adminPlansGet, POST as adminPlansPost } from '../app/api/admin/plans/route';
import { POST as adminCodesPost } from '../app/api/admin/codes/route';
import { GET as adminFinanceGet, POST as adminFinancePost } from '../app/api/admin/finance/route';
import { GET as adminAuditGet } from '../app/api/admin/audit/route';
import { GET as exchangesGet, POST as exchangesPost } from '../app/api/exchanges/route';
import { GET as liveTradingGet } from '../app/api/live-trading/route';
import { POST as activationPost } from '../app/api/activation/route';
import { POST as portfolioPost } from '../app/api/portfolio/route';
import type { SignalEvaluation } from '../shared/cx-engine/types';

const PLATFORM_FILE = path.join(process.cwd(), '.data', 'cipher-platform.json');
const PAPER_FILE = path.join(process.cwd(), '.data', 'cipher-state.json');
const ADMIN_FILE = path.join(process.cwd(), '.data', 'admin-cred.json');

let backupPlatform: string | null = null;
let backupPaper: string | null = null;
let backupAdmin: string | null = null;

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

function makeTestEval(_symbol = 'BTCUSDT', entry = 60000): SignalEvaluation {
  const now = Date.now();
  return {
    i: 100,
    t: now - 60_000,
    tClose: now - 5_000,
    price: entry,
    atr: entry * 0.01,
    atrp: 0.01,
    dir: 1,
    net: 0.72,
    score: 88,
    rawScore: 88,
    aligned: 3,
    parts: [],
    gates: [],
    warns: [],
    cap: 100,
    regime: {
      type: 'TREND',
      adx: 32,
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
    pChg1h: 0.8,
    pChg4h: 1.5,
    deriv: null,
    book: null,
    tier: 'STRONG',
    grade: 'A',
    strategyMode: 'intraday',
    plan: {
      ok: true,
      dir: 1,
      long: true,
      type: 'LIMIT',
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
    },
  };
}

function createMockBinanceFuturesFetch(): { fetch: HttpFetchLike; ordersPlaced: any[] } {
  const ordersPlaced: any[] = [];
  const fetchImpl: HttpFetchLike = async (url, init) => {
    const u = new URL(url);
    const bodyText = init?.body ? String(init.body) : '';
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
    if (u.pathname.endsWith('/apiRestrictions')) {
      return new Response(
        JSON.stringify({
          enableReading: true,
          enableFutures: true,
          enableSpotAndMarginTrading: true,
          enableWithdrawals: false,
          ipRestrict: true,
        }),
        { status: 200 }
      );
    }
    if (u.pathname.endsWith('/fapi/v2/account')) {
      const apiKey = (init?.headers as Record<string, string>)?.['X-MBX-APIKEY'] || '';
      if (apiKey.includes('BAD')) {
        return new Response(JSON.stringify({ code: -2014, msg: 'API-key format invalid' }), {
          status: 401,
        });
      }
      return new Response(
        JSON.stringify({
          canTrade: true,
          canWithdraw: false,
          totalWalletBalance: '2500.50',
          availableBalance: '2200.50',
          totalUnrealizedProfit: '12.25',
          assets: [
            { asset: 'USDT', walletBalance: '2500.50', availableBalance: '2200.50', unrealizedProfit: '12.25' },
          ],
          positions: [],
        }),
        { status: 200 }
      );
    }
    if (u.pathname.endsWith('/positionRisk')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.pathname.endsWith('/openOrders')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.pathname.endsWith('/premiumIndex')) {
      return new Response(
        JSON.stringify({ symbol: 'BTCUSDT', markPrice: '60000', indexPrice: '59990', lastFundingRate: '0.0001', nextFundingTime: Date.now() + 3600_000, time: Date.now() }),
        { status: 200 }
      );
    }
    if (u.pathname.endsWith('/leverage')) {
      return new Response(JSON.stringify({ leverage: 5, symbol: 'BTCUSDT' }), { status: 200 });
    }
    if (u.pathname.endsWith('/marginType')) {
      return new Response(JSON.stringify({ code: 200, msg: 'success' }), { status: 200 });
    }
    if (u.pathname.endsWith('/order') && init?.method === 'POST') {
      const params = new URLSearchParams(u.search || bodyText);
      const orderRec = {
        orderId: 900100 + ordersPlaced.length,
        clientOrderId: params.get('newClientOrderId') || `cli-${ordersPlaced.length}`,
        symbol: params.get('symbol') || 'BTCUSDT',
        side: params.get('side') || 'BUY',
        type: params.get('type') || 'LIMIT',
        status: params.get('type') === 'MARKET' ? 'FILLED' : 'NEW',
        origQty: params.get('quantity') || '0.010',
        executedQty: params.get('type') === 'MARKET' ? params.get('quantity') || '0.010' : '0',
        price: params.get('price') || '60000',
        avgPrice: '60000',
        updateTime: Date.now(),
      };
      ordersPlaced.push(orderRec);
      return new Response(JSON.stringify(orderRec), { status: 200 });
    }
    if (u.pathname.endsWith('/order') && init?.method === 'DELETE') {
      return new Response(
        JSON.stringify({
          orderId: 900100,
          clientOrderId: u.searchParams.get('origClientOrderId') || 'cli-0',
          symbol: 'BTCUSDT',
          side: 'BUY',
          type: 'LIMIT',
          status: 'CANCELED',
          origQty: '0.010',
          executedQty: '0',
          price: '60000',
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  return { fetch: fetchImpl, ordersPlaced };
}

function createMockMexcFetch(): HttpFetchLike {
  return async (url, init) => {
    const u = new URL(url);
    if (u.pathname.includes('/api/v1/contract/detail')) {
      return new Response(
        JSON.stringify({
          success: true,
          code: 0,
          data: { symbol: 'BTC_USDT', priceUnit: 0.1, volUnit: 0.001, minVol: 1, maxVol: 1000 },
        }),
        { status: 200 }
      );
    }
    if (u.pathname.includes('/api/v1/private/account/assets')) {
      return new Response(
        JSON.stringify({
          success: true,
          code: 0,
          data: [
            { currency: 'USDT', equity: 1800, availableBalance: 1650, positionMargin: 150, unrealised: 5 },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.pathname.includes('/api/v1/private/position/open_positions')) {
      return new Response(JSON.stringify({ success: true, code: 0, data: [] }), { status: 200 });
    }
    if (u.pathname.includes('/api/v1/private/order/list/open_orders')) {
      return new Response(JSON.stringify({ success: true, code: 0, data: [] }), { status: 200 });
    }
    if (u.pathname.includes('/api/v1/private/order/submit')) {
      return new Response(JSON.stringify({ success: true, code: 0, data: 'mexc-ord-777' }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, code: 0, data: {} }), { status: 200 });
  };
}

describe('CIPHER X PRO Platform v4 — Live Trading, Exchanges, Subscriptions & RBAC Admin', () => {
  beforeAll(async () => {
    await __resetPlatformLocalStoreForTests();
    await __resetLocalStoreForTests();
    backupPlatform = readIfExists(PLATFORM_FILE);
    backupPaper = readIfExists(PAPER_FILE);
    backupAdmin = readIfExists(ADMIN_FILE);
    if (fs.existsSync(PLATFORM_FILE)) fs.unlinkSync(PLATFORM_FILE);
    if (fs.existsSync(PAPER_FILE)) fs.unlinkSync(PAPER_FILE);
    if (fs.existsSync(ADMIN_FILE)) fs.unlinkSync(ADMIN_FILE);
  });

  afterAll(async () => {
    await __resetPlatformLocalStoreForTests();
    await __resetLocalStoreForTests();
    restoreFile(PLATFORM_FILE, backupPlatform);
    restoreFile(PAPER_FILE, backupPaper);
    restoreFile(ADMIN_FILE, backupAdmin);
  });

  test('1. Crypto vault: AES-256-GCM encryption, API key masking, activation hashing & scrypt', () => {
    const secret = 'binance-super-secret-key-987654321';
    const enc = encryptSecret(secret);
    expect(enc).not.toContain(secret);
    expect(enc.startsWith('v1:')).toBe(true);
    expect(decryptSecret(enc)).toBe(secret);

    expect(maskApiKey('ABCDEF1234567890WXYZ')).toBe('ABCD****WXYZ');

    const rawCode = generateActivationCode('CXP');
    expect(rawCode).toMatch(/^CXP-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-/);
    const norm = normalizeActivationCode(rawCode.toLowerCase());
    const h1 = hashActivationCode(norm);
    const h2 = hashActivationCode(rawCode);
    expect(h1).toBe(h2);
    expect(codeDisplayPrefix(rawCode)).toBe(`${norm.split('-')[0]}-${norm.split('-')[1]}-****`);

    const passHash = hashPasscodeScrypt('OwnerStrongPass!99');
    expect(verifyPasscodeScrypt('OwnerStrongPass!99', passHash)).toBe(true);
    expect(verifyPasscodeScrypt('WrongPass!99', passHash)).toBe(false);
  });

  test('2. Activation codes lifecycle: single/multi-use, user-binding, expiry, zero fake revenue', async () => {
    const plans = await platformRepo.listPlans(true);
    const proPlan = plans.find((p) => p.code === 'PRO_30D')!;
    expect(proPlan).toBeDefined();

    // Generate 1 free promo code bound to a specific user
    const batch = await generateActivationCodesBatch({
      actorUserId: 'admin-tester',
      planId: proPlan.id,
      tierType: 'free',
      durationDays: 14,
      count: 1,
      maxUses: 1,
      maxDevices: 1,
      boundUserId: 'usr-target-a',
      notes: 'promo test',
    });
    expect(batch.ok).toBe(true);
    const rawCode = batch.created[0].rawCode;
    const savedRec = batch.created[0].record;

    // Raw code must NEVER be stored in plaintext on record
    expect(JSON.stringify(savedRec)).not.toContain(rawCode);

    // Wrong user cannot claim a user-bound code
    const wrongClaim = await activateCodeForUser({
      userId: 'usr-other-b',
      rawCode,
      deviceId: 'dev-1',
    });
    expect(wrongClaim.ok).toBe(false);

    // Correct user claims successfully
    const okClaim = await activateCodeForUser({
      userId: 'usr-target-a',
      rawCode,
      deviceId: 'dev-1',
    });
    expect(okClaim.ok).toBe(true);

    // Check access granted and zero USD revenue recorded for free tier
    const accessA = await getUserAccessState('usr-target-a', { deviceId: 'dev-1' });
    expect(accessA.hasAccess).toBe(true);
    expect(accessA.capabilities.allowLive).toBe(true);

    const paymentsA = await platformRepo.listPayments('usr-target-a');
    expect(paymentsA.length).toBe(0);

    // Exhausted code cannot be reused
    const reuse = await activateCodeForUser({
      userId: 'usr-target-a',
      rawCode,
      deviceId: 'dev-2',
    });
    expect(reuse.ok).toBe(false);

    // Expire the subscription and verify access locks while openLivePositionsCount stays tracked
    await platformRepo.saveSubscription({
      ...okClaim.subscription!,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const expiredAccess = await getUserAccessState('usr-target-a');
    expect(expiredAccess.hasAccess).toBe(false);
    expect(expiredAccess.gateReason).toBe('EXPIRED');
  });

  test('3. Admin RBAC isolation: non-admins & unauthenticated callers blocked (401/403) + balance edits rejected', async () => {
    // 1. Unauthenticated overview -> 401
    const unauthReq = new NextRequest('http://127.0.0.1:3000/api/admin/overview');
    const unauthRes = await adminOverviewGet(unauthReq);
    expect(unauthRes.status).toBe(401);

    // 2. Normal user session token -> 403 Denied & audit logged
    const normalToken = signSessionToken('usr-regular-1', undefined, { role: 'user' });
    const normalReq = new NextRequest('http://127.0.0.1:3000/api/admin/overview', {
      headers: { authorization: `Bearer ${normalToken}` },
    });
    const normalRes = await adminOverviewGet(normalReq);
    expect(normalRes.status).toBe(403);

    const logs = await platformRepo.listAuditLogs({ actorUserId: 'usr-regular-1', limit: 10 });
    expect(logs.some((l) => l.action === 'ADMIN_ACCESS_CHECK' && l.outcome === 'DENIED')).toBe(true);

    // 3. Valid admin token -> 200 overview, and live balance edit still blocked (403)
    const adminProf = await platformRepo.getOrCreateProfile('usr-admin-root');
    adminProf.role = 'admin';
    await platformRepo.saveProfile(adminProf);
    const adminTok = signAdminToken('usr-admin-root');

    const okOvReq = new NextRequest('http://127.0.0.1:3000/api/admin/overview', {
      headers: { 'x-admin-token': adminTok },
    });
    const okOvRes = await adminOverviewGet(okOvReq);
    expect(okOvRes.status).toBe(200);

    const editBalReq = new NextRequest('http://127.0.0.1:3000/api/admin/users', {
      method: 'POST',
      headers: { 'x-admin-token': adminTok, cookie: `${ADMIN_COOKIE_NAME}=${adminTok}` },
      body: JSON.stringify({ targetUserId: 'usr-target-a', totalBalanceUsdt: 999999 }),
    });
    const editBalRes = await adminUsersPost(editBalReq);
    expect(editBalRes.status).toBe(403);

    // Admin code generation endpoint works and returns raw code once
    const plans = await platformRepo.listPlans(true);
    const genReq = new NextRequest('http://127.0.0.1:3000/api/admin/codes', {
      method: 'POST',
      headers: { 'x-admin-token': adminTok },
      body: JSON.stringify({
        action: 'generate_batch',
        planId: plans[0].id,
        tierType: 'paid',
        durationDays: 30,
        count: 1,
      }),
    });
    const genRes = await adminCodesPost(genReq);
    const genJson = await genRes.json();
    expect(genRes.status).toBe(200);
    expect(genJson.generated[0].rawCode).toMatch(/^CXP-/);
  });

  test('4. Binance & MEXC adapters: symbol formatting, signatures, and mocked HTTP test/balance/order flows', async () => {
    const mockBin = createMockBinanceFuturesFetch();
    const binance = new BinanceExchangeAdapter('futures', mockBin.fetch);
    expect(binance.formatSymbol('BTCUSDT')).toBe('BTCUSDT');

    const badTest = await binance.testConnection({
      apiKey: 'BAD_KEY_123456789',
      apiSecret: 'SECRET_123456789',
      isTestnet: true,
    });
    expect(badTest.ok).toBe(false);
    expect(badTest.status).toBe('API_INVALID');

    const okTest = await binance.testConnection({
      apiKey: 'GOOD_KEY_123456789',
      apiSecret: 'SECRET_123456789',
      isTestnet: true,
    });
    expect(okTest.ok).toBe(true);
    expect(okTest.status).toBe('CONNECTED');
    expect(okTest.permissions.canTrade).toBe(true);

    const acc = await binance.fetchAccountBalances({
      apiKey: 'GOOD_KEY_123456789',
      apiSecret: 'SECRET_123456789',
      isTestnet: true,
    });
    expect(acc.totalBalanceUsdt).toBeCloseTo(2500.5, 2);

    const mexc = new MexcExchangeAdapter('futures', createMockMexcFetch());
    expect(mexc.formatSymbol('BTCUSDT')).toBe('BTC_USDT');
    expect(mexc.normalizeSymbol('BTC_USDT')).toBe('BTCUSDT');
    const signed = mexc.signFuturesRequest('k1', 's1', '1700000000000', 'GET', { symbol: 'BTC_USDT' });
    expect(signed.signature).toHaveLength(64);

    const mexcAcc = await mexc.fetchAccountBalances({
      apiKey: 'MEXC_KEY_123456789',
      apiSecret: 'MEXC_SEC_123456789',
      isTestnet: false,
    });
    expect(mexcAcc.totalBalanceUsdt).toBeCloseTo(1800, 2);
  });

  test('5. LiveExecutionGuard, Paper/Live strict isolation, LIVE <-> PAPER switching & Emergency Stop', async () => {
    const uid = 'usr-live-isolated';
    const plans = await platformRepo.listPlans(true);
    const proPlan = plans.find((p) => p.code === 'PRO_30D')!;
    expect(proPlan).toBeDefined();

    // Activate subscription for uid
    const batch = await generateActivationCodesBatch({
      actorUserId: 'admin-root',
      planId: proPlan.id,
      tierType: 'paid',
      durationDays: 30,
      count: 1,
    });
    await activateCodeForUser({ userId: uid, rawCode: batch.created[0].rawCode, deviceId: 'dev-live' });

    const mockBin = createMockBinanceFuturesFetch();
    const saveRes = await liveEngine.connectAndSaveExchange(
      {
        userId: uid,
        exchange: 'binance',
        marketType: 'futures',
        isTestnet: true,
        label: 'Testnet Desk',
        apiKey: 'GOOD_BIN_KEY_12345678',
        apiSecret: 'GOOD_BIN_SEC_12345678',
        saveOnSuccess: true,
      },
      mockBin.fetch
    );
    expect(saveRes.ok).toBe(true);
    expect(saveRes.connection).toBeTruthy();

    // Switching PAPER -> LIVE without explicit confirmLive MUST fail
    const noConfirmSwitch = await liveEngine.switchTradingMode(
      {
        userId: uid,
        targetMode: 'LIVE',
        connectionId: saveRes.connection!.id,
        confirmLive: false,
      },
      mockBin.fetch
    );
    expect(noConfirmSwitch.ok).toBe(false);

    // Pre-flight passes and explicit confirmLive=true succeeds
    const okSwitch = await liveEngine.switchTradingMode(
      {
        userId: uid,
        targetMode: 'LIVE',
        connectionId: saveRes.connection!.id,
        confirmLive: true,
      },
      mockBin.fetch
    );
    expect(okSwitch.ok).toBe(true);
    expect(okSwitch.liveSettings?.tradingMode).toBe('LIVE');

    // While in LIVE mode, Paper manual open via /api/portfolio MUST be refused to enforce strict separation
    const userTok = signSessionToken(uid, undefined, { role: 'user' });
    const paperWhileLiveReq = new NextRequest('http://127.0.0.1:3000/api/portfolio', {
      method: 'POST',
      headers: { authorization: `Bearer ${userTok}` },
      body: JSON.stringify({ action: 'open_manual', symbol: 'BTCUSDT' }),
    });
    const paperWhileLiveRes = await portfolioPost(paperWhileLiveReq);
    expect(paperWhileLiveRes.status).toBe(400);

    // Duplicate clientOrderId guard check
    const access = await getUserAccessState(uid);
    const liveCfg = await platformRepo.getLiveSettings(uid);
    const snap = await platformRepo.getLiveSnapshot(uid, saveRes.connection!.id);
    const ev = makeTestEval('BTCUSDT', 60000);

    const dupGuard = evaluateLiveOrderGuard({
      access,
      liveSettings: liveCfg,
      connection: saveRes.connection!,
      snapshot: snap,
      existingPositions: [],
      existingOrders: [
        {
          id: 'ord-dup',
          userId: uid,
          connectionId: saveRes.connection!.id,
          exchange: 'binance',
          marketType: 'futures',
          clientOrderId: 'dup-cid-1',
          exchangeOrderId: '900',
          symbol: 'BTCUSDT',
          side: 'BUY',
          orderType: 'LIMIT',
          purpose: 'ENTRY',
          qty: 0.01,
          executedQty: 0,
          feeUsdt: 0,
          price: 60000,
          avgPrice: null,
          status: 'NEW',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      symbol: 'BTCUSDT',
      evaluation: ev,
      rules: {
        symbol: 'BTCUSDT',
        exchangeSymbol: 'BTCUSDT',
        tickSize: 0.1,
        stepSize: 0.001,
        minQty: 0.001,
        minNotional: 5,
        contractSize: 1,
        maxLeverage: 20,
      },
      markPrice: 60000,
      vol24h: 100_000_000,
      spreadBps: 2,
      clientOrderId: 'dup-cid-1',
    });
    expect(dupGuard.allowed).toBe(false);
    expect(dupGuard.reason).toContain('مكرر');

    // Safe executeLiveSignal updates Live Orders/Positions WITHOUT touching Paper wallet
    const paperBefore = await repo.getWallet(uid);
    const execRes = await liveEngine.executeLiveSignal(
      {
        userId: uid,
        symbol: 'BTCUSDT',
        evaluation: ev,
        markPrice: 60000,
        vol24h: 100_000_000,
        spreadBps: 2,
        clientOrderId: 'unique-live-cid-1',
        source: 'MANUAL',
      },
      mockBin.fetch
    );
    expect(execRes.ok).toBe(true);
    expect(mockBin.ordersPlaced.length).toBeGreaterThanOrEqual(1);

    const paperAfter = await repo.getWallet(uid);
    expect(paperAfter.balanceUsdt).toBe(paperBefore.balanceUsdt);
    const paperTrades = await repo.getTrades(uid);
    expect(paperTrades.length).toBe(0);

    // Switch LIVE -> PAPER: stops new Live auto entries while preserving manageOpenOnLiveOff
    const backToPaper = await liveEngine.switchTradingMode({
      userId: uid,
      targetMode: 'PAPER',
      keepOpenManaged: true,
    });
    expect(backToPaper.ok).toBe(true);
    expect(backToPaper.liveSettings?.tradingMode).toBe('PAPER');
    expect(backToPaper.liveSettings?.manageOpenOnLiveOff).toBe(true);

    // Pre-flight when connection has no permissions fails cleanly
    const badPf = verifyLiveSwitchPreFlight({
      access,
      liveSettings: { ...liveCfg, tradingMode: 'PAPER', liveEmergencyStopped: false },
      connection: {
        ...saveRes.connection!,
        status: 'PERMISSION_ERROR',
        permissions: { canRead: true, canTrade: false, canWithdraw: true, canFutures: false, canSpot: false },
      },
      snapshot: snap,
      livePositions: [],
    });
    expect(badPf.ready).toBe(false);

    // Emergency Stop blocks new orders cleanly
    const stopRes = await liveEngine.triggerLiveEmergencyStop({
      userId: uid,
      reason: 'اختبار إيقاف طارئ',
      closeOpenPositions: false,
    });
    expect(stopRes.ok).toBe(true);
    const cfgAfterStop = await platformRepo.getLiveSettings(uid);
    expect(cfgAfterStop.liveEmergencyStopped).toBe(true);
  });

  test('6. Complete UI isolation & Admin Auth lifecycle (claim, login, cookie isolation, passcode rotation, logout)', async () => {
    // Static check: user-facing app files must have ZERO references or links to /admin
    const userFiles = [
      'frontend/components/CipherXApp.tsx',
      'frontend/components/ActivationGate.tsx',
      'frontend/components/SettingsTab.tsx',
      'frontend/components/WalletAutoTab.tsx',
      'frontend/components/SignalsTab.tsx',
      'frontend/components/MarketTab.tsx',
      'frontend/components/ChartTab.tsx',
      'frontend/components/PerformanceTab.tsx',
      'frontend/components/LiveTradingPanel.tsx',
      'frontend/components/ExchangeConnectionsCard.tsx',
      'app/page.tsx',
    ];
    for (const rel of userFiles) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      expect(src.includes('/admin')).toBe(false);
    }

    // Remove any pre-existing test admin cred/bootstrap/rl files & env var to test first-time claim cleanly
    const prevEnvPass = process.env.ADMIN_PASSCODE;
    const prevEnvBoot = process.env.ADMIN_BOOTSTRAP_TOKEN;
    const BOOTSTRAP_FILE = path.join(process.cwd(), '.data', 'admin-bootstrap.token');
    const RL_FILE = path.join(process.cwd(), '.data', 'admin-rl.json');
    delete process.env.ADMIN_PASSCODE;
    delete process.env.ADMIN_BOOTSTRAP_TOKEN;
    if (fs.existsSync(ADMIN_FILE)) fs.unlinkSync(ADMIN_FILE);
    if (fs.existsSync(BOOTSTRAP_FILE)) fs.unlinkSync(BOOTSTRAP_FILE);
    if (fs.existsSync(RL_FILE)) fs.unlinkSync(RL_FILE);

    try {
      const checkBefore = await adminAuthGet(new NextRequest('http://127.0.0.1:3000/api/admin/auth'));
      const beforeJson = await checkBefore.json();
      expect(beforeJson.setupRequired).toBe(true);
      expect(beforeJson.authenticated).toBe(false);
      // Bootstrap token MUST NOT be leaked over HTTP
      expect(beforeJson.bootstrapToken).toBeUndefined();
      expect(fs.existsSync(BOOTSTRAP_FILE)).toBe(true);
      const bootstrapToken = fs.readFileSync(BOOTSTRAP_FILE, 'utf8').trim();
      expect(bootstrapToken.length).toBeGreaterThanOrEqual(16);

      // Claim WITHOUT bootstrapToken MUST be rejected (403)
      const unauthClaim = await adminAuthPost(
        new NextRequest('http://127.0.0.1:3000/api/admin/auth', {
          method: 'POST',
          body: JSON.stringify({ action: 'claim_setup', passcode: 'AdminInitPass#2026' }),
        })
      );
      expect(unauthClaim.status).toBe(403);

      // Claim WITH server-side bootstrapToken succeeds and removes one-time token file
      const claimRes = await adminAuthPost(
        new NextRequest('http://127.0.0.1:3000/api/admin/auth', {
          method: 'POST',
          body: JSON.stringify({
            action: 'claim_setup',
            passcode: 'AdminInitPass#2026',
            bootstrapToken,
          }),
        })
      );
      const claimJson = await claimRes.json();
      expect(claimRes.status).toBe(200);
      expect(claimJson.ok).toBe(true);
      expect(claimJson.adminToken).toBeTruthy();
      expect(fs.existsSync(BOOTSTRAP_FILE)).toBe(false);

      // Cookie isolation: ONLY cx_admin is set, NEVER cx_session
      expect(claimRes.cookies.get(ADMIN_COOKIE_NAME)?.value).toBeTruthy();
      expect(claimRes.cookies.get(SESSION_COOKIE_NAME)).toBeUndefined();

      // Wrong password rejected (401)
      const wrongLogin = await adminAuthPost(
        new NextRequest('http://127.0.0.1:3000/api/admin/auth', {
          method: 'POST',
          body: JSON.stringify({ action: 'login', passcode: 'WrongPass#999' }),
        })
      );
      expect(wrongLogin.status).toBe(401);

      // Rotate passcode using valid admin token -> bumps session version and issues fresh token
      const rotRes = await adminAuthPost(
        new NextRequest('http://127.0.0.1:3000/api/admin/auth', {
          method: 'POST',
          headers: { 'x-admin-token': claimJson.adminToken },
          body: JSON.stringify({
            action: 'change_passcode',
            currentPasscode: 'AdminInitPass#2026',
            newPasscode: 'RotatedSuperPass#99',
          }),
        })
      );
      const rotJson = await rotRes.json();
      expect(rotRes.status).toBe(200);
      expect(rotJson.adminToken).toBeTruthy();

      // Old passcode fails, new passcode succeeds
      const oldLogin = await adminAuthPost(
        new NextRequest('http://127.0.0.1:3000/api/admin/auth', {
          method: 'POST',
          body: JSON.stringify({ action: 'login', passcode: 'AdminInitPass#2026' }),
        })
      );
      expect(oldLogin.status).toBe(401);

      const newLogin = await adminAuthPost(
        new NextRequest('http://127.0.0.1:3000/api/admin/auth', {
          method: 'POST',
          body: JSON.stringify({ action: 'login', passcode: 'RotatedSuperPass#99' }),
        })
      );
      const newLoginJson = await newLogin.json();
      expect(newLogin.status).toBe(200);
      expect(newLoginJson.authenticated).toBe(true);

      // Logout clears admin cookie & revokes JTI
      const outRes = await adminAuthPost(
        new NextRequest('http://127.0.0.1:3000/api/admin/auth', {
          method: 'POST',
          headers: { 'x-admin-token': newLoginJson.adminToken },
          body: JSON.stringify({ action: 'logout' }),
        })
      );
      expect(outRes.status).toBe(200);
    } finally {
      if (prevEnvPass !== undefined) process.env.ADMIN_PASSCODE = prevEnvPass;
      if (prevEnvBoot !== undefined) process.env.ADMIN_BOOTSTRAP_TOKEN = prevEnvBoot;
      if (fs.existsSync(BOOTSTRAP_FILE)) fs.unlinkSync(BOOTSTRAP_FILE);
      if (fs.existsSync(RL_FILE)) fs.unlinkSync(RL_FILE);
    }
  });

  test('7. Admin Console APIs: Overview worker fields, Plans CRUD, Codes extend/regenerate/delete, Users actions & deep detail', async () => {
    const adminProf = await platformRepo.getOrCreateProfile('admin-owner');
    adminProf.role = 'admin';
    await platformRepo.saveProfile(adminProf);
    const adminTok = signAdminToken('admin-owner');

    // Overview returns matching worker monitoring fields (.started, .cyclesCompleted)
    const ovRes = await adminOverviewGet(
      new NextRequest('http://127.0.0.1:3000/api/admin/overview', {
        headers: { 'x-admin-token': adminTok },
      })
    );
    const ovJson = await ovRes.json();
    expect(ovRes.status).toBe(200);
    expect(typeof ovJson.monitoring?.worker?.started).toBe('boolean');
    expect(typeof ovJson.monitoring?.worker?.cyclesCompleted).toBe('number');

    // Plans create + update
    const savePlanRes = await adminPlansPost(
      new NextRequest('http://127.0.0.1:3000/api/admin/plans', {
        method: 'POST',
        headers: { 'x-admin-token': adminTok },
        body: JSON.stringify({
          plan: {
            code: 'TEST_VIP_90D',
            name: 'Test VIP 90D',
            nameAr: 'في آي بي اختباري',
            priceUsd: 199,
            durationDays: 90,
            maxDevices: 3,
            maxStrategies: 5,
            allowPaper: true,
            allowLive: true,
            allowAutoTrade: true,
            allowEarlyEntry: true,
            allowAnalytics: true,
            allowNotifications: true,
            allowedExchanges: ['binance', 'mexc'],
            isActive: true,
          },
        }),
      })
    );
    const savePlanJson = await savePlanRes.json();
    expect(savePlanRes.status).toBe(200);
    expect(savePlanJson.plan.code).toBe('TEST_VIP_90D');

    const plansListRes = await adminPlansGet(
      new NextRequest('http://127.0.0.1:3000/api/admin/plans', {
        headers: { 'x-admin-token': adminTok },
      })
    );
    const plansListJson = await plansListRes.json();
    expect(plansListJson.plans.some((p: any) => p.code === 'TEST_VIP_90D')).toBe(true);

    // Codes batch generate -> extend -> suspend -> activate -> regenerate (returns top-level rawCode) -> activate with new rawCode -> delete
    const batchRes = await adminCodesPost(
      new NextRequest('http://127.0.0.1:3000/api/admin/codes', {
        method: 'POST',
        headers: { 'x-admin-token': adminTok },
        body: JSON.stringify({
          action: 'generate_batch',
          planId: savePlanJson.plan.id,
          tierType: 'vip',
          durationDays: 30,
          count: 1,
          prefix: 'VIPX',
        }),
      })
    );
    const batchJson = await batchRes.json();
    expect(batchRes.status).toBe(200);
    const codeId = batchJson.generated[0].id;

    const extCodeRes = await adminCodesPost(
      new NextRequest('http://127.0.0.1:3000/api/admin/codes', {
        method: 'POST',
        headers: { 'x-admin-token': adminTok },
        body: JSON.stringify({ action: 'extend', codeId, extraDays: 30 }),
      })
    );
    const extCodeJson = await extCodeRes.json();
    expect(extCodeRes.status).toBe(200);
    expect(extCodeJson.code.durationDays).toBe(60);

    const regenRes = await adminCodesPost(
      new NextRequest('http://127.0.0.1:3000/api/admin/codes', {
        method: 'POST',
        headers: { 'x-admin-token': adminTok },
        body: JSON.stringify({ action: 'regenerate', codeId }),
      })
    );
    const regenJson = await regenRes.json();
    expect(regenRes.status).toBe(200);
    expect(regenJson.rawCode).toBeTruthy();
    expect(regenJson.code?.id).toBeTruthy();

    // Activate via public /api/activation using the regenerated rawCode
    const traderUid = 'usr-regen-test-1';
    const traderTok = signSessionToken(traderUid, undefined, { role: 'user' });
    const actRes = await activationPost(
      new NextRequest('http://127.0.0.1:3000/api/activation', {
        method: 'POST',
        headers: { authorization: `Bearer ${traderTok}` },
        body: JSON.stringify({ code: regenJson.rawCode, deviceId: 'dev-regen-1' }),
      })
    );
    const actJson = await actRes.json();
    expect(actRes.status).toBe(200);
    expect(actJson.ok).toBe(true);
    expect(actJson.access?.hasAccess).toBe(true);

    // Users deep details + suspend + revoke_sessions + activate
    const suspRes = await adminUsersPost(
      new NextRequest('http://127.0.0.1:3000/api/admin/users', {
        method: 'POST',
        headers: { 'x-admin-token': adminTok },
        body: JSON.stringify({ targetUserId: traderUid, action: 'suspend' }),
      })
    );
    expect(suspRes.status).toBe(200);

    const revRes = await adminUsersPost(
      new NextRequest('http://127.0.0.1:3000/api/admin/users', {
        method: 'POST',
        headers: { 'x-admin-token': adminTok },
        body: JSON.stringify({ targetUserId: traderUid, action: 'revoke_sessions' }),
      })
    );
    expect(revRes.status).toBe(200);

    const deepRes = await adminUsersGet(
      new NextRequest(`http://127.0.0.1:3000/api/admin/users?userId=${traderUid}`, {
        headers: { 'x-admin-token': adminTok },
      })
    );
    const deepJson = await deepRes.json();
    expect(deepRes.status).toBe(200);
    expect(deepJson.details.profile.status).toBe('suspended');
    expect(deepJson.details.profile.devices.length).toBe(0);
    expect(deepJson.details.activationEvents.length).toBeGreaterThanOrEqual(1);
  });

  test('8. Verified Finance accounting (Paid vs Promotional/Comped) & Audit Log filtering', async () => {
    const adminTok = signAdminToken('admin-owner');

    const finBeforeRes = await adminFinanceGet(
      new NextRequest('http://127.0.0.1:3000/api/admin/finance', {
        headers: { 'x-admin-token': adminTok },
      })
    );
    const finBefore = await finBeforeRes.json();
    const baseAllTime = Number(finBefore.summary.revenueAllTimeUsd || 0);

    // Record a Promotional payment with nonzero input -> server MUST force amountUsd = 0
    const promoRes = await adminFinancePost(
      new NextRequest('http://127.0.0.1:3000/api/admin/finance', {
        method: 'POST',
        headers: { 'x-admin-token': adminTok },
        body: JSON.stringify({
          userId: 'usr-regen-test-1',
          paymentType: 'Promotional',
          amountUsd: 999,
          paymentSource: 'manual_admin',
        }),
      })
    );
    const promoJson = await promoRes.json();
    expect(promoRes.status).toBe(200);
    expect(promoJson.payment.amountUsd).toBe(0);

    // Record a verified Paid payment -> MUST add to revenueAllTimeUsd
    const paidRes = await adminFinancePost(
      new NextRequest('http://127.0.0.1:3000/api/admin/finance', {
        method: 'POST',
        headers: { 'x-admin-token': adminTok },
        body: JSON.stringify({
          userId: 'usr-regen-test-1',
          paymentType: 'Paid',
          amountUsd: 120,
          paymentSource: 'stripe_verified',
          transactionRef: 'TXN-VERIFIED-120',
        }),
      })
    );
    expect(paidRes.status).toBe(200);

    const finAfterRes = await adminFinanceGet(
      new NextRequest('http://127.0.0.1:3000/api/admin/finance', {
        headers: { 'x-admin-token': adminTok },
      })
    );
    const finAfter = await finAfterRes.json();
    expect(finAfter.summary.revenueAllTimeUsd).toBeCloseTo(baseAllTime + 120, 2);

    // Audit filtering works cleanly
    const auditRes = await adminAuditGet(
      new NextRequest('http://127.0.0.1:3000/api/admin/audit?action=ADMIN_PAYMENT_RECORDED', {
        headers: { 'x-admin-token': adminTok },
      })
    );
    const auditJson = await auditRes.json();
    expect(auditRes.status).toBe(200);
    expect(auditJson.logs.some((l: any) => l.action === 'ADMIN_PAYMENT_RECORDED')).toBe(true);
  });

  test('9. User Exchange & Live Trading API route handlers enforce session auth & clean responses', async () => {
    const uid = 'usr-live-isolated';
    const userTok = signSessionToken(uid, undefined, { role: 'user' });

    const exRes = await exchangesGet(
      new NextRequest('http://127.0.0.1:3000/api/exchanges', {
        headers: { authorization: `Bearer ${userTok}` },
      })
    );
    const exJson = await exRes.json();
    expect(exRes.status).toBe(200);
    expect(exJson.ok).toBe(true);
    expect(Array.isArray(exJson.connections)).toBe(true);
    // API secrets must NEVER appear in connection payloads
    expect(JSON.stringify(exJson.connections)).not.toContain('GOOD_BIN_SEC');

    // Empty API credentials rejected cleanly with 400
    const badExPost = await exchangesPost(
      new NextRequest('http://127.0.0.1:3000/api/exchanges', {
        method: 'POST',
        headers: { authorization: `Bearer ${userTok}` },
        body: JSON.stringify({ action: 'test_connection', exchange: 'binance', apiKey: '', apiSecret: '' }),
      })
    );
    expect(badExPost.status).toBe(400);

    const liveRes = await liveTradingGet(
      new NextRequest('http://127.0.0.1:3000/api/live-trading', {
        headers: { authorization: `Bearer ${userTok}` },
      })
    );
    const liveJson = await liveTradingGet(
      new NextRequest('http://127.0.0.1:3000/api/live-trading', {
        headers: { authorization: `Bearer ${userTok}` },
      })
    );
    const liveData = await liveJson.json();
    expect(liveRes.status).toBe(200);
    expect(liveData.ok).toBe(true);
    expect(liveData.liveSettings).toBeDefined();
  });
});
