import {
  isLivePositionActive,
  type ActivationCodeRecord,
  type ExchangeId,
  type SubscriptionPlan,
  type SubscriptionRecord,
  type UserProfile,
} from '../../shared/cx-engine/types';
import {
  codeDisplayPrefix,
  generateActivationCode,
  hashActivationCode,
  normalizeActivationCode,
} from './crypto-vault';
import { platformRepo } from './platform-repo';
import { repo } from './repository';

export interface ResolvedAccessState {
  userId: string;
  profile: UserProfile;
  subscription: SubscriptionRecord | null;
  plan: SubscriptionPlan | null;
  hasAccess: boolean;
  gateReason:
    | 'ACTIVE'
    | 'ADMIN_BYPASS'
    | 'NO_SUBSCRIPTION'
    | 'EXPIRED'
    | 'SUSPENDED'
    | 'BANNED';
  daysRemaining: number;
  expiringSoon: boolean;
  openLivePositionsCount: number;
  capabilities: {
    allowPaper: boolean;
    allowLive: boolean;
    allowAutoTrade: boolean;
    allowEarlyEntry: boolean;
    allowedExchanges: ExchangeId[];
    maxDevices: number;
    maxStrategies: number;
    allowAnalytics: boolean;
    allowNotifications: boolean;
  };
}

export async function getUserAccessState(
  userId: string,
  opts?: { email?: string | null; displayName?: string | null; deviceId?: string | null }
): Promise<ResolvedAccessState> {
  const profile = await platformRepo.getOrCreateProfile(userId, opts);
  const [plans, subs, livePositions] = await Promise.all([
    platformRepo.listPlans(false),
    platformRepo.listSubscriptions(userId),
    platformRepo.listLivePositions(userId),
  ]);

  const openLivePositionsCount = livePositions.filter((p) => isLivePositionActive(p.status)).length;
  const nowMs = Date.now();

  if (profile.status === 'banned') {
    return {
      userId,
      profile,
      subscription: subs[0] || null,
      plan: null,
      hasAccess: false,
      gateReason: 'BANNED',
      daysRemaining: 0,
      expiringSoon: false,
      openLivePositionsCount,
      capabilities: {
        allowPaper: false,
        allowLive: false,
        allowAutoTrade: false,
        allowEarlyEntry: false,
        allowedExchanges: [],
        maxDevices: 0,
        maxStrategies: 0,
        allowAnalytics: false,
        allowNotifications: false,
      },
    };
  }

  if (profile.status === 'suspended') {
    return {
      userId,
      profile,
      subscription: subs[0] || null,
      plan: null,
      hasAccess: false,
      gateReason: 'SUSPENDED',
      daysRemaining: 0,
      expiringSoon: false,
      openLivePositionsCount,
      capabilities: {
        allowPaper: false,
        allowLive: false,
        allowAutoTrade: false,
        allowEarlyEntry: false,
        allowedExchanges: [],
        maxDevices: 0,
        maxStrategies: 0,
        allowAnalytics: false,
        allowNotifications: false,
      },
    };
  }

  // Expire outdated active subscriptions cleanly without touching open live positions
  let activeSub: SubscriptionRecord | null = null;
  let latestSub: SubscriptionRecord | null = subs[0] || null;
  let expiredNow = false;
  for (const s of subs) {
    const expMs = new Date(s.expiresAt).getTime();
    if (s.status === 'ACTIVE' && Number.isFinite(expMs) && expMs <= nowMs) {
      expiredNow = true;
      const expired = await platformRepo.saveSubscription({ ...s, status: 'EXPIRED' });
      if (!latestSub || latestSub.id === s.id) latestSub = expired;
      // Notify user once about expiry (preserving all data and open live position visibility)
      await repo.addNotification({
        id: `notif-exp-${s.id}`,
        userId,
        eventType: 'INFO',
        severity: 'warning',
        symbol: null,
        title: 'انتهت صلاحية الاشتراك',
        body: openLivePositionsCount > 0
          ? `انتهت صلاحية اشتراكك — تم إيقاف الميزات المدفوعة والتداول الآلي الجديد مع الإبقاء على مراقبة صفقاتك المفتوحة (${openLivePositionsCount}).`
          : 'انتهت صلاحية اشتراكك — يرجى إدخال رمز تفعيل جديد لاستعادة الوصول الكامل مع الاحتفاظ بكامل بياناتك.',
        isRead: false,
        createdAt: new Date(nowMs).toISOString(),
      }).catch(() => undefined);
    } else if (s.status === 'ACTIVE' && !activeSub) {
      activeSub = s;
    }
  }

  if (profile.role === 'admin') {
    const adminPlan =
      (activeSub ? plans.find((p) => p.id === activeSub!.planId) : null) ||
      plans.find((p) => p.allowLive) ||
      plans[0] ||
      null;
    const daysRemaining = activeSub
      ? Math.max(0, Math.ceil((new Date(activeSub.expiresAt).getTime() - nowMs) / 86_400_000))
      : 3650;
    return {
      userId,
      profile,
      subscription: activeSub || latestSub,
      plan: adminPlan,
      hasAccess: true,
      gateReason: 'ADMIN_BYPASS',
      daysRemaining,
      expiringSoon: false,
      openLivePositionsCount,
      capabilities: {
        allowPaper: true,
        allowLive: true,
        allowAutoTrade: true,
        allowEarlyEntry: true,
        allowedExchanges: ['binance', 'mexc'],
        maxDevices: 20,
        maxStrategies: 4,
        allowAnalytics: true,
        allowNotifications: true,
      },
    };
  }

  if (activeSub) {
    const plan = plans.find((p) => p.id === activeSub!.planId || p.code === activeSub!.planId) || null;
    if (profile.subscriptionStatus !== 'ACTIVE' || profile.activePlanId !== activeSub.planId) {
      profile.subscriptionStatus = 'ACTIVE';
      profile.activePlanId = activeSub.planId;
      await platformRepo.saveProfile(profile);
    }
    const msLeft = Math.max(0, new Date(activeSub.expiresAt).getTime() - nowMs);
    const daysRemaining = Math.max(0, Math.ceil(msLeft / 86_400_000));
    const expiringSoon = daysRemaining <= 3;

    return {
      userId,
      profile,
      subscription: activeSub,
      plan,
      hasAccess: true,
      gateReason: 'ACTIVE',
      daysRemaining,
      expiringSoon,
      openLivePositionsCount,
      capabilities: {
        allowPaper: plan?.allowPaper ?? true,
        allowLive: plan?.allowLive ?? false,
        allowAutoTrade: plan?.allowAutoTrade ?? false,
        allowEarlyEntry: plan?.allowEarlyEntry ?? true,
        allowedExchanges: plan?.allowedExchanges ?? ['binance'],
        maxDevices: plan?.maxDevices ?? 1,
        maxStrategies: plan?.maxStrategies ?? 2,
        allowAnalytics: plan?.allowAnalytics ?? true,
        allowNotifications: plan?.allowNotifications ?? true,
      },
    };
  }

  // No active subscription
  const hadExpired =
    expiredNow || subs.some((s) => s.status === 'EXPIRED' || s.status === 'CANCELLED' || s.status === 'SUSPENDED');
  const nextSubStatus = hadExpired ? 'EXPIRED' : 'NONE';
  if (profile.subscriptionStatus !== nextSubStatus) {
    profile.subscriptionStatus = nextSubStatus;
    await platformRepo.saveProfile(profile);
  }

  // Also ensure Paper/Live Auto-Trade flags are safely paused on expiry
  if (hadExpired) {
    const liveCfg = await platformRepo.getLiveSettings(userId);
    if (liveCfg.autoTradeEnabled) {
      liveCfg.autoTradeEnabled = false;
      await platformRepo.saveLiveSettings(liveCfg);
    }
    const paperCfg = await repo.getBotSettings(userId);
    if (paperCfg.autoTradeEnabled) {
      paperCfg.autoTradeEnabled = false;
      paperCfg.executionMode = 'MANUAL';
      await repo.saveBotSettings(paperCfg);
    }
  }

  return {
    userId,
    profile,
    subscription: latestSub,
    plan: latestSub ? plans.find((p) => p.id === latestSub!.planId) || null : null,
    hasAccess: false,
    gateReason: hadExpired ? 'EXPIRED' : 'NO_SUBSCRIPTION',
    daysRemaining: 0,
    expiringSoon: false,
    openLivePositionsCount,
    capabilities: {
      allowPaper: false,
      allowLive: false,
      allowAutoTrade: false,
      allowEarlyEntry: false,
      allowedExchanges: [],
      maxDevices: 0,
      maxStrategies: 0,
      allowAnalytics: false,
      allowNotifications: false,
    },
  };
}

export async function checkPaperOperationAllowed(userId: string): Promise<{ allowed: boolean; reason?: string }> {
  const access = await getUserAccessState(userId);
  if (access.hasAccess && access.capabilities.allowPaper) return { allowed: true };
  if (access.gateReason === 'BANNED') return { allowed: false, reason: 'الحساب محظور' };
  if (access.gateReason === 'SUSPENDED') return { allowed: false, reason: 'الحساب موقوف مؤقتاً من الإدارة' };
  if (access.gateReason === 'EXPIRED') return { allowed: false, reason: 'انتهى الاشتراك — يرجى تجديد كود التفعيل' };
  return { allowed: false, reason: 'يرجى تفعيل اشتراكك بكود تفعيل صالح للمتابعة' };
}

export async function activateCodeForUser(params: {
  userId: string;
  rawCode: string;
  deviceId?: string | null;
  email?: string | null;
  displayName?: string | null;
}): Promise<{
  ok: boolean;
  error?: string;
  access?: ResolvedAccessState;
  subscription?: SubscriptionRecord;
}> {
  const norm = normalizeActivationCode(params.rawCode);
  if (!norm || norm.length < 8) {
    return { ok: false, error: 'صيغة كود التفعيل غير صالحة' };
  }

  const profile = await platformRepo.getOrCreateProfile(params.userId, {
    email: params.email,
    displayName: params.displayName,
    deviceId: params.deviceId,
  });

  if (profile.status === 'banned' || profile.status === 'suspended') {
    await platformRepo.appendAuditLog({
      actorUserId: params.userId,
      actorRole: profile.role,
      action: 'CODE_ACTIVATE_ATTEMPT',
      targetType: 'activation_code',
      outcome: 'DENIED',
      reason: `حالة الحساب: ${profile.status}`,
    });
    return { ok: false, error: 'هذا الحساب معلق أو محظور ولا يمكن تفعيله' };
  }

  const codeHash = hashActivationCode(norm);
  const code = await platformRepo.findCodeByHash(codeHash);

  if (!code) {
    await platformRepo.appendAuditLog({
      actorUserId: params.userId,
      actorRole: profile.role,
      action: 'CODE_ACTIVATE_ATTEMPT',
      targetType: 'activation_code',
      outcome: 'DENIED',
      reason: 'كود تفعيل غير موجود',
    });
    return { ok: false, error: 'كود التفعيل غير صحيح أو غير موجود' };
  }

  if (code.status === 'REVOKED') {
    return { ok: false, error: 'تم إلغاء هذا الكود من الإدارة' };
  }
  if (code.status === 'SUSPENDED') {
    return { ok: false, error: 'هذا الكود معلق مؤقتاً من الإدارة' };
  }
  if (code.status === 'EXPIRED') {
    return { ok: false, error: 'انتهت صلاحية هذا الكود' };
  }

  const nowMs = Date.now();
  if (code.validFrom && new Date(code.validFrom).getTime() > nowMs) {
    return { ok: false, error: 'هذا الكود لم يبدأ وقت صلاحيته بعد' };
  }
  if (code.expiresAt && new Date(code.expiresAt).getTime() <= nowMs) {
    await platformRepo.saveCode({ ...code, status: 'EXPIRED' });
    return { ok: false, error: 'انتهت صلاحية كود التفعيل' };
  }

  // Bound user & reactivation checks
  if (code.boundUserId && code.boundUserId !== params.userId) {
    if (!code.allowReactivation) {
      return { ok: false, error: 'هذا الكود مرتبط مسبقاً بحساب آخر' };
    }
  }

  const sameUserAlreadyUsed = code.activatedBy === params.userId || code.boundUserId === params.userId;
  if (code.usesCount >= code.maxUses && !(sameUserAlreadyUsed && code.allowReactivation)) {
    return { ok: false, error: 'تم استهلاك الحد الأقصى لاستخدامات هذا الكود' };
  }

  const plan = await platformRepo.getPlan(code.planId);
  if (!plan || !plan.isActive) {
    return { ok: false, error: 'الباقة المرتبطة بهذا الكود غير نشطة حالياً' };
  }

  const devId = (params.deviceId || 'web-browser').trim();
  const maxDevices = Math.max(1, code.maxDevices || plan.maxDevices || 1);

  // Check if user already has an active sub to extend vs create new
  const existingSubs = await platformRepo.listSubscriptions(params.userId);
  const currentActive = existingSubs.find(
    (s) => s.status === 'ACTIVE' && new Date(s.expiresAt).getTime() > nowMs
  );

  let savedSub: SubscriptionRecord;
  if (currentActive && currentActive.planId === plan.id) {
    const devicesSet = new Set(currentActive.devicesUsed || []);
    if (!devicesSet.has(devId) && devicesSet.size >= maxDevices) {
      return {
        ok: false,
        error: `تجاوزت الحد الأقصى للأجهزة المسموحة لهذا الكود (${maxDevices} جهاز)`,
      };
    }
    devicesSet.add(devId);
    const baseExpMs = Math.max(nowMs, new Date(currentActive.expiresAt).getTime());
    const nextExp = new Date(baseExpMs + code.durationDays * 86_400_000).toISOString();
    savedSub = await platformRepo.saveSubscription({
      ...currentActive,
      codeId: code.id,
      expiresAt: nextExp,
      tierType: code.tierType,
      devicesUsed: [...devicesSet],
    });
  } else {
    // Supersede previous active subscription if upgrading/switching plan
    for (const oldSub of existingSubs) {
      if (oldSub.status === 'ACTIVE') {
        await platformRepo.saveSubscription({ ...oldSub, status: 'CANCELLED' });
      }
    }
    const expiresAt = new Date(nowMs + code.durationDays * 86_400_000).toISOString();
    savedSub = await platformRepo.saveSubscription({
      id: `sub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      userId: params.userId,
      planId: plan.id,
      codeId: code.id,
      status: 'ACTIVE',
      tierType: code.tierType,
      startedAt: new Date(nowMs).toISOString(),
      expiresAt,
      autoRenew: false,
      devicesUsed: [devId],
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    });
  }

  // Increment code usage only on first activation by this user or new use
  const nextUses = sameUserAlreadyUsed && code.allowReactivation ? code.usesCount : code.usesCount + 1;
  const updatedCode: ActivationCodeRecord = {
    ...code,
    usesCount: nextUses,
    boundUserId: code.maxUses === 1 ? params.userId : code.boundUserId ?? null,
    status: 'ACTIVE',
    activatedAt: code.activatedAt || new Date(nowMs).toISOString(),
    activatedBy: params.userId,
  };
  await platformRepo.saveCode(updatedCode);

  profile.activePlanId = plan.id;
  profile.subscriptionStatus = 'ACTIVE';
  profile.lastLoginAt = new Date(nowMs).toISOString();
  if (params.email) profile.email = params.email.trim();
  if (params.displayName) profile.displayName = params.displayName.trim();
  if (!profile.devices.includes(devId)) profile.devices = [...profile.devices, devId].slice(-10);
  await platformRepo.saveProfile(profile);

  await platformRepo.appendActivationEvent({
    id: `aev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    userId: params.userId,
    codeId: code.id,
    subscriptionId: savedSub.id,
    eventType: currentActive ? 'EXTEND_OR_UPGRADE' : 'ACTIVATE',
    deviceId: devId,
    note: `تفعيل باقة ${plan.name} (${code.tierType}) لمدة ${code.durationDays} يوم`,
    createdAt: new Date(nowMs).toISOString(),
  });

  await platformRepo.appendAuditLog({
    actorUserId: params.userId,
    actorRole: profile.role,
    action: 'CODE_ACTIVATED',
    targetType: 'activation_code',
    targetId: code.id,
    outcome: 'SUCCESS',
    reason: `تم تفعيل الكود ${code.codePrefix} للباقة ${plan.code}`,
    meta: { tierType: code.tierType, durationDays: code.durationDays },
  });

  // Notice: Free / Trial / Promotional activation codes NEVER insert fake USD revenue into cx_payment_records.
  const access = await getUserAccessState(params.userId);
  return { ok: true, access, subscription: savedSub };
}

export async function generateActivationCodesBatch(params: {
  actorUserId: string;
  planId: string;
  tierType: ActivationCodeRecord['tierType'];
  durationDays: number;
  count: number;
  maxUses?: number;
  maxDevices?: number;
  allowReactivation?: boolean;
  boundUserId?: string | null;
  expiresAt?: string | null;
  notes?: string | null;
  prefix?: string;
}): Promise<{ ok: boolean; error?: string; created: { record: ActivationCodeRecord; rawCode: string }[] }> {
  const plan = await platformRepo.getPlan(params.planId);
  if (!plan) return { ok: false, error: 'الباقة المحددة غير موجودة', created: [] };

  const count = Math.max(1, Math.min(200, Math.round(params.count || 1)));
  const durationDays = Math.max(1, Math.min(3650, Math.round(params.durationDays || plan.durationDays)));
  const maxUses = Math.max(1, Math.min(1000, Math.round(params.maxUses || 1)));
  const maxDevices = Math.max(1, Math.min(50, Math.round(params.maxDevices || plan.maxDevices || 2)));
  const now = new Date().toISOString();
  const created: { record: ActivationCodeRecord; rawCode: string }[] = [];

  for (let i = 0; i < count; i++) {
    const rawCode = generateActivationCode(params.prefix || 'CXP');
    const codeHash = hashActivationCode(rawCode);
    const rec: ActivationCodeRecord = {
      id: `code-${Date.now().toString(36)}-${i}-${Math.random().toString(36).slice(2, 6)}`,
      codeHash,
      codePrefix: codeDisplayPrefix(rawCode),
      planId: plan.id,
      planCode: plan.code,
      tierType: params.tierType,
      durationDays,
      maxUses,
      usesCount: 0,
      maxDevices,
      allowReactivation: Boolean(params.allowReactivation),
      boundUserId: params.boundUserId?.trim() || null,
      status: 'UNUSED',
      validFrom: now,
      expiresAt: params.expiresAt || null,
      activatedAt: null,
      activatedBy: null,
      notes: params.notes || null,
      createdBy: params.actorUserId,
      createdAt: now,
    };
    await platformRepo.saveCode(rec);
    created.push({ record: rec, rawCode });
  }

  await platformRepo.appendAuditLog({
    actorUserId: params.actorUserId,
    actorRole: 'admin',
    action: 'ADMIN_CODES_GENERATED',
    targetType: 'activation_code',
    targetId: plan.id,
    outcome: 'SUCCESS',
    reason: `توليد ${created.length} كود تفعيل للباقة ${plan.code} (${params.tierType})`,
    meta: { count: created.length, tierType: params.tierType, durationDays },
  });

  return { ok: true, created };
}
