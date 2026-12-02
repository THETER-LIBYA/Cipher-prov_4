import { createClient, SupabaseClient } from '@supabase/supabase-js';
import fs from 'fs';
import path from 'path';
import {
  isLivePositionActive,
  LIVE_ACTIVE_STATUSES,
  type ActivationCodeRecord,
  type ActivationEvent,
  type AuditLogEntry,
  type ExchangeConnectionPublic,
  type ExchangeId,
  type ExchangeMarketType,
  type LiveAccountSnapshot,
  type LiveOrderRecord,
  type LivePositionRecord,
  type LivePositionStatus,
  type LiveTradingSettings,
  type PaymentRecord,
  type PublicTelegramActivationConfig,
  type SubscriptionPlan,
  type SubscriptionRecord,
  type TelegramActivationConfig,
  type UserProfile,
} from '../../shared/cx-engine/types';
import { decryptSecret, encryptSecret, maskApiKey, needsKeyRotationReencrypt } from './crypto-vault';
import { isDistributedLockRequired } from './repository';

export interface ExchangeConnectionStored extends ExchangeConnectionPublic {
  apiKeyEnc: string;
  apiSecretEnc: string;
}

interface PlatformLocalStore {
  profiles: Record<string, UserProfile>;
  plans: SubscriptionPlan[];
  codes: ActivationCodeRecord[];
  subscriptions: SubscriptionRecord[];
  activationEvents: ActivationEvent[];
  connections: ExchangeConnectionStored[];
  liveSettings: Record<string, LiveTradingSettings>;
  liveSnapshots: Record<string, LiveAccountSnapshot>;
  livePositions: LivePositionRecord[];
  liveOrders: LiveOrderRecord[];
  payments: PaymentRecord[];
  auditLogs: AuditLogEntry[];
  telegramActivation?: TelegramActivationConfig;
}

const DATA_DIR =
  process.env.VERCEL === '1'
    ? path.join('/tmp', '.cipher-data')
    : path.join(process.cwd(), '.data');
const PLATFORM_FILE = path.join(DATA_DIR, 'cipher-platform.json');

function assertPlatformDbOk(
  op: string,
  error: { code?: string; message?: string } | null | undefined
): boolean {
  if (!error) return true;
  if (String(error.message || '') === 'non_lock_table_stub') return false;
  throw new Error(`[platform-db:${op}] ${error.message || error.code || 'WRITE_FAILED'}`);
}

export function defaultLiveSettings(userId: string): LiveTradingSettings {
  return {
    userId,
    tradingMode: 'PAPER',
    activeConnectionId: null,
    liveConfirmedAt: null,
    liveEmergencyStopped: false,
    liveEmergencyReason: null,
    liveEmergencyAt: null,
    liveEmergencyCloseOnStop: false,
    manageOpenOnLiveOff: true,
    autoTradeEnabled: false,
    riskPct: 0.5,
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
    allowedSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
    updatedAt: new Date().toISOString(),
  };
}

export function createDefaultSeedPlans(): SubscriptionPlan[] {
  const now = new Date().toISOString();
  return [
    {
      id: 'plan-trial',
      code: 'TRIAL_7D',
      name: 'Trial Pass',
      nameAr: 'باقة التجربة المجانية',
      priceUsd: 0,
      durationDays: 7,
      maxDevices: 1,
      maxStrategies: 2,
      allowAutoTrade: false,
      allowEarlyEntry: true,
      allowPaper: true,
      allowLive: false,
      allowedExchanges: ['binance'],
      allowAnalytics: true,
      allowNotifications: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'plan-basic',
      code: 'BASIC_30D',
      name: 'Basic Trader',
      nameAr: 'الباقة الأساسية (Paper + Signals)',
      priceUsd: 29,
      durationDays: 30,
      maxDevices: 2,
      maxStrategies: 3,
      allowAutoTrade: true,
      allowEarlyEntry: true,
      allowPaper: true,
      allowLive: false,
      allowedExchanges: ['binance', 'mexc'],
      allowAnalytics: true,
      allowNotifications: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'plan-pro',
      code: 'PRO_30D',
      name: 'Pro Live',
      nameAr: 'الباقة الاحترافية (تداول حقيقي)',
      priceUsd: 79,
      durationDays: 30,
      maxDevices: 3,
      maxStrategies: 4,
      allowAutoTrade: true,
      allowEarlyEntry: true,
      allowPaper: true,
      allowLive: true,
      allowedExchanges: ['binance', 'mexc'],
      allowAnalytics: true,
      allowNotifications: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'plan-elite',
      code: 'ELITE_90D',
      name: 'Elite Institutional',
      nameAr: 'باقة النخبة المؤسسية',
      priceUsd: 199,
      durationDays: 90,
      maxDevices: 5,
      maxStrategies: 4,
      allowAutoTrade: true,
      allowEarlyEntry: true,
      allowPaper: true,
      allowLive: true,
      allowedExchanges: ['binance', 'mexc'],
      allowAnalytics: true,
      allowNotifications: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
  ];
}

let customPlatformSupabaseForTests: SupabaseClient | null | undefined;
export function __setPlatformSupabaseForTests(client: SupabaseClient | null | undefined) {
  customPlatformSupabaseForTests = client;
  v4SchemaCheckCache = null;
}

function getSupabaseAdmin(): SupabaseClient | null {
  if (customPlatformSupabaseForTests !== undefined) return customPlatformSupabaseForTests;
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !key || url.includes('YOUR_PROJECT_ID') || key.includes('YOUR_SUPABASE_SERVICE_ROLE_KEY')) {
    return null;
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

let v4SchemaCheckCache: { url: string; ok: boolean; checkedAt: number } | null = null;
export function __resetPlatformSupabaseCacheForTests() {
  v4SchemaCheckCache = null;
}

async function canUseSupabaseV4(): Promise<SupabaseClient | null> {
  if (customPlatformSupabaseForTests !== undefined) {
    return customPlatformSupabaseForTests;
  }
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const sb = getSupabaseAdmin();
  if (!sb) return null;
  const now = Date.now();
  if (
    v4SchemaCheckCache &&
    v4SchemaCheckCache.url === url &&
    now - v4SchemaCheckCache.checkedAt < 30_000
  ) {
    return v4SchemaCheckCache.ok ? sb : null;
  }
  try {
    const { error, status } = await sb.from('cx_profiles').select('user_id').limit(1);
    const ok = !error && status >= 200 && status < 300;
    v4SchemaCheckCache = { url, ok, checkedAt: now };
    return ok ? sb : null;
  } catch {
    v4SchemaCheckCache = { url, ok: false, checkedAt: now };
    return null;
  }
}

function loadLocalPlatform(): PlatformLocalStore {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(PLATFORM_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(PLATFORM_FILE, 'utf8'));
      const plans = Array.isArray(parsed.plans) && parsed.plans.length > 0 ? parsed.plans : createDefaultSeedPlans();
      return {
        profiles: parsed.profiles || {},
        plans,
        codes: parsed.codes || [],
        subscriptions: parsed.subscriptions || [],
        activationEvents: parsed.activationEvents || [],
        connections: parsed.connections || [],
        liveSettings: parsed.liveSettings || {},
        liveSnapshots: parsed.liveSnapshots || {},
        livePositions: parsed.livePositions || [],
        liveOrders: parsed.liveOrders || [],
        payments: parsed.payments || [],
        auditLogs: parsed.auditLogs || [],
        telegramActivation: parsed.telegramActivation
          ? sanitizeTelegramActivationConfig(parsed.telegramActivation, { strict: false })
          : undefined,
      };
    }
  } catch {
    // fallback empty store
  }
  return {
    profiles: {},
    plans: createDefaultSeedPlans(),
    codes: [],
    subscriptions: [],
    activationEvents: [],
    connections: [],
    liveSettings: {},
    liveSnapshots: {},
    livePositions: [],
    liveOrders: [],
    payments: [],
    auditLogs: [],
  };
}

let writeQueue = Promise.resolve();
function saveLocalPlatform(store: PlatformLocalStore) {
  writeQueue = writeQueue.then(async () => {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = `${PLATFORM_FILE}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
      fs.renameSync(tmp, PLATFORM_FILE);
    } catch (e) {
      console.error('[platform-repo] save error:', e);
    }
  });
}

const g = globalThis as unknown as { __cipherPlatformStore?: PlatformLocalStore };
function getLocal(): PlatformLocalStore {
  if (!g.__cipherPlatformStore) {
    g.__cipherPlatformStore = loadLocalPlatform();
  }
  return g.__cipherPlatformStore;
}

export async function __resetPlatformLocalStoreForTests() {
  await writeQueue.catch(() => undefined);
  g.__cipherPlatformStore = undefined;
  v4SchemaCheckCache = null;
  customPlatformSupabaseForTests = undefined;
}

export function stripConnectionSecrets(c: ExchangeConnectionStored): ExchangeConnectionPublic {
  const { apiKeyEnc: _k, apiSecretEnc: _s, ...pub } = c;
  return pub;
}

const mapProfileRow = (r: any): UserProfile => ({
  userId: r.user_id,
  email: r.email ?? null,
  displayName: r.display_name ?? null,
  role: r.role === 'admin' ? 'admin' : 'user',
  status: r.status || 'active',
  activePlanId: r.active_plan_id ?? null,
  subscriptionStatus: r.subscription_status || 'NONE',
  devices: Array.isArray(r.devices_json) ? r.devices_json : [],
  lastLoginAt: r.last_login_at ?? null,
  createdAt: String(r.created_at),
  updatedAt: String(r.updated_at),
});

const mapPlanRow = (r: any): SubscriptionPlan => ({
  id: r.id,
  code: r.code,
  name: r.name,
  nameAr: r.name_ar,
  priceUsd: Number(r.price_usd || 0),
  durationDays: Number(r.duration_days || 30),
  maxDevices: Number(r.max_devices || 2),
  maxStrategies: Number(r.max_strategies || 4),
  allowAutoTrade: Boolean(r.allow_auto_trade),
  allowEarlyEntry: Boolean(r.allow_early_entry),
  allowPaper: Boolean(r.allow_paper),
  allowLive: Boolean(r.allow_live),
  allowedExchanges: Array.isArray(r.allowed_exchanges_json) ? r.allowed_exchanges_json : ['binance', 'mexc'],
  allowAnalytics: Boolean(r.allow_analytics),
  allowNotifications: Boolean(r.allow_notifications),
  isActive: Boolean(r.is_active),
  createdAt: String(r.created_at),
  updatedAt: String(r.updated_at),
});

const mapCodeRow = (r: any): ActivationCodeRecord => ({
  id: r.id,
  codeHash: r.code_hash,
  codePrefix: r.code_prefix,
  planId: r.plan_id,
  planCode: r.plan_code,
  tierType: r.tier_type,
  durationDays: Number(r.duration_days || 30),
  maxUses: Number(r.max_uses || 1),
  usesCount: Number(r.uses_count || 0),
  maxDevices: Number(r.max_devices || 2),
  allowReactivation: Boolean(r.allow_reactivation),
  boundUserId: r.bound_user_id ?? null,
  status: r.status,
  validFrom: String(r.valid_from),
  expiresAt: r.expires_at ? String(r.expires_at) : null,
  activatedAt: r.activated_at ? String(r.activated_at) : null,
  activatedBy: r.activated_by ?? null,
  notes: r.notes ?? null,
  createdBy: r.created_by || 'admin',
  createdAt: String(r.created_at),
});

const mapSubRow = (r: any): SubscriptionRecord => ({
  id: r.id,
  userId: r.user_id,
  planId: r.plan_id,
  codeId: r.code_id ?? null,
  status: r.status,
  tierType: r.tier_type || 'paid',
  startedAt: String(r.started_at),
  expiresAt: String(r.expires_at),
  autoRenew: Boolean(r.auto_renew),
  devicesUsed: Array.isArray(r.devices_used_json) ? r.devices_used_json : [],
  createdAt: String(r.created_at),
  updatedAt: String(r.updated_at),
});

const mapConnRow = (r: any): ExchangeConnectionStored => ({
  id: r.id,
  userId: r.user_id,
  exchange: r.exchange,
  marketType: r.market_type,
  isTestnet: Boolean(r.is_testnet),
  label: r.label || `${String(r.exchange).toUpperCase()} ${String(r.market_type).toUpperCase()}`,
  apiKeyEnc: r.api_key_enc,
  apiSecretEnc: r.api_secret_enc,
  apiKeyMasked: r.api_key_masked,
  status: r.status,
  permissions: r.permissions_json || { canRead: false, canTrade: false, canWithdraw: false, canFutures: false, canSpot: false },
  lastConnectedAt: r.last_connected_at ? String(r.last_connected_at) : null,
  lastError: r.last_error ?? null,
  accountMeta: r.account_meta_json || {},
  createdAt: String(r.created_at),
  updatedAt: String(r.updated_at),
});

const mapLiveSettingsRow = (r: any): LiveTradingSettings => ({
  userId: r.user_id,
  tradingMode: r.trading_mode === 'LIVE' ? 'LIVE' : 'PAPER',
  activeConnectionId: r.active_connection_id ?? null,
  liveConfirmedAt: r.live_confirmed_at ? String(r.live_confirmed_at) : null,
  liveEmergencyStopped: Boolean(r.live_emergency_stopped),
  liveEmergencyReason: r.live_emergency_reason ?? null,
  liveEmergencyAt: r.live_emergency_at ? String(r.live_emergency_at) : null,
  liveEmergencyCloseOnStop: Boolean(r.live_emergency_close_on_stop),
  manageOpenOnLiveOff: r.manage_open_on_live_off !== false,
  autoTradeEnabled: Boolean(r.auto_trade_enabled),
  riskPct: Number(r.risk_pct ?? 0.5),
  maxLeverage: Number(r.max_leverage ?? 5),
  maxOpenPositions: Number(r.max_open_positions ?? 2),
  maxPortfolioHeatPct: Number(r.max_portfolio_heat_pct ?? 3),
  maxPositionSizeUsdt: Number(r.max_position_size_usdt ?? 500),
  maxAssetExposurePct: Number(r.max_asset_exposure_pct ?? 25),
  maxSameSidePositions: Number(r.max_same_side_positions ?? 2),
  dailyLossLimitUsdt: Number(r.daily_loss_limit_usdt ?? 100),
  maxSpreadBps: Number(r.max_spread_bps ?? 6),
  minVolumeUsdt: Number(r.min_volume_usdt ?? 50_000_000),
  minLiqSafetyPct: Number(r.min_liq_safety_pct ?? 30),
  cooldownSec: Number(r.cooldown_sec ?? 120),
  allowedSymbols: Array.isArray(r.allowed_symbols_json) ? r.allowed_symbols_json : ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
  updatedAt: String(r.updated_at),
});

const mapLiveSnapshotRow = (r: any): LiveAccountSnapshot => ({
  id: r.id,
  userId: r.user_id,
  connectionId: r.connection_id,
  exchange: r.exchange,
  marketType: r.market_type,
  isTestnet: Boolean(r.is_testnet),
  totalBalanceUsdt: Number(r.total_balance_usdt || 0),
  availableBalanceUsdt: Number(r.available_balance_usdt || 0),
  marginUsedUsdt: Number(r.margin_used_usdt || 0),
  unrealizedPnlUsdt: Number(r.unrealized_pnl_usdt || 0),
  realizedPnlUsdt: Number(r.realized_pnl_usdt || 0),
  assets: Array.isArray(r.assets_json) ? r.assets_json : [],
  accountStatus: r.account_status || 'UNKNOWN',
  lastSyncAt: String(r.last_sync_at),
});

const mapLivePositionRow = (r: any): LivePositionRecord => {
  const meta = r.meta_json || {};
  const status = (meta.detailedStatus || r.status || 'OPEN') as LivePositionStatus;
  return {
    id: r.id,
    userId: r.user_id,
    connectionId: r.connection_id,
    exchange: r.exchange,
    marketType: r.market_type,
    isTestnet: Boolean(r.is_testnet),
    symbol: r.symbol,
    side: r.side,
    status,
    qty: Number(r.qty),
    remainingQty: Number(r.remaining_qty),
    entryPrice: Number(r.entry_price),
    markPrice: Number(r.mark_price),
    stopLoss: r.stop_loss != null ? Number(r.stop_loss) : null,
    takeProfit: r.take_profit != null ? Number(r.take_profit) : null,
    liqPrice: r.liq_price != null ? Number(r.liq_price) : null,
    leverage: Number(r.leverage || 1),
    marginUsdt: Number(r.margin_usdt || 0),
    unrealizedPnlUsdt: Number(r.unrealized_pnl_usdt || 0),
    realizedPnlUsdt: Number(r.realized_pnl_usdt || 0),
    feesUsdt: Number(r.fees_usdt || 0),
    feeUnknown: Boolean(r.fee_unknown),
    fundingFeesUsdt:
      r.funding_fees_usdt != null
        ? Number(r.funding_fees_usdt)
        : meta.fundingFeesUsdt != null
          ? Number(meta.fundingFeesUsdt)
          : undefined,
    protectionStatus: r.protection_status || meta.protectionStatus || undefined,
    protectedQty:
      r.protected_qty != null
        ? Number(r.protected_qty)
        : meta.protectedQty != null
          ? Number(meta.protectedQty)
          : undefined,
    slOrderId: r.sl_order_id ?? null,
    tpOrderId: r.tp_order_id ?? null,
    tpOrderIds: Array.isArray(r.tp_order_ids_json)
      ? r.tp_order_ids_json
      : Array.isArray(meta.tpOrderIds)
        ? meta.tpOrderIds
        : undefined,
    reconciliationStatus: r.reconciliation_status || meta.reconciliationStatus || undefined,
    reconciliationNote: r.reconciliation_note ?? meta.reconciliationNote ?? null,
    priceSource: r.price_source ?? null,
    strategyMode: r.strategy_mode ?? null,
    score: Number(r.score || 0),
    managedAfterLiveOff: r.managed_after_live_off !== false,
    openedAt: String(r.opened_at),
    closedAt: r.closed_at ? String(r.closed_at) : null,
    meta,
  };
};

const mapLiveOrderRow = (r: any): LiveOrderRecord => ({
  id: r.id,
  userId: r.user_id,
  connectionId: r.connection_id,
  exchange: r.exchange,
  marketType: r.market_type,
  symbol: r.symbol,
  clientOrderId: r.client_order_id,
  exchangeOrderId: r.exchange_order_id ?? null,
  side: r.side,
  orderType: r.order_type,
  purpose: r.purpose,
  status: r.status,
  price: r.price != null ? Number(r.price) : null,
  stopPrice: r.stop_price != null ? Number(r.stop_price) : null,
  qty: Number(r.qty),
  executedQty: Number(r.executed_qty || 0),
  avgPrice: r.avg_price != null ? Number(r.avg_price) : null,
  filledAvgPrice: r.filled_avg_price != null ? Number(r.filled_avg_price) : null,
  feeUsdt: Number(r.fee_usdt || 0),
  feeUnknown: Boolean(r.fee_unknown),
  expiresAt: r.expires_at ? String(r.expires_at) : null,
  rawStatus: r.raw_status ?? null,
  errorMessage: r.error_message ?? null,
  createdAt: String(r.created_at),
  updatedAt: String(r.updated_at),
});

function initialAdminIds(): Set<string> {
  const raw = (process.env.INITIAL_ADMIN_USER_IDS || '').trim();
  if (!raw) return new Set();
  return new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
}

export const platformRepo = {
  // ---------------- Profiles ----------------
  async getOrCreateProfile(
    userId: string,
    hints?: { email?: string | null; displayName?: string | null; deviceId?: string | null }
  ): Promise<UserProfile> {
    const store = getLocal();
    const sb = await canUseSupabaseV4();
    const now = new Date().toISOString();
    const adminSeed = initialAdminIds();

    if (sb) {
      const { data, error: selErr } = await sb
        .from('cx_profiles')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle();
      assertPlatformDbOk('getOrCreateProfile.select', selErr);
      if (data) {
        const mapped = mapProfileRow(data);
        let dirty = false;
        if (hints?.email && !mapped.email) {
          mapped.email = hints.email;
          dirty = true;
        }
        if (hints?.displayName && !mapped.displayName) {
          mapped.displayName = hints.displayName;
          dirty = true;
        }
        if (hints?.deviceId && !mapped.devices.includes(hints.deviceId)) {
          mapped.devices = [...mapped.devices, hints.deviceId].slice(-10);
          dirty = true;
        }
        if (adminSeed.has(userId) && mapped.role !== 'admin') {
          mapped.role = 'admin';
          dirty = true;
        }
        if (dirty) {
          mapped.updatedAt = now;
          const { error: updErr } = await sb
            .from('cx_profiles')
            .update({
              email: mapped.email,
              display_name: mapped.displayName,
              devices_json: mapped.devices,
              role: mapped.role,
              updated_at: now,
            })
            .eq('user_id', userId);
          assertPlatformDbOk('getOrCreateProfile.update', updErr);
        }
        store.profiles[userId] = mapped;
        saveLocalPlatform(store);
        return mapped;
      }
    }

    const existingLocal = store.profiles[userId];
    let prof: UserProfile;
    let shouldPersistLocal = false;
    if (!existingLocal) {
      prof = {
        userId,
        email: hints?.email ?? null,
        displayName: hints?.displayName ?? null,
        role: adminSeed.has(userId) ? 'admin' : 'user',
        status: 'active',
        activePlanId: null,
        subscriptionStatus: 'NONE',
        devices: hints?.deviceId ? [hints.deviceId] : [],
        lastLoginAt: now,
        createdAt: now,
        updatedAt: now,
      };
      shouldPersistLocal = true;
    } else {
      prof = { ...existingLocal, devices: [...existingLocal.devices] };
      if (hints?.email && !prof.email) {
        prof.email = hints.email;
        shouldPersistLocal = true;
      }
      if (hints?.displayName && !prof.displayName) {
        prof.displayName = hints.displayName;
        shouldPersistLocal = true;
      }
      if (hints?.deviceId && !prof.devices.includes(hints.deviceId)) {
        prof.devices = [...prof.devices, hints.deviceId].slice(-10);
        shouldPersistLocal = true;
      }
      if (adminSeed.has(userId) && prof.role !== 'admin') {
        prof.role = 'admin';
        shouldPersistLocal = true;
      }
      if (shouldPersistLocal) {
        prof.updatedAt = now;
      }
    }

    if (sb) {
      const { error: upsertErr } = await sb.from('cx_profiles').upsert({
        user_id: prof.userId,
        email: prof.email ?? null,
        display_name: prof.displayName ?? null,
        role: prof.role,
        status: prof.status,
        active_plan_id: prof.activePlanId ?? null,
        subscription_status: prof.subscriptionStatus,
        devices_json: prof.devices,
        last_login_at: prof.lastLoginAt ?? now,
        created_at: prof.createdAt,
        updated_at: prof.updatedAt,
      });
      assertPlatformDbOk('getOrCreateProfile.upsert', upsertErr);
      shouldPersistLocal = true;
    }

    if (shouldPersistLocal) {
      store.profiles[userId] = prof;
      saveLocalPlatform(store);
    }

    return prof;
  },

  async saveProfile(prof: UserProfile): Promise<UserProfile> {
    const next = { ...prof, updatedAt: new Date().toISOString() };
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { error } = await sb.from('cx_profiles').upsert({
        user_id: next.userId,
        email: next.email ?? null,
        display_name: next.displayName ?? null,
        role: next.role,
        status: next.status,
        active_plan_id: next.activePlanId ?? null,
        subscription_status: next.subscriptionStatus,
        devices_json: next.devices,
        last_login_at: next.lastLoginAt ?? null,
        created_at: next.createdAt,
        updated_at: next.updatedAt,
      });
      assertPlatformDbOk('saveProfile', error);
    }
    const store = getLocal();
    store.profiles[next.userId] = next;
    saveLocalPlatform(store);
    return next;
  },

  async listProfiles(): Promise<UserProfile[]> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { data, error } = await sb
        .from('cx_profiles')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(500);
      if (!error && data) {
        const mapped = data.map(mapProfileRow);
        const store = getLocal();
        for (const p of mapped) store.profiles[p.userId] = p;
        saveLocalPlatform(store);
        return mapped;
      }
    }
    return Object.values(getLocal().profiles).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  },

  // ---------------- Subscription Plans ----------------
  async listPlans(onlyActive = false): Promise<SubscriptionPlan[]> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      let q = sb.from('cx_subscription_plans').select('*').order('price_usd', { ascending: true });
      if (onlyActive) q = q.eq('is_active', true);
      const { data, error } = await q;
      if (!error && data && data.length > 0) {
        const mapped = data.map(mapPlanRow);
        const store = getLocal();
        store.plans = mapped;
        saveLocalPlatform(store);
        return mapped;
      }
      if (!error && (!data || data.length === 0)) {
        const seeded = createDefaultSeedPlans();
        for (const plan of seeded) {
          await this.savePlan(plan);
        }
        return onlyActive ? seeded.filter((p) => p.isActive) : seeded;
      }
    }
    const local = getLocal().plans;
    return onlyActive ? local.filter((p) => p.isActive) : local;
  },

  async getPlan(planId: string): Promise<SubscriptionPlan | null> {
    const plans = await this.listPlans(false);
    return plans.find((p) => p.id === planId || p.code === planId) || null;
  },

  async savePlan(plan: SubscriptionPlan): Promise<SubscriptionPlan> {
    const next = { ...plan, updatedAt: new Date().toISOString() };
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { error } = await sb.from('cx_subscription_plans').upsert({
        id: next.id,
        code: next.code,
        name: next.name,
        name_ar: next.nameAr,
        price_usd: next.priceUsd,
        duration_days: next.durationDays,
        max_devices: next.maxDevices,
        max_strategies: next.maxStrategies,
        allow_auto_trade: next.allowAutoTrade,
        allow_early_entry: next.allowEarlyEntry,
        allow_paper: next.allowPaper,
        allow_live: next.allowLive,
        allowed_exchanges_json: next.allowedExchanges,
        allow_analytics: next.allowAnalytics,
        allow_notifications: next.allowNotifications,
        is_active: next.isActive,
        created_at: next.createdAt,
        updated_at: next.updatedAt,
      });
      assertPlatformDbOk('savePlan', error);
    }
    const store = getLocal();
    const idx = store.plans.findIndex((p) => p.id === next.id);
    if (idx >= 0) store.plans[idx] = next;
    else store.plans.push(next);
    saveLocalPlatform(store);
    return next;
  },

  // ---------------- Activation Codes ----------------
  async listCodes(limit = 500): Promise<ActivationCodeRecord[]> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { data, error } = await sb
        .from('cx_activation_codes')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);
      if (!error && data) {
        return data.map(mapCodeRow);
      }
    }
    return [...getLocal().codes]
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, limit);
  },

  async findCodeByHash(codeHash: string): Promise<ActivationCodeRecord | null> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { data, error } = await sb
        .from('cx_activation_codes')
        .select('*')
        .eq('code_hash', codeHash)
        .maybeSingle();
      if (!error && data) return mapCodeRow(data);
    }
    return getLocal().codes.find((c) => c.codeHash === codeHash) || null;
  },

  async findCodeById(codeId: string): Promise<ActivationCodeRecord | null> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { data, error } = await sb
        .from('cx_activation_codes')
        .select('*')
        .eq('id', codeId)
        .maybeSingle();
      if (!error && data) return mapCodeRow(data);
    }
    return getLocal().codes.find((c) => c.id === codeId) || null;
  },

  async saveCode(code: ActivationCodeRecord): Promise<ActivationCodeRecord> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { error } = await sb.from('cx_activation_codes').upsert({
        id: code.id,
        code_hash: code.codeHash,
        code_prefix: code.codePrefix,
        plan_id: code.planId,
        plan_code: code.planCode,
        tier_type: code.tierType,
        duration_days: code.durationDays,
        max_uses: code.maxUses,
        uses_count: code.usesCount,
        max_devices: code.maxDevices,
        allow_reactivation: code.allowReactivation,
        bound_user_id: code.boundUserId ?? null,
        status: code.status,
        valid_from: code.validFrom,
        expires_at: code.expiresAt ?? null,
        activated_at: code.activatedAt ?? null,
        activated_by: code.activatedBy ?? null,
        notes: code.notes ?? null,
        created_by: code.createdBy,
        created_at: code.createdAt,
      });
      assertPlatformDbOk('saveCode', error);
    }
    const store = getLocal();
    const idx = store.codes.findIndex((c) => c.id === code.id);
    if (idx >= 0) store.codes[idx] = code;
    else store.codes.unshift(code);
    saveLocalPlatform(store);
    return code;
  },

  async deleteCode(codeId: string): Promise<boolean> {
    const sb = await canUseSupabaseV4();
    let dbDeleted = false;
    if (sb) {
      const { error } = await sb.from('cx_activation_codes').delete().eq('id', codeId);
      assertPlatformDbOk('deleteCode', error);
      dbDeleted = true;
    }
    const store = getLocal();
    const before = store.codes.length;
    store.codes = store.codes.filter((c) => c.id !== codeId);
    saveLocalPlatform(store);
    return dbDeleted || store.codes.length < before;
  },

  // ---------------- Subscriptions ----------------
  async listSubscriptions(userId?: string): Promise<SubscriptionRecord[]> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      let q = sb.from('cx_subscriptions').select('*').order('created_at', { ascending: false }).limit(500);
      if (userId) q = q.eq('user_id', userId);
      const { data, error } = await q;
      if (!error && data) return data.map(mapSubRow);
    }
    return getLocal()
      .subscriptions.filter((s) => (!userId ? true : s.userId === userId))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  },

  async listActiveSubscribedUserIds(): Promise<string[]> {
    const nowMs = Date.now();
    const ids = new Set<string>();
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { data, error } = await sb
        .from('cx_subscriptions')
        .select('user_id, expires_at, status')
        .eq('status', 'ACTIVE')
        .limit(500);
      if (!error && data) {
        for (const r of data) {
          const exp = r.expires_at ? new Date(String(r.expires_at)).getTime() : 0;
          if (!exp || exp > nowMs) ids.add(String(r.user_id));
        }
        return [...ids];
      }
    }
    for (const s of getLocal().subscriptions) {
      if (s.status !== 'ACTIVE') continue;
      const exp = s.expiresAt ? new Date(s.expiresAt).getTime() : 0;
      if (!exp || exp > nowMs) ids.add(s.userId);
    }
    return [...ids];
  },

  async saveSubscription(sub: SubscriptionRecord): Promise<SubscriptionRecord> {
    const next = { ...sub, updatedAt: new Date().toISOString() };
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { error } = await sb.from('cx_subscriptions').upsert({
        id: next.id,
        user_id: next.userId,
        plan_id: next.planId,
        code_id: next.codeId ?? null,
        status: next.status,
        tier_type: next.tierType,
        started_at: next.startedAt,
        expires_at: next.expiresAt,
        auto_renew: next.autoRenew,
        devices_used_json: next.devicesUsed,
        created_at: next.createdAt,
        updated_at: next.updatedAt,
      });
      assertPlatformDbOk('saveSubscription', error);
    }
    const store = getLocal();
    const idx = store.subscriptions.findIndex((s) => s.id === next.id);
    if (idx >= 0) store.subscriptions[idx] = next;
    else store.subscriptions.unshift(next);
    saveLocalPlatform(store);
    return next;
  },

  async appendActivationEvent(ev: ActivationEvent): Promise<void> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { error } = await sb.from('cx_activation_events').insert({
        id: ev.id,
        user_id: ev.userId,
        code_id: ev.codeId ?? null,
        subscription_id: ev.subscriptionId ?? null,
        event_type: ev.eventType,
        device_id: ev.deviceId ?? null,
        note: ev.note,
        created_at: ev.createdAt,
      });
      assertPlatformDbOk('appendActivationEvent', error);
    }
    const store = getLocal();
    store.activationEvents.unshift(ev);
    if (store.activationEvents.length > 500) store.activationEvents.length = 500;
    saveLocalPlatform(store);
  },

  async listActivationEvents(userId?: string, limit = 100): Promise<ActivationEvent[]> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      let q = sb.from('cx_activation_events').select('*').order('created_at', { ascending: false }).limit(limit);
      if (userId) q = q.eq('user_id', userId);
      const { data, error } = await q;
      if (!error && data) {
        return data.map((r: any) => ({
          id: r.id,
          userId: r.user_id,
          codeId: r.code_id ?? null,
          subscriptionId: r.subscription_id ?? null,
          eventType: r.event_type,
          deviceId: r.device_id ?? null,
          note: r.note || '',
          createdAt: String(r.created_at),
        }));
      }
    }
    return getLocal()
      .activationEvents.filter((e) => (!userId ? true : e.userId === userId))
      .slice(0, limit);
  },

  // ---------------- Exchange Connections (AES-256-GCM Encrypted) ----------------
  async listPublicConnections(userId: string): Promise<ExchangeConnectionPublic[]> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { data, error } = await sb
        .from('cx_exchange_connections')
        .select('*')
        .eq('user_id', userId)
        .order('updated_at', { ascending: false });
      if (!error && data) {
        return data.map(mapConnRow).map(stripConnectionSecrets);
      }
    }
    return getLocal()
      .connections.filter((c) => c.userId === userId)
      .map(stripConnectionSecrets);
  },

  async listAllConnectionsPublic(): Promise<ExchangeConnectionPublic[]> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { data, error } = await sb
        .from('cx_exchange_connections')
        .select('*')
        .order('updated_at', { ascending: false })
        .limit(500);
      if (!error && data) return data.map(mapConnRow).map(stripConnectionSecrets);
    }
    return getLocal().connections.map(stripConnectionSecrets);
  },

  async getPublicConnection(userId: string, connectionId: string): Promise<ExchangeConnectionPublic | null> {
    const list = await this.listPublicConnections(userId);
    return list.find((c) => c.id === connectionId) || null;
  },

  async getConnectionWithDecryptedSecrets(
    userId: string,
    connectionId: string
  ): Promise<{ connection: ExchangeConnectionPublic; apiKey: string; apiSecret: string } | null> {
    let found: ExchangeConnectionStored | null = null;
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { data, error } = await sb
        .from('cx_exchange_connections')
        .select('*')
        .eq('user_id', userId)
        .eq('id', connectionId)
        .maybeSingle();
      if (!error && data) found = mapConnRow(data);
    }
    if (!found) {
      found = getLocal().connections.find((c) => c.userId === userId && c.id === connectionId) || null;
    }
    if (!found) return null;

    const apiKey = decryptSecret(found.apiKeyEnc);
    const apiSecret = decryptSecret(found.apiSecretEnc);

    // Transparently re-encrypt secrets created with older vault key versions on read
    if (needsKeyRotationReencrypt(found.apiKeyEnc) || needsKeyRotationReencrypt(found.apiSecretEnc)) {
      const nextKeyEnc = encryptSecret(apiKey);
      const nextSecEnc = encryptSecret(apiSecret);
      if (sb) {
        const { error: rotErr } = await sb
          .from('cx_exchange_connections')
          .update({ api_key_enc: nextKeyEnc, api_secret_enc: nextSecEnc, updated_at: new Date().toISOString() })
          .eq('user_id', userId)
          .eq('id', connectionId);
        assertPlatformDbOk('getConnectionWithDecryptedSecrets.rotate', rotErr);
      }
      const store = getLocal();
      const idx = store.connections.findIndex((c) => c.id === found!.id);
      if (idx >= 0) {
        store.connections[idx] = { ...store.connections[idx], apiKeyEnc: nextKeyEnc, apiSecretEnc: nextSecEnc };
        saveLocalPlatform(store);
      }
    }

    return {
      connection: stripConnectionSecrets(found),
      apiKey,
      apiSecret,
    };
  },

  async upsertConnection(params: {
    userId: string;
    exchange: ExchangeId;
    marketType: ExchangeMarketType;
    isTestnet: boolean;
    label?: string;
    apiKey: string;
    apiSecret: string;
    status: ExchangeConnectionPublic['status'];
    permissions: ExchangeConnectionPublic['permissions'];
    lastError?: string | null;
    accountMeta?: Record<string, any>;
  }): Promise<ExchangeConnectionPublic> {
    const now = new Date().toISOString();
    const store = getLocal();
    const localExisting = store.connections.find(
      (c) =>
        c.userId === params.userId &&
        c.exchange === params.exchange &&
        c.marketType === params.marketType &&
        c.isTestnet === params.isTestnet
    );

    const sb = await canUseSupabaseV4();
    let sbExisting: { id: string; created_at?: string; last_connected_at?: string | null } | null = null;
    if (sb) {
      const { data: exData, error: selErr } = await sb
        .from('cx_exchange_connections')
        .select('id, created_at, last_connected_at')
        .eq('user_id', params.userId)
        .eq('exchange', params.exchange)
        .eq('market_type', params.marketType)
        .eq('is_testnet', params.isTestnet)
        .maybeSingle();
      assertPlatformDbOk('upsertConnection.lookup', selErr);
      if (exData) sbExisting = exData as any;
    }

    const existingId = sbExisting?.id || localExisting?.id;
    const existingCreatedAt = sbExisting?.created_at || localExisting?.createdAt;
    const existingLastConnectedAt =
      sbExisting?.last_connected_at ?? localExisting?.lastConnectedAt ?? null;

    const record: ExchangeConnectionStored = {
      id: existingId || `conn-${params.exchange}-${params.marketType}-${Date.now().toString(36)}`,
      userId: params.userId,
      exchange: params.exchange,
      marketType: params.marketType,
      isTestnet: params.isTestnet,
      label:
        params.label?.trim() ||
        `${params.exchange.toUpperCase()} ${params.marketType.toUpperCase()}${params.isTestnet ? ' (TESTNET)' : ''}`,
      apiKeyEnc: encryptSecret(params.apiKey.trim()),
      apiSecretEnc: encryptSecret(params.apiSecret.trim()),
      apiKeyMasked: maskApiKey(params.apiKey.trim()),
      status: params.status,
      permissions: params.permissions,
      lastConnectedAt: params.status === 'CONNECTED' ? now : existingLastConnectedAt,
      lastError: params.lastError ?? null,
      accountMeta: params.accountMeta || {},
      createdAt: existingCreatedAt || now,
      updatedAt: now,
    };

    if (sb) {
      const rowPayload = {
        user_id: record.userId,
        exchange: record.exchange,
        market_type: record.marketType,
        is_testnet: record.isTestnet,
        label: record.label,
        api_key_enc: record.apiKeyEnc,
        api_secret_enc: record.apiSecretEnc,
        api_key_masked: record.apiKeyMasked,
        status: record.status,
        permissions_json: record.permissions,
        last_connected_at: record.lastConnectedAt,
        last_error: record.lastError,
        account_meta_json: record.accountMeta || {},
        updated_at: record.updatedAt,
      };

      if (sbExisting?.id) {
        const { error } = await sb
          .from('cx_exchange_connections')
          .update(rowPayload)
          .eq('id', sbExisting.id)
          .eq('user_id', params.userId);
        assertPlatformDbOk('upsertConnection', error);
      } else {
        const { error } = await sb.from('cx_exchange_connections').upsert({
          id: record.id,
          ...rowPayload,
          created_at: record.createdAt,
        });
        if (
          error &&
          (error.code === '23505' || String(error.message || '').includes('cx_exchange_conn_uniq'))
        ) {
          const { data: raceRow, error: raceLookupErr } = await sb
            .from('cx_exchange_connections')
            .select('id, created_at')
            .eq('user_id', params.userId)
            .eq('exchange', params.exchange)
            .eq('market_type', params.marketType)
            .eq('is_testnet', params.isTestnet)
            .maybeSingle();
          assertPlatformDbOk('upsertConnection.raceLookup', raceLookupErr);
          if (raceRow?.id) {
            record.id = String(raceRow.id);
            record.createdAt = raceRow.created_at || record.createdAt;
            const { error: updErr } = await sb
              .from('cx_exchange_connections')
              .update(rowPayload)
              .eq('id', record.id)
              .eq('user_id', params.userId);
            assertPlatformDbOk('upsertConnection', updErr);
          } else {
            assertPlatformDbOk('upsertConnection', error);
          }
        } else {
          assertPlatformDbOk('upsertConnection', error);
        }
      }
    }

    const idx = store.connections.findIndex(
      (c) =>
        c.id === record.id ||
        (c.userId === params.userId &&
          c.exchange === params.exchange &&
          c.marketType === params.marketType &&
          c.isTestnet === params.isTestnet)
    );
    if (idx >= 0) store.connections[idx] = record;
    else store.connections.unshift(record);
    saveLocalPlatform(store);

    return stripConnectionSecrets(record);
  },

  async updateConnectionStatus(
    userId: string,
    connectionId: string,
    patch: Partial<
      Pick<ExchangeConnectionPublic, 'status' | 'permissions' | 'lastConnectedAt' | 'lastError' | 'accountMeta'>
    >
  ): Promise<ExchangeConnectionPublic | null> {
    const store = getLocal();
    const idx = store.connections.findIndex((c) => c.userId === userId && c.id === connectionId);
    let current: ExchangeConnectionStored | null = idx >= 0 ? store.connections[idx] : null;
    const sb = await canUseSupabaseV4();
    if (!current && sb) {
      const { data, error: selErr } = await sb
        .from('cx_exchange_connections')
        .select('*')
        .eq('user_id', userId)
        .eq('id', connectionId)
        .maybeSingle();
      assertPlatformDbOk('updateConnectionStatus.select', selErr);
      if (data) current = mapConnRow(data);
    }
    if (!current) return null;

    const updated: ExchangeConnectionStored = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };

    if (sb) {
      const { error } = await sb
        .from('cx_exchange_connections')
        .update({
          status: updated.status,
          permissions_json: updated.permissions,
          last_connected_at: updated.lastConnectedAt ?? null,
          last_error: updated.lastError ?? null,
          account_meta_json: updated.accountMeta || {},
          updated_at: updated.updatedAt,
        })
        .eq('user_id', userId)
        .eq('id', connectionId);
      assertPlatformDbOk('updateConnectionStatus.update', error);
    }

    if (idx >= 0) store.connections[idx] = updated;
    else store.connections.unshift(updated);
    saveLocalPlatform(store);

    return stripConnectionSecrets(updated);
  },

  async deleteConnection(userId: string, connectionId: string): Promise<boolean> {
    const sb = await canUseSupabaseV4();
    let dbDeleted = false;
    if (sb) {
      const { error } = await sb
        .from('cx_exchange_connections')
        .delete()
        .eq('user_id', userId)
        .eq('id', connectionId);
      assertPlatformDbOk('deleteConnection', error);
      dbDeleted = true;
    }
    const store = getLocal();
    const before = store.connections.length;
    store.connections = store.connections.filter((c) => !(c.userId === userId && c.id === connectionId));
    saveLocalPlatform(store);
    return dbDeleted || store.connections.length < before;
  },

  // ---------------- Live Trading Settings ----------------
  async getLiveSettings(userId: string): Promise<LiveTradingSettings> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { data, error } = await sb
        .from('cx_live_settings')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle();
      if (!error && data) {
        const mapped = mapLiveSettingsRow(data);
        const store = getLocal();
        store.liveSettings[userId] = mapped;
        saveLocalPlatform(store);
        return mapped;
      }
    }
    const store = getLocal();
    if (!store.liveSettings[userId]) {
      store.liveSettings[userId] = defaultLiveSettings(userId);
      saveLocalPlatform(store);
    }
    return store.liveSettings[userId];
  },

  async saveLiveSettings(settings: LiveTradingSettings): Promise<LiveTradingSettings> {
    const next = { ...settings, updatedAt: new Date().toISOString() };
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { error } = await sb.from('cx_live_settings').upsert({
        user_id: next.userId,
        trading_mode: next.tradingMode,
        active_connection_id: next.activeConnectionId ?? null,
        live_confirmed_at: next.liveConfirmedAt ?? null,
        live_emergency_stopped: next.liveEmergencyStopped,
        live_emergency_reason: next.liveEmergencyReason ?? null,
        live_emergency_at: next.liveEmergencyAt ?? null,
        live_emergency_close_on_stop: next.liveEmergencyCloseOnStop,
        manage_open_on_live_off: next.manageOpenOnLiveOff,
        auto_trade_enabled: next.autoTradeEnabled,
        risk_pct: next.riskPct,
        max_leverage: next.maxLeverage,
        max_open_positions: next.maxOpenPositions,
        max_portfolio_heat_pct: next.maxPortfolioHeatPct,
        max_position_size_usdt: next.maxPositionSizeUsdt,
        max_asset_exposure_pct: next.maxAssetExposurePct,
        max_same_side_positions: next.maxSameSidePositions,
        daily_loss_limit_usdt: next.dailyLossLimitUsdt,
        max_spread_bps: next.maxSpreadBps,
        min_volume_usdt: next.minVolumeUsdt,
        min_liq_safety_pct: next.minLiqSafetyPct,
        cooldown_sec: next.cooldownSec,
        allowed_symbols_json: next.allowedSymbols,
        updated_at: next.updatedAt,
      });
      assertPlatformDbOk('saveLiveSettings', error);
    }
    const store = getLocal();
    store.liveSettings[next.userId] = next;
    saveLocalPlatform(store);
    return next;
  },

  async listAllLiveAutoUsers(): Promise<string[]> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { data, error } = await sb
        .from('cx_live_settings')
        .select('user_id')
        .eq('trading_mode', 'LIVE')
        .eq('live_emergency_stopped', false);
      if (!error && data) return data.map((r: any) => String(r.user_id));
    }
    return Object.values(getLocal().liveSettings)
      .filter((s) => s.tradingMode === 'LIVE' && !s.liveEmergencyStopped)
      .map((s) => s.userId);
  },

  async listUsersWithOpenLiveState(): Promise<string[]> {
    const ids = new Set<string>();
    const sb = await canUseSupabaseV4();
    if (sb) {
      const [posRes, ordRes] = await Promise.all([
        sb.from('cx_live_positions').select('user_id').in('status', [...LIVE_ACTIVE_STATUSES]),
        sb
          .from('cx_live_orders')
          .select('user_id')
          .in('status', ['CREATED', 'SUBMITTED', 'NEW', 'PARTIALLY_FILLED', 'CANCEL_PENDING']),
      ]);
      if (!posRes.error && posRes.data) {
        for (const r of posRes.data) ids.add(String(r.user_id));
      }
      if (!ordRes.error && ordRes.data) {
        for (const r of ordRes.data) ids.add(String(r.user_id));
      }
      if (!posRes.error || !ordRes.error) {
        return [...ids];
      }
    }
    const local = getLocal();
    for (const p of local.livePositions) {
      if (isLivePositionActive(p.status)) ids.add(p.userId);
    }
    for (const o of local.liveOrders) {
      if (
        o.status === 'CREATED' ||
        o.status === 'SUBMITTED' ||
        o.status === 'NEW' ||
        o.status === 'PARTIALLY_FILLED' ||
        o.status === 'CANCEL_PENDING'
      ) {
        ids.add(o.userId);
      }
    }
    return [...ids];
  },

  // ---------------- Live Snapshots, Positions, Orders ----------------
  async saveLiveSnapshot(snap: LiveAccountSnapshot): Promise<LiveAccountSnapshot> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { error } = await sb.from('cx_live_account_snapshots').upsert({
        id: snap.id,
        user_id: snap.userId,
        connection_id: snap.connectionId,
        exchange: snap.exchange,
        market_type: snap.marketType,
        is_testnet: snap.isTestnet,
        total_balance_usdt: snap.totalBalanceUsdt,
        available_balance_usdt: snap.availableBalanceUsdt,
        margin_used_usdt: snap.marginUsedUsdt,
        unrealized_pnl_usdt: snap.unrealizedPnlUsdt,
        realized_pnl_usdt: snap.realizedPnlUsdt,
        assets_json: snap.assets,
        account_status: snap.accountStatus,
        last_sync_at: snap.lastSyncAt,
      });
      assertPlatformDbOk('saveLiveSnapshot', error);
    }
    const store = getLocal();
    store.liveSnapshots[`${snap.userId}:${snap.connectionId}`] = snap;
    saveLocalPlatform(store);
    return snap;
  },

  async getLiveSnapshot(userId: string, connectionId?: string | null): Promise<LiveAccountSnapshot | null> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      let q = sb
        .from('cx_live_account_snapshots')
        .select('*')
        .eq('user_id', userId)
        .order('last_sync_at', { ascending: false })
        .limit(1);
      if (connectionId) q = q.eq('connection_id', connectionId);
      const { data, error } = await q;
      if (!error && data && data[0]) return mapLiveSnapshotRow(data[0]);
    }
    const entries = Object.values(getLocal().liveSnapshots).filter(
      (s) => s.userId === userId && (!connectionId || s.connectionId === connectionId)
    );
    entries.sort((a, b) => (a.lastSyncAt < b.lastSyncAt ? 1 : -1));
    return entries[0] || null;
  },

  async listAllLiveSnapshots(): Promise<LiveAccountSnapshot[]> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { data, error } = await sb
        .from('cx_live_account_snapshots')
        .select('*')
        .order('last_sync_at', { ascending: false })
        .limit(1000);
      if (!error && data) return data.map(mapLiveSnapshotRow);
    }
    return Object.values(getLocal().liveSnapshots).sort((a, b) => (a.lastSyncAt < b.lastSyncAt ? 1 : -1));
  },

  async listLivePositions(userId?: string): Promise<LivePositionRecord[]> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      let q = sb.from('cx_live_positions').select('*').order('opened_at', { ascending: false }).limit(500);
      if (userId) q = q.eq('user_id', userId);
      const { data, error } = await q;
      if (!error && data) return data.map(mapLivePositionRow);
    }
    return getLocal()
      .livePositions.filter((p) => (!userId ? true : p.userId === userId))
      .sort((a, b) => (a.openedAt < b.openedAt ? 1 : -1));
  },

  async saveLivePosition(pos: LivePositionRecord): Promise<LivePositionRecord> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const metaJson = {
        ...(pos.meta || {}),
        detailedStatus: pos.status,
        protectionStatus: pos.protectionStatus,
        protectedQty: pos.protectedQty,
        tpOrderIds: pos.tpOrderIds,
        fundingFeesUsdt: pos.fundingFeesUsdt,
        reconciliationStatus: pos.reconciliationStatus,
        reconciliationNote: pos.reconciliationNote ?? null,
      };
      const row: Record<string, any> = {
        id: pos.id,
        user_id: pos.userId,
        connection_id: pos.connectionId,
        exchange: pos.exchange,
        market_type: pos.marketType,
        is_testnet: pos.isTestnet,
        symbol: pos.symbol,
        side: pos.side,
        status: pos.status,
        qty: pos.qty,
        remaining_qty: pos.remainingQty,
        entry_price: pos.entryPrice,
        mark_price: pos.markPrice,
        stop_loss: pos.stopLoss ?? null,
        take_profit: pos.takeProfit ?? null,
        liq_price: pos.liqPrice ?? null,
        leverage: pos.leverage,
        margin_usdt: pos.marginUsdt,
        unrealized_pnl_usdt: pos.unrealizedPnlUsdt,
        realized_pnl_usdt: pos.realizedPnlUsdt,
        fees_usdt: pos.feesUsdt,
        fee_unknown: Boolean(pos.feeUnknown),
        funding_fees_usdt: pos.fundingFeesUsdt ?? 0,
        protection_status: pos.protectionStatus ?? 'PROTECTION_PENDING',
        protected_qty: pos.protectedQty ?? null,
        sl_order_id: pos.slOrderId ?? null,
        tp_order_id: pos.tpOrderId ?? null,
        tp_order_ids_json: pos.tpOrderIds ?? [],
        reconciliation_status: pos.reconciliationStatus ?? null,
        reconciliation_note: pos.reconciliationNote ?? null,
        price_source: pos.priceSource ?? null,
        strategy_mode: pos.strategyMode ?? null,
        score: pos.score,
        managed_after_live_off: pos.managedAfterLiveOff,
        opened_at: pos.openedAt,
        closed_at: pos.closedAt ?? null,
        meta_json: metaJson,
      };
      let { error } = await sb.from('cx_live_positions').upsert(row);
      if (error && /column|schema cache|PGRST204|check constraint|23514/i.test(error.message || '')) {
        const legacyRow: Record<string, any> = { ...row };
        delete legacyRow.protected_qty;
        delete legacyRow.tp_order_ids_json;
        delete legacyRow.funding_fees_usdt;
        delete legacyRow.reconciliation_status;
        delete legacyRow.reconciliation_note;
        if (/check constraint|23514/i.test(error.message || '')) {
          legacyRow.status = isLivePositionActive(pos.status)
            ? 'OPEN'
            : pos.status === 'LIQUIDATED'
              ? 'LIQUIDATED'
              : 'CLOSED';
        }
        ({ error } = await sb.from('cx_live_positions').upsert(legacyRow));
        if (error && /column|schema cache|PGRST204/i.test(error.message || '')) {
          delete legacyRow.fee_unknown;
          delete legacyRow.protection_status;
          delete legacyRow.sl_order_id;
          delete legacyRow.tp_order_id;
          delete legacyRow.price_source;
          ({ error } = await sb.from('cx_live_positions').upsert(legacyRow));
        }
      }
      assertPlatformDbOk('saveLivePosition', error);
    }
    const store = getLocal();
    const idx = store.livePositions.findIndex((p) => p.id === pos.id);
    if (idx >= 0) store.livePositions[idx] = pos;
    else store.livePositions.unshift(pos);
    saveLocalPlatform(store);
    return pos;
  },

  async listLiveOrders(userId?: string, limit = 150): Promise<LiveOrderRecord[]> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      let q = sb.from('cx_live_orders').select('*').order('created_at', { ascending: false }).limit(limit);
      if (userId) q = q.eq('user_id', userId);
      const { data, error } = await q;
      if (!error && data) return data.map(mapLiveOrderRow);
    }
    return getLocal()
      .liveOrders.filter((o) => (!userId ? true : o.userId === userId))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, limit);
  },

  async findLiveOrderByClientOrderId(clientOrderId: string): Promise<LiveOrderRecord | null> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { data, error } = await sb
        .from('cx_live_orders')
        .select('*')
        .eq('client_order_id', clientOrderId)
        .maybeSingle();
      if (!error && data) return mapLiveOrderRow(data);
    }
    return getLocal().liveOrders.find((o) => o.clientOrderId === clientOrderId) || null;
  },

  async reserveLiveOrderIdempotency(
    order: LiveOrderRecord
  ): Promise<{ reserved: boolean; reason?: string; existing?: LiveOrderRecord }> {
    const next = { ...order, updatedAt: new Date().toISOString() };
    const sb = await canUseSupabaseV4();
    if (sb) {
      const row = {
        id: next.id,
        user_id: next.userId,
        connection_id: next.connectionId,
        exchange: next.exchange,
        market_type: next.marketType,
        symbol: next.symbol,
        client_order_id: next.clientOrderId,
        exchange_order_id: next.exchangeOrderId ?? null,
        side: next.side,
        order_type: next.orderType,
        purpose: next.purpose,
        status: next.status,
        price: next.price ?? null,
        stop_price: next.stopPrice ?? null,
        qty: next.qty,
        executed_qty: next.executedQty,
        avg_price: next.avgPrice ?? null,
        filled_avg_price: next.filledAvgPrice ?? next.avgPrice ?? null,
        fee_usdt: next.feeUsdt,
        fee_unknown: Boolean(next.feeUnknown),
        expires_at: next.expiresAt ?? null,
        raw_status: next.rawStatus ?? null,
        error_message: next.errorMessage ?? null,
        created_at: next.createdAt,
        updated_at: next.updatedAt,
      };
      let { error } = await sb.from('cx_live_orders').insert(row);
      if (error && /column|schema cache|PGRST204/i.test(error.message || '')) {
        const {
          filled_avg_price: _fav,
          fee_unknown: _fu,
          expires_at: _exp,
          ...legacyRow
        } = row;
        ({ error } = await sb.from('cx_live_orders').insert(legacyRow));
      }
      if (error) {
        const code = String((error as any)?.code || '');
        const msg = String(error.message || '');
        if (code === '23505' || /duplicate key|unique constraint|client_order_id/i.test(msg)) {
          const existing = await this.findLiveOrderByClientOrderId(next.clientOrderId);
          return {
            reserved: false,
            reason: 'طلب مكرر بنفس clientOrderId في قاعدة البيانات — تم الحجب ذرياً لمنع التكرار',
            existing: existing ?? undefined,
          };
        }
        return {
          reserved: false,
          reason: `تعذر حجز معرّف الطلب في قاعدة البيانات (fail-closed): ${msg}`,
        };
      }
      const store = getLocal();
      const idx = store.liveOrders.findIndex((o) => o.id === next.id || o.clientOrderId === next.clientOrderId);
      if (idx >= 0) store.liveOrders[idx] = next;
      else store.liveOrders.unshift(next);
      if (store.liveOrders.length > 600) store.liveOrders.length = 600;
      saveLocalPlatform(store);
      return { reserved: true };
    }

    if (isDistributedLockRequired()) {
      return {
        reserved: false,
        reason: 'تعذر حجز الطلب في وضع الإنتاج لعدم توفر قاعدة البيانات المركزية (fail-closed)',
      };
    }

    const store = getLocal();
    const existing = store.liveOrders.find((o) => o.clientOrderId === next.clientOrderId);
    if (existing) {
      return {
        reserved: false,
        reason: 'طلب مكرر بنفس clientOrderId — تم الحجب لمنع التكرار',
        existing,
      };
    }
    store.liveOrders.unshift(next);
    if (store.liveOrders.length > 600) store.liveOrders.length = 600;
    saveLocalPlatform(store);
    return { reserved: true };
  },

  async saveLiveOrder(order: LiveOrderRecord): Promise<LiveOrderRecord> {
    const next = { ...order, updatedAt: new Date().toISOString() };
    const sb = await canUseSupabaseV4();
    if (sb) {
      const row = {
        id: next.id,
        user_id: next.userId,
        connection_id: next.connectionId,
        exchange: next.exchange,
        market_type: next.marketType,
        symbol: next.symbol,
        client_order_id: next.clientOrderId,
        exchange_order_id: next.exchangeOrderId ?? null,
        side: next.side,
        order_type: next.orderType,
        purpose: next.purpose,
        status: next.status,
        price: next.price ?? null,
        stop_price: next.stopPrice ?? null,
        qty: next.qty,
        executed_qty: next.executedQty,
        avg_price: next.avgPrice ?? null,
        filled_avg_price: next.filledAvgPrice ?? next.avgPrice ?? null,
        fee_usdt: next.feeUsdt,
        fee_unknown: Boolean(next.feeUnknown),
        expires_at: next.expiresAt ?? null,
        raw_status: next.rawStatus ?? null,
        error_message: next.errorMessage ?? null,
        created_at: next.createdAt,
        updated_at: next.updatedAt,
      };
      let { error } = await sb.from('cx_live_orders').upsert(row);
      if (error && /column|schema cache|PGRST204/i.test(error.message || '')) {
        const {
          filled_avg_price: _fav,
          fee_unknown: _fu,
          expires_at: _exp,
          ...legacyRow
        } = row;
        ({ error } = await sb.from('cx_live_orders').upsert(legacyRow));
      }
      assertPlatformDbOk('saveLiveOrder', error);
    }

    const store = getLocal();
    const idx = store.liveOrders.findIndex((o) => o.id === next.id || o.clientOrderId === next.clientOrderId);
    if (idx >= 0) store.liveOrders[idx] = next;
    else store.liveOrders.unshift(next);
    if (store.liveOrders.length > 600) store.liveOrders.length = 600;
    saveLocalPlatform(store);
    return next;
  },

  // ---------------- Payments & Finance ----------------
  async listPayments(userId?: string, limit = 300): Promise<PaymentRecord[]> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      let q = sb.from('cx_payment_records').select('*').order('created_at', { ascending: false }).limit(limit);
      if (userId) q = q.eq('user_id', userId);
      const { data, error } = await q;
      if (!error && data) {
        return data.map((r: any) => ({
          id: r.id,
          userId: r.user_id,
          subscriptionId: r.subscription_id ?? null,
          planId: r.plan_id ?? null,
          amountUsd: Number(r.amount_usd || 0),
          currency: r.currency || 'USD',
          paymentSource: r.payment_source || 'manual_admin',
          paymentType: r.payment_type || 'Paid',
          transactionRef: r.transaction_ref ?? null,
          status: r.status || 'Paid',
          notes: r.notes ?? null,
          recordedBy: r.recorded_by || 'admin',
          createdAt: String(r.created_at),
        }));
      }
    }
    return getLocal()
      .payments.filter((p) => (!userId ? true : p.userId === userId))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, limit);
  },

  async savePayment(rec: PaymentRecord): Promise<PaymentRecord> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { error } = await sb.from('cx_payment_records').upsert({
        id: rec.id,
        user_id: rec.userId,
        subscription_id: rec.subscriptionId ?? null,
        plan_id: rec.planId ?? null,
        amount_usd: rec.amountUsd,
        currency: rec.currency,
        payment_source: rec.paymentSource,
        payment_type: rec.paymentType,
        transaction_ref: rec.transactionRef ?? null,
        status: rec.status,
        notes: rec.notes ?? null,
        recorded_by: rec.recordedBy,
        created_at: rec.createdAt,
      });
      assertPlatformDbOk('savePayment', error);
    }
    const store = getLocal();
    const idx = store.payments.findIndex((p) => p.id === rec.id);
    if (idx >= 0) store.payments[idx] = rec;
    else store.payments.unshift(rec);
    saveLocalPlatform(store);
    return rec;
  },

  // ---------------- Immutable Audit Log ----------------
  async appendAuditLog(entry: Omit<AuditLogEntry, 'id' | 'createdAt'>): Promise<AuditLogEntry> {
    const full: AuditLogEntry = {
      id: `aud-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      ...entry,
      createdAt: new Date().toISOString(),
    };

    const sb = await canUseSupabaseV4();
    if (sb) {
      const { error } = await sb.from('cx_audit_logs').insert({
        id: full.id,
        actor_user_id: full.actorUserId,
        actor_role: full.actorRole,
        action: full.action,
        target_type: full.targetType ?? null,
        target_id: full.targetId ?? null,
        outcome: full.outcome,
        reason: full.reason ?? null,
        source_hint: full.sourceHint ?? null,
        meta_json: full.meta || {},
        created_at: full.createdAt,
      });
      assertPlatformDbOk('appendAuditLog', error);
    }

    const store = getLocal();
    store.auditLogs.unshift(full);
    if (store.auditLogs.length > 1000) store.auditLogs.length = 1000;
    saveLocalPlatform(store);
    return full;
  },

  async listAuditLogs(filters?: { actorUserId?: string; action?: string; limit?: number }): Promise<AuditLogEntry[]> {
    const limit = filters?.limit ?? 200;
    const sb = await canUseSupabaseV4();
    if (sb) {
      let q = sb.from('cx_audit_logs').select('*').order('created_at', { ascending: false }).limit(limit);
      if (filters?.actorUserId) q = q.eq('actor_user_id', filters.actorUserId);
      if (filters?.action) q = q.eq('action', filters.action);
      const { data, error } = await q;
      if (!error && data) {
        return data.map((r: any) => ({
          id: r.id,
          actorUserId: r.actor_user_id,
          actorRole: r.actor_role,
          action: r.action,
          targetType: r.target_type ?? null,
          targetId: r.target_id ?? null,
          outcome: r.outcome,
          reason: r.reason ?? null,
          sourceHint: r.source_hint ?? null,
          meta: r.meta_json || {},
          createdAt: String(r.created_at),
        }));
      }
    }
    return getLocal()
      .auditLogs.filter((l) => {
        if (filters?.actorUserId && l.actorUserId !== filters.actorUserId) return false;
        if (filters?.action && l.action !== filters.action) return false;
        return true;
      })
      .slice(0, limit);
  },

  // ---------------- Platform Telegram Activation Config ----------------
  async getTelegramActivationConfig(): Promise<TelegramActivationConfig> {
    const sb = await canUseSupabaseV4();
    if (sb) {
      const { data, error } = await sb
        .from('cx_audit_logs')
        .select('meta_json, created_at, actor_user_id')
        .eq('action', 'ADMIN_TELEGRAM_BOT_UPDATED')
        .order('created_at', { ascending: false })
        .limit(1);
      if (!error && data && data[0]?.meta_json?.config) {
        const cfg = sanitizeTelegramActivationConfig(data[0].meta_json.config, { strict: false });
        const store = getLocal();
        store.telegramActivation = cfg;
        saveLocalPlatform(store);
        return cfg;
      }
    }
    const local = getLocal().telegramActivation;
    if (local) {
      return sanitizeTelegramActivationConfig(local, { strict: false });
    }
    const envUser = sanitizeTelegramUsername(process.env.TELEGRAM_ACTIVATION_BOT_USERNAME, false);
    const envUrl = sanitizeTelegramBotUrl(process.env.TELEGRAM_ACTIVATION_BOT_URL, false);
    const envSupport = String(process.env.TELEGRAM_ACTIVATION_SUPPORT_HANDLE || '').trim().replace(/^@+/, '');
    if (envUser || envUrl || envSupport) {
      return sanitizeTelegramActivationConfig(
        {
          ...DEFAULT_TELEGRAM_ACTIVATION_CONFIG,
          enabled: Boolean(envUser || envUrl),
          botUsername: envUser,
          botUrl: envUrl,
          supportHandle: envSupport,
        },
        { strict: false }
      );
    }
    return sanitizeTelegramActivationConfig(DEFAULT_TELEGRAM_ACTIVATION_CONFIG, { strict: false });
  },

  async saveTelegramActivationConfig(
    input: Partial<TelegramActivationConfig>,
    actorUserId: string
  ): Promise<TelegramActivationConfig> {
    const existing = await this.getTelegramActivationConfig();
    const merged: Partial<TelegramActivationConfig> = {
      ...existing,
      ...input,
      updatedAt: new Date().toISOString(),
      updatedBy: actorUserId,
    };
    const next = sanitizeTelegramActivationConfig(merged, { strict: true });

    const store = getLocal();
    store.telegramActivation = next;
    saveLocalPlatform(store);

    await this.appendAuditLog({
      actorUserId,
      actorRole: 'admin',
      action: 'ADMIN_TELEGRAM_BOT_UPDATED',
      targetType: 'platform_settings',
      targetId: 'telegram_activation',
      outcome: 'SUCCESS',
      reason: next.enabled
        ? `Enabled Telegram activation bot (${next.botUsername ? '@' + next.botUsername : next.botUrl})`
        : 'Disabled Telegram activation bot button',
      meta: { config: next },
    });

    return next;
  },
};

export const DEFAULT_TELEGRAM_ACTIVATION_CONFIG: TelegramActivationConfig = {
  enabled: false,
  botUsername: '',
  botUrl: '',
  startParam: 'activate',
  buttonLabelEn: 'Get Activation Code via Telegram Bot',
  buttonLabelAr: 'الحصول على كود التفعيل عبر بوت تيليجرام',
  helperTextEn: 'Open our official Telegram bot to request or purchase an activation key.',
  helperTextAr: 'افتح بوت تيليجرام الرسمي لطلب أو شراء كود التفعيل.',
  supportHandle: '',
  updatedAt: new Date(0).toISOString(),
  updatedBy: null,
};

const ALLOWED_TELEGRAM_HOSTS = new Set(['t.me', 'www.t.me', 'telegram.me']);

export function sanitizeTelegramBotUrl(raw: unknown, strict = false): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    if (strict) throw new Error('Invalid Telegram bot URL format. Use https://t.me/YourBot');
    return '';
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_TELEGRAM_HOSTS.has(parsed.hostname.toLowerCase())) {
    if (strict) {
      throw new Error('Telegram Bot URL must use https://t.me/... or https://telegram.me/...');
    }
    return '';
  }
  if (parsed.username || parsed.password) {
    if (strict) throw new Error('Telegram Bot URL must not contain embedded credentials');
    return '';
  }
  parsed.hash = '';
  return parsed.toString();
}

export function sanitizeTelegramUsername(raw: unknown, strict = false): string {
  const cleaned = String(raw || '').trim().replace(/^@+/, '');
  if (!cleaned) return '';
  if (!/^[a-zA-Z0-9_]{3,64}$/.test(cleaned)) {
    if (strict) {
      throw new Error('Bot username must be 3-64 characters using letters, numbers, or underscores only');
    }
    return '';
  }
  return cleaned;
}

export function sanitizeTelegramStartParam(raw: unknown, strict = false): string {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return '';
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleaned)) {
    if (strict) {
      throw new Error('Start parameter must be 1-64 characters using letters, numbers, underscores, or hyphens');
    }
    return '';
  }
  return cleaned;
}

function clampText(raw: unknown, fallback: string, maxLen = 180): string {
  const cleaned = String(raw ?? '').replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, maxLen);
}

export function sanitizeTelegramActivationConfig(
  input: Partial<TelegramActivationConfig> | undefined | null,
  opts?: { strict?: boolean }
): TelegramActivationConfig {
  const strict = Boolean(opts?.strict);
  const src = input || {};
  const enabled = Boolean(src.enabled);
  const botUsername = sanitizeTelegramUsername(src.botUsername, strict);
  const botUrl = sanitizeTelegramBotUrl(src.botUrl, strict);
  const startParam = sanitizeTelegramStartParam(src.startParam, strict);
  const supportHandle = String(src.supportHandle || '').trim().replace(/^@+/, '').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 64);

  if (strict && enabled && !botUsername && !botUrl) {
    throw new Error('Provide either a valid Telegram Bot Username or https://t.me/ URL before enabling');
  }

  return {
    enabled,
    botUsername,
    botUrl,
    startParam,
    buttonLabelEn: clampText(src.buttonLabelEn, DEFAULT_TELEGRAM_ACTIVATION_CONFIG.buttonLabelEn, 80),
    buttonLabelAr: clampText(src.buttonLabelAr, DEFAULT_TELEGRAM_ACTIVATION_CONFIG.buttonLabelAr, 80),
    helperTextEn: clampText(src.helperTextEn, DEFAULT_TELEGRAM_ACTIVATION_CONFIG.helperTextEn, 220),
    helperTextAr: clampText(src.helperTextAr, DEFAULT_TELEGRAM_ACTIVATION_CONFIG.helperTextAr, 220),
    supportHandle,
    updatedAt: typeof src.updatedAt === 'string' && src.updatedAt ? src.updatedAt : new Date().toISOString(),
    updatedBy: src.updatedBy ?? null,
  };
}

export function buildPublicTelegramActivation(cfg: TelegramActivationConfig): PublicTelegramActivationConfig {
  const safeCfg = sanitizeTelegramActivationConfig(cfg, { strict: false });
  let resolvedUrl: string | null = null;
  if (safeCfg.enabled) {
    if (safeCfg.botUrl) {
      try {
        const u = new URL(safeCfg.botUrl);
        if (safeCfg.startParam && !u.searchParams.has('start') && !u.pathname.startsWith('/+')) {
          u.searchParams.set('start', safeCfg.startParam);
        }
        resolvedUrl = sanitizeTelegramBotUrl(u.toString(), false) || null;
      } catch {
        resolvedUrl = null;
      }
    } else if (safeCfg.botUsername) {
      const base = `https://t.me/${safeCfg.botUsername}`;
      resolvedUrl = safeCfg.startParam
        ? `${base}?start=${encodeURIComponent(safeCfg.startParam)}`
        : base;
    }
  }
  return {
    ...safeCfg,
    resolvedUrl,
  };
}

