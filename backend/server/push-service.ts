import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import * as webpush from 'web-push';
import type { AppNotification } from '../../shared/cx-engine/types';
import { repo, SYSTEM_WORKER_USER_ID } from './repository';

const VAPID_FILE = path.join(process.env.VERCEL === '1' ? '/tmp/.cipher-data' : process.cwd(), '.data', 'vapid.json');

interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
  keyPairMismatch?: boolean;
  envSig?: string;
}

const g = globalThis as unknown as { __cipherVapid?: VapidKeys };

const DEFAULT_VAPID_SUBJECT = 'mailto:admin@cipherxpro.local';

function cleanVapidKey(raw?: string): string {
  return (raw || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/\s+/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function doesVapidPairMatch(publicKey: string, privateKey: string): boolean {
  try {
    const privBuf = Buffer.from(cleanVapidKey(privateKey), 'base64url');
    const pubBuf = Buffer.from(cleanVapidKey(publicKey), 'base64url');
    if (privBuf.length !== 32 || pubBuf.length !== 65) return false;
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(privBuf);
    const derived = ecdh.getPublicKey();
    return derived.length === pubBuf.length && crypto.timingSafeEqual(derived, pubBuf);
  } catch {
    return false;
  }
}

function normalizeVapidSubject(raw?: string): string {
  let val = (raw || '').trim().replace(/^["']|["']$/g, '').trim();
  if (!val) return DEFAULT_VAPID_SUBJECT;
  if (!/^mailto:/i.test(val) && !/^https?:\/\//i.test(val)) {
    if (val.includes('@') && !val.includes('://')) {
      val = `mailto:${val}`;
    } else {
      return DEFAULT_VAPID_SUBJECT;
    }
  }
  try {
    const parsed = new URL(val);
    if (parsed.protocol === 'mailto:' || parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return val;
    }
  } catch {
    // invalid URL -> fall back safely
  }
  return DEFAULT_VAPID_SUBJECT;
}

export function isStalePushSubscriptionError(err: unknown): boolean {
  const e = (err || {}) as { statusCode?: number; body?: unknown; message?: unknown };
  const code = Number(e.statusCode || 0);
  if (code === 404 || code === 410 || code === 403) {
    return true;
  }
  if (code === 400 || code === 401) {
    const text = `${String(e.body || '')} ${String(e.message || '')}`;
    if (
      /VapidPkHashMismatch|VAPID|applicationServerKey|credentials.*do not correspond|public key|unsubscribed|invalid.*subscription/i.test(
        text
      )
    ) {
      return true;
    }
  }
  return false;
}

export function getVapidKeys(): VapidKeys {
  const envPub = cleanVapidKey(process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY);
  const envPriv = cleanVapidKey(process.env.VAPID_PRIVATE_KEY);
  const subject = normalizeVapidSubject(process.env.VAPID_SUBJECT);
  const envSig = `${envPub}|${envPriv}|${subject}`;

  if (g.__cipherVapid && g.__cipherVapid.envSig === envSig) {
    return g.__cipherVapid;
  }

  if (envPub && envPriv) {
    const pairValid = doesVapidPairMatch(envPub, envPriv);
    try {
      webpush.setVapidDetails(subject, envPub, envPriv);
    } catch (e) {
      console.warn('[push] Invalid VAPID key format in environment:', (e as Error)?.message || e);
    }
    if (!pairValid) {
      console.warn(
        '[push] NEXT_PUBLIC_VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY do not form a matching P-256 keypair.'
      );
    }
    g.__cipherVapid = {
      publicKey: envPub,
      privateKey: envPriv,
      subject,
      keyPairMismatch: !pairValid,
      envSig,
    };
    return g.__cipherVapid;
  }

  try {
    if (fs.existsSync(VAPID_FILE)) {
      const saved = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
      const savedPub = cleanVapidKey(saved?.publicKey);
      const savedPriv = cleanVapidKey(saved?.privateKey);
      if (savedPub && savedPriv && doesVapidPairMatch(savedPub, savedPriv)) {
        webpush.setVapidDetails(subject, savedPub, savedPriv);
        g.__cipherVapid = {
          publicKey: savedPub,
          privateKey: savedPriv,
          subject,
          keyPairMismatch: false,
          envSig,
        };
        return g.__cipherVapid;
      }
    }
  } catch {
    // regenerate below
  }

  const keys = webpush.generateVAPIDKeys();
  try {
    const dir = path.dirname(VAPID_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(VAPID_FILE, JSON.stringify({ ...keys, subject }, null, 2), 'utf8');
  } catch {
    // Ignore read-only filesystem errors in serverless environments
  }
  webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
  g.__cipherVapid = { ...keys, subject, keyPairMismatch: false, envSig };
  return g.__cipherVapid;
}

export function getVapidStatus() {
  const envPub = cleanVapidKey(process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY);
  const envPriv = cleanVapidKey(process.env.VAPID_PRIVATE_KEY);
  const keys = getVapidKeys();
  return {
    persistentEnv: Boolean(envPub && envPriv),
    keyPairMismatch: Boolean(keys.keyPairMismatch),
    publicKey: keys.publicKey,
    subject: keys.subject,
  };
}

function shouldSendWebPushForEvent(
  eventType: AppNotification['eventType'],
  notifyPrefs?: Record<string, any> | null
): boolean {
  if (!notifyPrefs) return true;
  if (notifyPrefs.push === false) return false;
  switch (eventType) {
    case 'TRADE_OPEN':
      return notifyPrefs.onOpen !== false;
    case 'TRADE_CLOSE':
    case 'TP_HIT':
    case 'SL_HIT':
      return notifyPrefs.onClose !== false;
    case 'LIQ_WARNING':
    case 'LIQUIDATED':
    case 'EMERGENCY_STOP':
      return notifyPrefs.onRisk !== false;
    case 'ENGINE_ERROR':
      return notifyPrefs.onError !== false;
    default:
      return true;
  }
}

export async function emitAlert(params: {
  userId: string;
  eventType: AppNotification['eventType'];
  severity: AppNotification['severity'];
  symbol?: string | null;
  title: string;
  body: string;
  meta?: Record<string, any>;
  sendPush?: boolean;
  forcePush?: boolean;
}) {
  const userId = String(params.userId || '').trim();
  if (!userId) {
    throw new Error('INVALID_USER_ID');
  }
  const notification: AppNotification = {
    id: `ntf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    userId,
    eventType: params.eventType,
    severity: params.severity,
    symbol: params.symbol ?? null,
    title: params.title,
    body: params.body,
    isRead: false,
    meta: params.meta || {},
    createdAt: new Date().toISOString(),
  };

  await repo.addNotification(notification);

  if (params.sendPush !== false) {
    try {
      let allowPush = true;
      if (!params.forcePush && userId !== SYSTEM_WORKER_USER_ID) {
        const settings = await repo.getBotSettings(userId).catch(() => null);
        allowPush = shouldSendWebPushForEvent(params.eventType, settings?.notifyPrefs);
      }

      if (allowPush) {
        const vapid = getVapidKeys();
        if (!vapid.keyPairMismatch) {
          const subs = await repo.getPushSubscriptions(userId);
          if (subs.length > 0) {
            const payload = JSON.stringify({
              id: notification.id,
              title: params.title,
              body: params.body,
              type: params.eventType,
              severity: params.severity,
              symbol: params.symbol,
              tag: `${params.eventType}-${params.symbol || 'sys'}-${notification.id}`,
              url: '/',
              ts: Date.now(),
            });

            await Promise.allSettled(
              subs.map(async (sub) => {
                try {
                  await webpush.sendNotification(
                    {
                      endpoint: sub.endpoint,
                      keys: { p256dh: sub.p256dh, auth: sub.auth },
                    },
                    payload,
                    {
                      TTL: 3600,
                      urgency: 'high',
                    }
                  );
                } catch (err: any) {
                  const code = err?.statusCode;
                  if (isStalePushSubscriptionError(err)) {
                    await repo.removePushSubscription(sub.endpoint).catch(() => undefined);
                  } else {
                    console.warn(
                      `[push] sendNotification failed (${code ?? 'ERR'}):`,
                      err?.body || err?.message || err
                    );
                  }
                }
              })
            );
          }
        }
      }
    } catch (e) {
      console.error('[push] delivery error:', e);
    }
  }

  return notification;
}
