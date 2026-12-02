import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';

delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

import {
  ADMIN_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  ensureAdminBootstrapToken,
  signSessionToken,
} from '../backend/server/auth-guard';
import {
  __resetPlatformLocalStoreForTests,
  __resetPlatformSupabaseCacheForTests,
  buildPublicTelegramActivation,
  platformRepo,
  sanitizeTelegramActivationConfig,
} from '../backend/server/platform-repo';
import { __resetLocalStoreForTests, __setSupabaseAdminForTests } from '../backend/server/repository';
import { POST as adminAuthPost } from '../app/api/admin/auth/route';
import { GET as adminSettingsGet, POST as adminSettingsPost } from '../app/api/admin/settings/route';
import { GET as activationGet } from '../app/api/activation/route';
import { GET as authSessionGet } from '../app/api/auth/session/route';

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
  opts?: {
    method?: string;
    body?: unknown;
    origin?: string;
    userToken?: string;
    adminToken?: string;
  }
) {
  const headers: Record<string, string> = {
    host: 'localhost:3000',
    origin: opts?.origin ?? 'http://localhost:3000',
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

let adminToken = '';

describe('Telegram Activation Bot Config, Admin Settings API & English Primary Locale', () => {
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

    const bootstrap = ensureAdminBootstrapToken();
    const res = await adminAuthPost(
      makeReq('http://localhost:3000/api/admin/auth', {
        method: 'POST',
        body: { action: 'claim_setup', passcode: 'AdminStrong#2026', bootstrapToken: bootstrap },
      })
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(typeof json.adminToken).toBe('string');
    adminToken = json.adminToken;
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

  test('1. Enforces Admin RBAC and same-origin protection on /api/admin/settings', async () => {
    const unauthGet = await adminSettingsGet(makeReq('http://localhost:3000/api/admin/settings'));
    expect([401, 403]).toContain(unauthGet.status);

    const traderToken = signSessionToken('usr-normal-trader');
    const traderGet = await adminSettingsGet(
      makeReq('http://localhost:3000/api/admin/settings', { userToken: traderToken })
    );
    expect([401, 403]).toContain(traderGet.status);

    const traderPost = await adminSettingsPost(
      makeReq('http://localhost:3000/api/admin/settings', {
        method: 'POST',
        userToken: traderToken,
        body: { enabled: true, botUsername: 'CipherXActivateBot' },
      })
    );
    expect([401, 403]).toContain(traderPost.status);

    const crossOriginPost = await adminSettingsPost(
      makeReq('http://localhost:3000/api/admin/settings', {
        method: 'POST',
        adminToken,
        origin: 'https://evil-attacker.example',
        body: { enabled: true, botUsername: 'CipherXActivateBot' },
      })
    );
    expect(crossOriginPost.status).toBe(403);
  });

  test('2. Admin updates Telegram activation bot settings, validates URLs, persists & writes audit log', async () => {
    // Unsafe URLs must be rejected in strict validation
    for (const badUrl of [
      'javascript:alert(1)',
      'http://t.me/CipherBot',
      'https://evil.com/phishing',
      'https://user:pass@t.me/CipherBot',
    ]) {
      const badRes = await adminSettingsPost(
        makeReq('http://localhost:3000/api/admin/settings', {
          method: 'POST',
          adminToken,
          body: { enabled: true, botUrl: badUrl },
        })
      );
      expect(badRes.status).toBe(400);
    }

    // Enabling without either username or URL must be rejected
    const emptyEnableRes = await adminSettingsPost(
      makeReq('http://localhost:3000/api/admin/settings', {
        method: 'POST',
        adminToken,
        body: { enabled: true, botUsername: '', botUrl: '' },
      })
    );
    expect(emptyEnableRes.status).toBe(400);

    // Valid save by admin
    const saveRes = await adminSettingsPost(
      makeReq('http://localhost:3000/api/admin/settings', {
        method: 'POST',
        adminToken,
        body: {
          enabled: true,
          botUsername: '@CipherActivateBot',
          botUrl: '',
          startParam: 'pro_key',
          buttonLabelEn: 'Get Key via Telegram',
          buttonLabelAr: 'الحصول على كود عبر تيليجرام',
          helperTextEn: 'Start our verified Telegram bot to receive your instant key.',
          helperTextAr: 'افتح البوت الرسمي للحصول على كود التفعيل فوراً.',
          supportHandle: '@CipherSupport',
        },
      })
    );
    expect(saveRes.status).toBe(200);
    const saveJson = await saveRes.json();
    expect(saveJson.ok).toBe(true);
    expect(saveJson.telegramActivation.enabled).toBe(true);
    expect(saveJson.telegramActivation.botUsername).toBe('CipherActivateBot');
    expect(saveJson.telegramActivation.startParam).toBe('pro_key');
    expect(saveJson.telegramActivation.supportHandle).toBe('CipherSupport');

    const stored = await platformRepo.getTelegramActivationConfig();
    expect(stored.enabled).toBe(true);
    expect(stored.botUsername).toBe('CipherActivateBot');

    const auditLogs = await platformRepo.listAuditLogs({ limit: 20 });
    const botAudit = auditLogs.find((a) => a.action === 'ADMIN_TELEGRAM_BOT_UPDATED');
    expect(botAudit).toBeDefined();
    expect(botAudit?.outcome).toBe('SUCCESS');

    // Public endpoints expose sanitized resolvedUrl
    const pubActRes = await activationGet(
      makeReq('http://localhost:3000/api/activation?public=1')
    );
    expect(pubActRes.status).toBe(200);
    const pubActJson = await pubActRes.json();
    expect(pubActJson.telegramActivation.enabled).toBe(true);
    expect(pubActJson.telegramActivation.resolvedUrl).toBe(
      'https://t.me/CipherActivateBot?start=pro_key'
    );

    const sessionRes = await authSessionGet(
      makeReq('http://localhost:3000/api/auth/session?issue=1')
    );
    expect(sessionRes.status).toBe(200);
    const sessionJson = await sessionRes.json();
    expect(sessionJson.telegramActivation.resolvedUrl).toBe(
      'https://t.me/CipherActivateBot?start=pro_key'
    );

    // Custom https://t.me URL merges startParam properly and disabling hides resolvedUrl
    const customUrlRes = await adminSettingsPost(
      makeReq('http://localhost:3000/api/admin/settings', {
        method: 'POST',
        adminToken,
        body: {
          enabled: true,
          botUsername: '',
          botUrl: 'https://t.me/CustomCipherBot',
          startParam: 'vip99',
        },
      })
    );
    expect(customUrlRes.status).toBe(200);
    const customPub = await (
      await activationGet(makeReq('http://localhost:3000/api/activation?public=1'))
    ).json();
    expect(customPub.telegramActivation.resolvedUrl).toBe(
      'https://t.me/CustomCipherBot?start=vip99'
    );

    const disableRes = await adminSettingsPost(
      makeReq('http://localhost:3000/api/admin/settings', {
        method: 'POST',
        adminToken,
        body: { enabled: false, botUsername: 'CipherActivateBot' },
      })
    );
    expect(disableRes.status).toBe(200);
    const disabledPub = await (
      await activationGet(makeReq('http://localhost:3000/api/activation?public=1'))
    ).json();
    expect(disabledPub.telegramActivation.enabled).toBe(false);
    expect(disabledPub.telegramActivation.resolvedUrl).toBeNull();
  });

  test('3. Non-strict sanitizer strips tampered URLs when building public config', () => {
    const safe = sanitizeTelegramActivationConfig(
      {
        enabled: true,
        botUrl: 'javascript:alert(document.cookie)',
        botUsername: 'ValidBot_01',
        startParam: 'bad param!',
      },
      { strict: false }
    );
    expect(safe.botUrl).toBe('');
    expect(safe.startParam).toBe('');
    const pub = buildPublicTelegramActivation(safe);
    expect(pub.resolvedUrl).toBe('https://t.me/ValidBot_01');
  });

  test('4. Primary language defaults to English LTR across layout, manifest, ActivationGate & AdminDashboard', () => {
    const layout = fs.readFileSync(path.join(process.cwd(), 'app/layout.tsx'), 'utf8');
    expect(layout).toMatch(/<html[\s\S]*?lang="en"[\s\S]*?dir="ltr"/);

    const manifest = fs.readFileSync(path.join(process.cwd(), 'app/manifest.ts'), 'utf8');
    expect(manifest).toContain("dir: 'ltr'");
    expect(manifest).toContain("lang: 'en'");

    const gate = fs.readFileSync(
      path.join(process.cwd(), 'frontend/components/ActivationGate.tsx'),
      'utf8'
    );
    expect(gate).toMatch(/useState<'(?:ar' \| 'en|en' \| 'ar)'>\('en'\)/);
    expect(gate).toContain('target="_blank"');
    expect(gate).toContain('rel="noopener noreferrer"');
    expect(gate).toContain('getSafeTelegramHref');

    const adminDash = fs.readFileSync(
      path.join(process.cwd(), 'frontend/components/admin/AdminDashboard.tsx'),
      'utf8'
    );
    expect(adminDash).toMatch(/useState<'(?:ar' \| 'en|en' \| 'ar)'>\('en'\)/);
    expect(adminDash).toContain("id: 'telegram'");
    expect(adminDash).toContain('/api/admin/settings');
  });
});
