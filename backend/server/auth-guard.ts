import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { createClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import {
  hashPasscodeScrypt,
  timingSafeSha256Compare,
  verifyPasscodeScrypt,
} from './crypto-vault';
import { platformRepo } from './platform-repo';

const SESSION_COOKIE_NAME = 'cx_session';
const ADMIN_COOKIE_NAME = 'cx_admin';
const DATA_DIR = path.join(process.env.VERCEL === '1' ? '/tmp/.cipher-data' : process.cwd(), '.data');
const SECRET_FILE = path.join(DATA_DIR, 'session.key');
const ADMIN_CRED_FILE = path.join(DATA_DIR, 'admin-cred.json');
const ADMIN_BOOTSTRAP_FILE = path.join(DATA_DIR, 'admin-bootstrap.token');
const REVOKED_TOKENS_FILE = path.join(DATA_DIR, 'revoked-tokens.json');
const ADMIN_RL_FILE = path.join(DATA_DIR, 'admin-rl.json');

let cachedSecret: string | null = null;
let sessionSecretWarned = false;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function writeFileAtomic(filePath: string, content: string, mode = 0o600) {
  ensureDataDir();
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, filePath);
}

function getSessionSecret(): string {
  if (cachedSecret) return cachedSecret;
  const envSecret = (
    process.env.SESSION_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    ''
  ).trim();
  if (envSecret && envSecret.length >= 16) {
    if (
      !process.env.SESSION_SECRET &&
      process.env.NODE_ENV === 'production' &&
      process.env.NEXT_PHASE !== 'phase-production-build' &&
      !sessionSecretWarned
    ) {
      sessionSecretWarned = true;
      console.warn('[auth-guard] SESSION_SECRET is unset in production; deriving signing key from SUPABASE_SERVICE_ROLE_KEY.');
    }
    cachedSecret = crypto.createHash('sha256').update(envSecret).digest('hex');
    return cachedSecret;
  }
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.NEXT_PHASE !== 'phase-production-build' &&
    !sessionSecretWarned
  ) {
    sessionSecretWarned = true;
    console.warn('[auth-guard] WARNING: SESSION_SECRET is missing in production; sessions will not survive container restarts.');
  }
  try {
    ensureDataDir();
    if (fs.existsSync(SECRET_FILE)) {
      const s = fs.readFileSync(SECRET_FILE, 'utf8').trim();
      if (s.length >= 32) {
        cachedSecret = s;
        return cachedSecret;
      }
    }
    const generated = crypto.randomBytes(32).toString('hex');
    writeFileAtomic(SECRET_FILE, generated, 0o600);
    cachedSecret = generated;
    return cachedSecret;
  } catch {
    cachedSecret = crypto.randomBytes(32).toString('hex');
    return cachedSecret;
  }
}

// ---------------- Revocation Store (JTIs & Per-User Session Versions) ----------------

interface RevocationState {
  revokedJtis: Record<string, number>; // jti -> exp (epoch seconds)
  userMinVersions: Record<string, number>; // uid -> minimum valid ver
  adminEnvSessionVersion: number;
}

function readRevocationState(): RevocationState {
  try {
    if (fs.existsSync(REVOKED_TOKENS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(REVOKED_TOKENS_FILE, 'utf8'));
      return {
        revokedJtis: raw?.revokedJtis && typeof raw.revokedJtis === 'object' ? raw.revokedJtis : {},
        userMinVersions: raw?.userMinVersions && typeof raw.userMinVersions === 'object' ? raw.userMinVersions : {},
        adminEnvSessionVersion: typeof raw?.adminEnvSessionVersion === 'number' ? raw.adminEnvSessionVersion : 1,
      };
    }
  } catch {
    // ignore corrupt revocation store and reset safely
  }
  return { revokedJtis: {}, userMinVersions: {}, adminEnvSessionVersion: 1 };
}

function saveRevocationState(state: RevocationState) {
  const nowSec = Math.floor(Date.now() / 1000);
  const prunedJtis: Record<string, number> = {};
  for (const [k, exp] of Object.entries(state.revokedJtis)) {
    if (typeof exp === 'number' && exp > nowSec - 60) {
      prunedJtis[k] = exp;
    }
  }
  const clean: RevocationState = {
    revokedJtis: prunedJtis,
    userMinVersions: state.userMinVersions,
    adminEnvSessionVersion: state.adminEnvSessionVersion || 1,
  };
  try {
    writeFileAtomic(REVOKED_TOKENS_FILE, JSON.stringify(clean, null, 2), 0o600);
  } catch {
    // ignore disk errors
  }
}

function isJtiRevoked(jti?: string): boolean {
  if (!jti) return false;
  const st = readRevocationState();
  return Boolean(st.revokedJtis[jti]);
}

function getUserSessionVersion(userId: string): number {
  const st = readRevocationState();
  return st.userMinVersions[userId] || 1;
}

export function revokeUserSessions(userId: string): number {
  const st = readRevocationState();
  const nextVer = (st.userMinVersions[userId] || 1) + 1;
  st.userMinVersions[userId] = nextVer;
  saveRevocationState(st);
  return nextVer;
}

export function revokeSessionToken(token: string): boolean {
  if (!token) return false;
  const details = verifySessionDetailsRaw(token);
  if (!details?.jti) return false;
  const st = readRevocationState();
  st.revokedJtis[details.jti] = details.exp;
  saveRevocationState(st);
  return true;
}

export interface SessionPayload {
  uid: string;
  role?: 'user' | 'admin';
  adminSession?: boolean;
  jti?: string;
  ver?: number;
  exp: number;
}

export function signSessionToken(
  userId: string,
  ttlSec = 60 * 60 * 24 * 30,
  extra?: { role?: 'user' | 'admin'; adminSession?: boolean; ver?: number }
): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const jti = crypto.randomBytes(12).toString('hex');
  const ver =
    extra?.ver ??
    (extra?.adminSession ? getCurrentAdminSessionVersion() : getUserSessionVersion(userId));
  const payload = Buffer.from(
    JSON.stringify({
      uid: userId,
      role: extra?.role,
      adminSession: extra?.adminSession,
      jti,
      ver,
      exp,
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionDetailsRaw(token: string): SessionPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    const expected = crypto
      .createHmac('sha256', getSessionSecret())
      .update(payload)
      .digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!decoded?.uid || typeof decoded.exp !== 'number') return null;
    if (decoded.exp < Math.floor(Date.now() / 1000)) return null;
    return {
      uid: String(decoded.uid),
      role: decoded.role === 'admin' ? 'admin' : 'user',
      adminSession: Boolean(decoded.adminSession),
      jti: typeof decoded.jti === 'string' ? decoded.jti : undefined,
      ver: typeof decoded.ver === 'number' ? decoded.ver : 1,
      exp: decoded.exp,
    };
  } catch {
    return null;
  }
}

export function verifySessionDetails(token: string): SessionPayload | null {
  const decoded = verifySessionDetailsRaw(token);
  if (!decoded) return null;
  if (isJtiRevoked(decoded.jti)) return null;
  if (decoded.adminSession) {
    const currentAdminVer = getCurrentAdminSessionVersion();
    if ((decoded.ver ?? 1) < currentAdminVer) return null;
  } else {
    const minUserVer = getUserSessionVersion(decoded.uid);
    if ((decoded.ver ?? 1) < minUserVer) return null;
  }
  return decoded;
}

export function verifySessionToken(token: string): string | null {
  return verifySessionDetails(token)?.uid || null;
}

async function verifySupabaseJwt(jwt: string): Promise<string | null> {
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
  if (!url || !key || url.includes('YOUR_PROJECT_ID')) return null;
  try {
    const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await sb.auth.getUser(jwt);
    if (error || !data?.user?.id) return null;
    return data.user.id;
  } catch {
    return null;
  }
}

export function isSameOriginRequest(req: NextRequest): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
  if (!host) return true;
  try {
    const originHost = new URL(origin).host;
    return originHost === host;
  } catch {
    return false;
  }
}

export function getRequestSourceHint(req: NextRequest): string {
  const fwd = req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || '';
  const ua = req.headers.get('user-agent') || '';
  return `${fwd.split(',')[0]?.trim() || 'local'}|${ua.slice(0, 60)}`;
}

function getRateLimitClientKey(req: NextRequest): string {
  const fwd = req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || '';
  const ip = fwd.split(',')[0]?.trim() || 'local';
  return crypto.createHash('sha256').update(ip).digest('hex').slice(0, 16);
}

export function isHttpsRequest(req: NextRequest): boolean {
  const fwdProto = (req.headers.get('x-forwarded-proto') || '').split(',')[0]?.trim().toLowerCase();
  if (fwdProto === 'https') return true;
  if (fwdProto === 'http') return false;
  if (req.nextUrl?.protocol === 'https:') return true;
  if (req.nextUrl?.protocol === 'http:') return false;
  return (process.env.APP_URL || '').trim().toLowerCase().startsWith('https://');
}

export function buildSessionCookieOptions(req: NextRequest, maxAge: number) {
  const https = isHttpsRequest(req);
  return {
    httpOnly: true,
    secure: https,
    sameSite: (https ? 'none' : 'lax') as 'none' | 'lax',
    path: '/',
    maxAge,
  };
}

const SESSION_ISSUE_WINDOW_MS = 5 * 60_000;
const SESSION_ISSUE_MAX_PER_IP = 30;
const sessionIssueBuckets = new Map<string, number[]>();

export function checkSessionIssueRateLimit(req: NextRequest): { allowed: boolean; retryAfterSec?: number } {
  const key = getRateLimitClientKey(req);
  const now = Date.now();
  const prev = (sessionIssueBuckets.get(key) || []).filter((ts) => now - ts < SESSION_ISSUE_WINDOW_MS);
  if (prev.length >= SESSION_ISSUE_MAX_PER_IP) {
    sessionIssueBuckets.set(key, prev);
    const oldest = prev[0] || now;
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((oldest + SESSION_ISSUE_WINDOW_MS - now) / 1000)) };
  }
  prev.push(now);
  sessionIssueBuckets.set(key, prev);
  if (sessionIssueBuckets.size > 2000) {
    for (const [k, list] of sessionIssueBuckets.entries()) {
      if (!list.some((ts) => now - ts < SESSION_ISSUE_WINDOW_MS)) sessionIssueBuckets.delete(k);
    }
  }
  return { allowed: true };
}

export function generateNewUserId(): string {
  return `usr-${crypto.randomBytes(8).toString('hex')}`;
}

export interface AuthResolveResult {
  ok: boolean;
  userId: string;
  authenticatedVia: 'supabase-jwt' | 'signed-session';
  status?: number;
  error?: string;
}

export async function resolveAuthenticatedUser(
  req: NextRequest,
  requestedUserId?: string | null
): Promise<AuthResolveResult> {
  const method = req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && !isSameOriginRequest(req)) {
    return {
      ok: false,
      userId: '',
      authenticatedVia: 'signed-session',
      status: 403,
      error: 'طلب مرفوض: مصدر الطلب (Origin) لا يطابق مضيف الخادم',
    };
  }

  let resolvedUserId: string | null = null;
  let via: AuthResolveResult['authenticatedVia'] = 'signed-session';

  const authHeader = req.headers.get('authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (!token) {
      return {
        ok: false,
        userId: '',
        authenticatedVia: 'signed-session',
        status: 401,
        error: 'رمز المصادقة فارغ',
      };
    }
    const signedUid = verifySessionToken(token);
    if (signedUid) {
      resolvedUserId = signedUid;
      via = 'signed-session';
    } else {
      const sbUid = await verifySupabaseJwt(token);
      if (sbUid) {
        resolvedUserId = sbUid;
        via = 'supabase-jwt';
      } else {
        return {
          ok: false,
          userId: '',
          authenticatedVia: 'signed-session',
          status: 401,
          error: 'رمز المصادقة غير صالح أو منتهي الصلاحية أو ملغى',
        };
      }
    }
  }

  if (!resolvedUserId) {
    const cookieToken = req.cookies.get(SESSION_COOKIE_NAME)?.value;
    if (cookieToken) {
      const cookieUid = verifySessionToken(cookieToken);
      if (cookieUid) {
        resolvedUserId = cookieUid;
        via = 'signed-session';
      } else {
        return {
          ok: false,
          userId: '',
          authenticatedVia: 'signed-session',
          status: 401,
          error: 'جلسة المستخدم منتهية أو ملغاة — يرجى تجديد الجلسة',
        };
      }
    }
  }

  if (!resolvedUserId) {
    return {
      ok: false,
      userId: '',
      authenticatedVia: 'signed-session',
      status: 401,
      error: 'يتطلب تسجيل الدخول أولاً',
    };
  }

  const effectiveOwner = resolvedUserId;

  if (
    requestedUserId &&
    typeof requestedUserId === 'string' &&
    requestedUserId.trim() !== '' &&
    requestedUserId.trim() !== effectiveOwner
  ) {
    return {
      ok: false,
      userId: '',
      authenticatedVia: via,
      status: 403,
      error: 'غير مصرح: لا يمكن الوصول أو تعديل بيانات مستخدم آخر',
    };
  }

  return {
    ok: true,
    userId: effectiveOwner,
    authenticatedVia: via,
  };
}

// ---------------- Admin Auth, Bootstrap Secret, Rate Limiting & Revocation ----------------

export const ADMIN_OWNER_USER_ID = 'admin-owner';

interface StoredAdminCred {
  ownerUserId: string;
  passcodeHash: string;
  sessionVersion: number;
  claimedAt: string;
  updatedAt?: string;
}

function readStoredAdminCred(): StoredAdminCred | null {
  try {
    if (!fs.existsSync(ADMIN_CRED_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(ADMIN_CRED_FILE, 'utf8'));
    if (raw?.passcodeHash && raw?.ownerUserId) {
      return {
        ownerUserId: String(raw.ownerUserId),
        passcodeHash: String(raw.passcodeHash),
        sessionVersion: typeof raw.sessionVersion === 'number' && raw.sessionVersion >= 1 ? raw.sessionVersion : 1,
        claimedAt: String(raw.claimedAt || new Date().toISOString()),
        updatedAt: raw.updatedAt ? String(raw.updatedAt) : undefined,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function getCurrentAdminSessionVersion(): number {
  if (isEnvAdminPasscodeActive()) {
    return readRevocationState().adminEnvSessionVersion || 1;
  }
  return readStoredAdminCred()?.sessionVersion || 1;
}

export function bumpAllAdminSessionVersions(): number {
  if (isEnvAdminPasscodeActive()) {
    const st = readRevocationState();
    st.adminEnvSessionVersion = (st.adminEnvSessionVersion || 1) + 1;
    saveRevocationState(st);
    return st.adminEnvSessionVersion;
  }
  const cred = readStoredAdminCred();
  if (!cred) return 1;
  const nextVer = (cred.sessionVersion || 1) + 1;
  const updated: StoredAdminCred = {
    ...cred,
    sessionVersion: nextVer,
    updatedAt: new Date().toISOString(),
  };
  writeFileAtomic(ADMIN_CRED_FILE, JSON.stringify(updated, null, 2), 0o600);
  return nextVer;
}

export function isEnvAdminPasscodeActive(): boolean {
  return (process.env.ADMIN_PASSCODE || '').trim().length >= 8;
}

export function getAdminActorUserId(): string {
  return readStoredAdminCred()?.ownerUserId || ADMIN_OWNER_USER_ID;
}

export function isAdminSetupRequired(): boolean {
  if (isEnvAdminPasscodeActive()) return false;
  return readStoredAdminCred() === null;
}

let bootstrapWarningLogged = false;

/**
 * Resolves or generates the server-side one-time Admin Bootstrap Token.
 * NEVER exposed via HTTP GET endpoints.
 */
export function ensureAdminBootstrapToken(): string | null {
  if (!isAdminSetupRequired()) return null;
  const envBoot = (process.env.ADMIN_BOOTSTRAP_TOKEN || '').trim();
  if (envBoot.length >= 12) {
    return envBoot;
  }
  try {
    ensureDataDir();
    if (fs.existsSync(ADMIN_BOOTSTRAP_FILE)) {
      const existing = fs.readFileSync(ADMIN_BOOTSTRAP_FILE, 'utf8').trim();
      if (existing.length >= 16) return existing;
    }
    const generated = crypto.randomBytes(24).toString('hex');
    writeFileAtomic(ADMIN_BOOTSTRAP_FILE, generated, 0o600);
    if (!bootstrapWarningLogged) {
      bootstrapWarningLogged = true;
      console.warn('[CIPHER-ADMIN] First-time setup bootstrap token created at .data/admin-bootstrap.token');
    }
    return generated;
  } catch {
    return null;
  }
}

// ---------------- Rate Limiter for Admin Auth ----------------

interface RateLimitBucket {
  failures: number[];
  lockedUntilMs: number;
}

const ADMIN_RL_WINDOW_MS = 5 * 60_000;
const ADMIN_RL_MAX_FAILURES = 5;
const ADMIN_RL_LOCK_MS = 5 * 60_000;

function readRateLimitStore(): Record<string, RateLimitBucket> {
  try {
    if (fs.existsSync(ADMIN_RL_FILE)) {
      const raw = JSON.parse(fs.readFileSync(ADMIN_RL_FILE, 'utf8'));
      if (raw && typeof raw === 'object') return raw;
    }
  } catch {
    // ignore
  }
  return {};
}

function saveRateLimitStore(store: Record<string, RateLimitBucket>) {
  const now = Date.now();
  const pruned: Record<string, RateLimitBucket> = {};
  for (const [k, b] of Object.entries(store)) {
    const recent = (b.failures || []).filter((ts) => now - ts < ADMIN_RL_WINDOW_MS);
    if (recent.length > 0 || (b.lockedUntilMs && b.lockedUntilMs > now)) {
      pruned[k] = { failures: recent, lockedUntilMs: b.lockedUntilMs || 0 };
    }
  }
  try {
    writeFileAtomic(ADMIN_RL_FILE, JSON.stringify(pruned), 0o600);
  } catch {
    // ignore
  }
}

export function checkAdminAuthRateLimit(req: NextRequest): { allowed: boolean; retryAfterSec?: number } {
  const key = getRateLimitClientKey(req);
  const store = readRateLimitStore();
  const bucket = store[key];
  const now = Date.now();
  if (bucket?.lockedUntilMs && bucket.lockedUntilMs > now) {
    return { allowed: false, retryAfterSec: Math.ceil((bucket.lockedUntilMs - now) / 1000) };
  }
  return { allowed: true };
}

export function recordAdminAuthFailure(req: NextRequest): { locked: boolean; retryAfterSec?: number } {
  const key = getRateLimitClientKey(req);
  const store = readRateLimitStore();
  const now = Date.now();
  const cur = store[key] || { failures: [], lockedUntilMs: 0 };
  const recent = (cur.failures || []).filter((ts) => now - ts < ADMIN_RL_WINDOW_MS);
  recent.push(now);
  let lockedUntilMs = cur.lockedUntilMs || 0;
  if (recent.length >= ADMIN_RL_MAX_FAILURES) {
    lockedUntilMs = now + ADMIN_RL_LOCK_MS;
  }
  store[key] = { failures: recent, lockedUntilMs };
  saveRateLimitStore(store);
  if (lockedUntilMs > now) {
    return { locked: true, retryAfterSec: Math.ceil((lockedUntilMs - now) / 1000) };
  }
  return { locked: false };
}

export function clearAdminAuthFailures(req: NextRequest): void {
  const key = getRateLimitClientKey(req);
  const store = readRateLimitStore();
  if (store[key]) {
    delete store[key];
    saveRateLimitStore(store);
  }
}

export async function claimFirstAdminPasscode(
  userId: string,
  passcode: string,
  bootstrapToken?: string | null
): Promise<{ ok: boolean; error?: string; status?: number }> {
  if (!isAdminSetupRequired()) {
    return { ok: false, status: 400, error: 'تم إعداد رمز الإدارة مسبقاً — استخدم تسجيل الدخول' };
  }
  const expectedBoot = ensureAdminBootstrapToken();
  const providedBoot = String(bootstrapToken || '').trim();
  if (!expectedBoot || !providedBoot || !timingSafeSha256Compare(providedBoot, expectedBoot)) {
    await platformRepo.appendAuditLog({
      actorUserId: userId || ADMIN_OWNER_USER_ID,
      actorRole: 'anonymous',
      action: 'ADMIN_CLAIM_DENIED',
      targetType: 'admin_auth',
      targetId: ADMIN_OWNER_USER_ID,
      outcome: 'DENIED',
      reason: 'محاولة تهيئة أولية برمز Bootstrap غير صحيح أو مفقود',
    });
    return {
      ok: false,
      status: 403,
      error: 'رمز التهيئة الأولي (Bootstrap Token) غير صحيح أو مفقود — يقرأ من ADMIN_BOOTSTRAP_TOKEN أو .data/admin-bootstrap.token على الخادم',
    };
  }

  const clean = String(passcode || '').trim();
  if (clean.length < 8) {
    return { ok: false, status: 400, error: 'كلمة مرور الإدارة يجب أن تكون 8 أحرف على الأقل' };
  }
  const ownerId = userId || ADMIN_OWNER_USER_ID;
  const cred: StoredAdminCred = {
    ownerUserId: ownerId,
    passcodeHash: hashPasscodeScrypt(clean),
    sessionVersion: 1,
    claimedAt: new Date().toISOString(),
  };
  writeFileAtomic(ADMIN_CRED_FILE, JSON.stringify(cred, null, 2), 0o600);

  // Consume one-time bootstrap token file immediately
  try {
    if (fs.existsSync(ADMIN_BOOTSTRAP_FILE)) fs.unlinkSync(ADMIN_BOOTSTRAP_FILE);
  } catch {
    // ignore
  }

  const prof = await platformRepo.getOrCreateProfile(ownerId);
  prof.role = 'admin';
  prof.displayName = prof.displayName || 'Platform Admin';
  await platformRepo.saveProfile(prof);
  await platformRepo.appendAuditLog({
    actorUserId: ownerId,
    actorRole: 'admin',
    action: 'ADMIN_INITIAL_CLAIM',
    targetType: 'system',
    targetId: ownerId,
    outcome: 'SUCCESS',
    reason: 'تم تعيين المشرف الأول للنظام بنجاح بعد التحقق من رمز التهيئة',
  });
  return { ok: true };
}

export async function verifyAdminPasscode(
  userId: string,
  passcode: string
): Promise<{ ok: boolean; error?: string }> {
  const clean = String(passcode || '').trim();
  if (!clean) return { ok: false, error: 'يرجى إدخال رمز الإدارة' };

  const ownerId = userId || getAdminActorUserId();
  const envPass = (process.env.ADMIN_PASSCODE || '').trim();
  if (envPass.length >= 8) {
    const matched = timingSafeSha256Compare(clean, envPass);
    if (!matched) {
      return { ok: false, error: 'رمز الإدارة غير صحيح' };
    }
    const prof = await platformRepo.getOrCreateProfile(ownerId);
    if (prof.role !== 'admin') {
      prof.role = 'admin';
      await platformRepo.saveProfile(prof);
    }
    return { ok: true };
  }

  const cred = readStoredAdminCred();
  if (!cred) {
    return { ok: false, error: 'لم يتم تعيين رمز الإدارة بعد — يرجى إتمام الإعداد الأولي' };
  }
  if (!verifyPasscodeScrypt(clean, cred.passcodeHash)) {
    return { ok: false, error: 'رمز الإدارة غير صحيح' };
  }
  const prof = await platformRepo.getOrCreateProfile(ownerId);
  if (prof.role !== 'admin') {
    prof.role = 'admin';
    await platformRepo.saveProfile(prof);
  }
  return { ok: true };
}

export async function changeAdminPasscode(
  actorUserId: string,
  currentPasscode: string,
  newPasscode: string
): Promise<{ ok: boolean; error?: string }> {
  if (isEnvAdminPasscodeActive()) {
    return {
      ok: false,
      error: 'يتم التحكم بكلمة مرور الإدارة عبر متغير البيئة ADMIN_PASSCODE؛ عدّل المتغير في إعدادات الخادم.',
    };
  }
  const cred = readStoredAdminCred();
  if (!cred) {
    return { ok: false, error: 'لم يتم إعداد كلمة مرور محلية بعد' };
  }
  const curClean = String(currentPasscode || '').trim();
  const nextClean = String(newPasscode || '').trim();
  if (!verifyPasscodeScrypt(curClean, cred.passcodeHash)) {
    return { ok: false, error: 'كلمة المرور الحالية غير صحيحة' };
  }
  if (nextClean.length < 8) {
    return { ok: false, error: 'كلمة المرور الجديدة يجب أن تكون 8 أحرف على الأقل' };
  }
  const nextVersion = (cred.sessionVersion || 1) + 1;
  const updated: StoredAdminCred = {
    ...cred,
    passcodeHash: hashPasscodeScrypt(nextClean),
    sessionVersion: nextVersion,
    updatedAt: new Date().toISOString(),
  };
  writeFileAtomic(ADMIN_CRED_FILE, JSON.stringify(updated, null, 2), 0o600);

  await platformRepo.appendAuditLog({
    actorUserId,
    actorRole: 'admin',
    action: 'ADMIN_PASSCODE_CHANGED',
    targetType: 'admin_auth',
    targetId: actorUserId,
    outcome: 'SUCCESS',
    reason: 'تم تحديث كلمة مرور لوحة الإدارة وتجديد إصدار الجلسات',
  });
  return { ok: true };
}

export function signAdminToken(userId: string): string {
  return signSessionToken(userId, 60 * 60 * 12, {
    role: 'admin',
    adminSession: true,
    ver: getCurrentAdminSessionVersion(),
  });
}

export async function resolveAdminAccess(req: NextRequest): Promise<{
  ok: boolean;
  userId: string;
  status: number;
  error?: string;
}> {
  const method = req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && !isSameOriginRequest(req)) {
    return { ok: false, userId: '', status: 403, error: 'طلب مرفوض (Origin mismatch)' };
  }

  const adminHeader = req.headers.get('x-admin-token') || '';
  const authHeader = req.headers.get('authorization') || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const cookieAdmin = req.cookies.get(ADMIN_COOKIE_NAME)?.value || '';
  const candidateToken = adminHeader || bearerToken || cookieAdmin;

  const details = candidateToken ? verifySessionDetails(candidateToken) : null;
  if (!details || !details.adminSession || details.role !== 'admin') {
    await platformRepo.appendAuditLog({
      actorUserId: details?.uid || 'anonymous',
      actorRole: details?.role || 'user',
      action: 'ADMIN_ACCESS_CHECK',
      targetType: 'admin_api',
      targetId: req.nextUrl.pathname,
      outcome: 'DENIED',
      reason: 'محاولة وصول غير مصرح بها للوحة الإدارة',
      sourceHint: getRequestSourceHint(req),
    });
    return {
      ok: false,
      userId: details?.uid || '',
      status: details ? 403 : 401,
      error: details ? 'غير مصرح: يتطلب صلاحية Admin فعالة' : 'يتطلب مصادقة لوحة الإدارة',
    };
  }

  const prof = await platformRepo.getOrCreateProfile(details.uid);
  if (prof.role !== 'admin' || prof.status !== 'active') {
    await platformRepo.appendAuditLog({
      actorUserId: details.uid,
      actorRole: prof.role,
      action: 'ADMIN_ACCESS_CHECK',
      targetType: 'admin_api',
      targetId: req.nextUrl.pathname,
      outcome: 'DENIED',
      reason: prof.status !== 'active' ? 'حساب المشرف معلق' : 'الدور ليس admin في الخادم',
      sourceHint: getRequestSourceHint(req),
    });
    return {
      ok: false,
      userId: details.uid,
      status: 403,
      error: 'غير مصرح: صلاحية المشرف غير مفعلة لهذا الحساب',
    };
  }

  return { ok: true, userId: details.uid, status: 200 };
}

export { ADMIN_BOOTSTRAP_FILE, ADMIN_COOKIE_NAME, SESSION_COOKIE_NAME };
