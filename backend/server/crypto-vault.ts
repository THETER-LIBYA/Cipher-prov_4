import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const VAULT_FILE = path.join(process.cwd(), '.data', 'vault.key');

interface KeyRingEntry {
  version: string;
  key: Buffer;
}

let cachedDevVaultKey: Buffer | null = null;

function isBuildPhase(): boolean {
  return (
    process.env.NEXT_PHASE === 'phase-production-build' ||
    process.env.npm_lifecycle_event === 'build'
  );
}

export function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === 'production' && !isBuildPhase();
}

function isPlaceholderSecret(val: string): boolean {
  const lower = val.toLowerCase();
  return (
    !val ||
    val.length < 16 ||
    lower.includes('your_') ||
    lower.includes('changeme') ||
    lower.includes('replace_me') ||
    lower === 'secret'
  );
}

function deriveVaultKey(rawSecret: string, domain = 'cx-vault-v1'): Buffer {
  return crypto.createHash('sha256').update(`${domain}:${rawSecret}`).digest();
}

function getDevFallbackKey(): Buffer {
  if (cachedDevVaultKey) return cachedDevVaultKey;
  const fallbackEnv = (
    process.env.SESSION_SECRET ||
    process.env.CIPHER_SESSION_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    ''
  ).trim();
  if (!isPlaceholderSecret(fallbackEnv)) {
    cachedDevVaultKey = deriveVaultKey(fallbackEnv);
    return cachedDevVaultKey;
  }

  try {
    const dir = path.dirname(VAULT_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(VAULT_FILE)) {
      const hex = fs.readFileSync(VAULT_FILE, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        cachedDevVaultKey = Buffer.from(hex, 'hex');
        return cachedDevVaultKey;
      }
    }
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(VAULT_FILE, generated.toString('hex'), { mode: 0o600 });
    cachedDevVaultKey = generated;
    return cachedDevVaultKey;
  } catch {
    cachedDevVaultKey = crypto.randomBytes(32);
    return cachedDevVaultKey;
  }
}

function getPrimaryKeyEntry(): KeyRingEntry {
  const versionRaw = (process.env.EXCHANGE_SECRETS_KEY_VERSION || '1').trim();
  const version = /^[a-z0-9_-]{1,12}$/i.test(versionRaw) ? versionRaw : '1';
  const envKey = (process.env.EXCHANGE_SECRETS_KEY || '').trim();

  if (!isPlaceholderSecret(envKey)) {
    return { version, key: deriveVaultKey(envKey) };
  }

  if (isProductionRuntime()) {
    throw new Error(
      '[crypto-vault] EXCHANGE_SECRETS_KEY is required in production (minimum 16 characters, non-placeholder).'
    );
  }

  return { version: '1', key: getDevFallbackKey() };
}

function getPreviousKeyEntries(): KeyRingEntry[] {
  const entries: KeyRingEntry[] = [];
  const rawList = [
    process.env.EXCHANGE_SECRETS_PREVIOUS_KEY || '',
    process.env.EXCHANGE_SECRETS_PREVIOUS_KEYS || '',
  ]
    .filter(Boolean)
    .join(',');

  for (const part of rawList.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx > 0 && colonIdx <= 12 && !trimmed.slice(colonIdx + 1).includes(':')) {
      const ver = trimmed.slice(0, colonIdx).replace(/^k/i, '') || '1';
      const sec = trimmed.slice(colonIdx + 1).trim();
      if (!isPlaceholderSecret(sec)) {
        entries.push({ version: ver, key: deriveVaultKey(sec) });
      }
    } else if (!isPlaceholderSecret(trimmed)) {
      entries.push({ version: 'prev', key: deriveVaultKey(trimmed) });
    }
  }

  if (!isProductionRuntime()) {
    try {
      if (fs.existsSync(VAULT_FILE)) {
        const hex = fs.readFileSync(VAULT_FILE, 'utf8').trim();
        if (/^[0-9a-f]{64}$/i.test(hex)) {
          entries.push({ version: 'local-file', key: Buffer.from(hex, 'hex') });
        }
      }
    } catch {
      // ignore
    }
  }
  return entries;
}

export function assertVaultReady(): void {
  if (isBuildPhase()) return;
  getPrimaryKeyEntry();
}

export function resetVaultCacheForTests(): void {
  cachedDevVaultKey = null;
}

export function getActiveKeyVersion(): string {
  return getPrimaryKeyEntry().version;
}

export function encryptSecret(plaintext: string): string {
  const value = String(plaintext || '');
  if (!value) throw new Error('لا يمكن تشفير قيمة فارغة');
  const { version, key } = getPrimaryKeyEntry();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  if (version === '1') {
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
  }
  return `v2:k${version}:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(payload: string): string {
  const parts = String(payload || '').split(':');
  let targetVersion: string | null = null;
  let ivB64 = '';
  let tagB64 = '';
  let encB64 = '';

  if (parts.length === 4 && parts[0] === 'v1') {
    [, ivB64, tagB64, encB64] = parts;
  } else if (parts.length === 5 && parts[0] === 'v2') {
    targetVersion = parts[1].replace(/^k/i, '');
    [, , ivB64, tagB64, encB64] = parts;
  } else {
    throw new Error('صيغة المفتاح المشفر غير صالحة');
  }

  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const encrypted = Buffer.from(encB64, 'base64');
  if (iv.length !== 12 || tag.length !== 16 || encrypted.length === 0) {
    throw new Error('بيانات التشفير تالفة أو غير مكتملة');
  }

  const primary = getPrimaryKeyEntry();
  const previous = getPreviousKeyEntries();
  const candidates = targetVersion
    ? [
        ...(primary.version === targetVersion ? [primary] : []),
        ...previous.filter((e) => e.version === targetVersion),
        ...(primary.version !== targetVersion ? [primary] : []),
        ...previous.filter((e) => e.version !== targetVersion),
      ]
    : [primary, ...previous];

  for (const cand of candidates) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', cand.key, iv);
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
      return decrypted.toString('utf8');
    } catch {
      // Try next key in ring for rotation compatibility
    }
  }

  throw new Error('تعذر فك تشفير مفتاح المنصة باستخدام مفاتيح الخزنة الحالية أو السابقة');
}

export function needsKeyRotationReencrypt(payload: string): boolean {
  const activeVer = getPrimaryKeyEntry().version;
  const parts = String(payload || '').split(':');
  if (parts.length === 4 && parts[0] === 'v1') {
    return activeVer !== '1';
  }
  if (parts.length === 5 && parts[0] === 'v2') {
    return parts[1].replace(/^k/i, '') !== activeVer;
  }
  return true;
}

export function reEncryptSecret(payload: string): string {
  const plain = decryptSecret(payload);
  return encryptSecret(plain);
}

export function maskApiKey(rawKey: string): string {
  const clean = String(rawKey || '').trim();
  if (!clean) return '****';
  if (clean.length <= 6) return `****${clean.slice(-2)}`;
  if (clean.length <= 10) return `${clean.slice(0, 2)}****${clean.slice(-3)}`;
  return `${clean.slice(0, 4)}****${clean.slice(-4)}`;
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateActivationCode(prefix = 'CXP'): string {
  const randomChars = (len: number) => {
    const bytes = crypto.randomBytes(len);
    let out = '';
    for (let i = 0; i < len; i++) {
      out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
    return out;
  };
  const cleanPrefix = prefix.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 6) || 'CXP';
  return `${cleanPrefix}-${randomChars(4)}-${randomChars(4)}-${randomChars(4)}`;
}

export function normalizeActivationCode(rawCode: string): string {
  return String(rawCode || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

function getActivationPepperKey(): Buffer {
  const envKey = (
    process.env.EXCHANGE_SECRETS_KEY ||
    process.env.SESSION_SECRET ||
    process.env.CIPHER_SESSION_SECRET ||
    ''
  ).trim();
  if (!isPlaceholderSecret(envKey)) {
    return deriveVaultKey(envKey, 'cx-activation-v1');
  }
  if (isProductionRuntime()) {
    throw new Error('[crypto-vault] EXCHANGE_SECRETS_KEY or SESSION_SECRET is required in production.');
  }
  return getDevFallbackKey();
}

export function hashActivationCode(rawCode: string): string {
  const norm = normalizeActivationCode(rawCode);
  const hmacKey = crypto.createHmac('sha256', getActivationPepperKey()).update('activation-code-pepper-v1').digest();
  return crypto.createHmac('sha256', hmacKey).update(norm).digest('hex');
}

export function codeDisplayPrefix(rawCode: string): string {
  const norm = normalizeActivationCode(rawCode);
  const segments = norm.split('-');
  if (segments.length >= 2) {
    return `${segments[0]}-${segments[1]}-****`;
  }
  return `${norm.slice(0, 6)}****`;
}

export function hashPasscodeScrypt(passcode: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(passcode, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPasscodeScrypt(passcode: string, stored: string): boolean {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const [, salt, hexHash] = parts;
    const derived = crypto.scryptSync(passcode, salt, 64);
    const expected = Buffer.from(hexHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function timingSafeSha256Compare(input: string, expectedSecret: string): boolean {
  const a = crypto.createHash('sha256').update(String(input || '')).digest();
  const b = crypto.createHash('sha256').update(String(expectedSecret || '')).digest();
  return crypto.timingSafeEqual(a, b);
}
