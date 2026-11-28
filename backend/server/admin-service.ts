import {
  isLivePositionActive,
  type ActivationCodeRecord,
  type ExchangeId,
  type PaymentRecord,
  type PaymentType,
  type SubscriptionPlan,
  type SubscriptionRecord,
} from '../../shared/cx-engine/types';
import { revokeUserSessions } from './auth-guard';
import { getBackgroundEngine } from './background-engine';
import { platformRepo } from './platform-repo';
import { repo } from './repository';
import { generateActivationCodesBatch } from './subscription-service';

export const adminService = {
  async getDashboardOverview() {
    const [
      profiles,
      plans,
      codes,
      subs,
      connections,
      livePositions,
      liveOrders,
      payments,
      auditLogs,
    ] = await Promise.all([
      platformRepo.listProfiles(),
      platformRepo.listPlans(false),
      platformRepo.listCodes(500),
      platformRepo.listSubscriptions(),
      platformRepo.listAllConnectionsPublic(),
      platformRepo.listLivePositions(),
      platformRepo.listLiveOrders(undefined, 300),
      platformRepo.listPayments(undefined, 300),
      platformRepo.listAuditLogs({ limit: 100 }),
    ]);

    const nowMs = Date.now();
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const monthPrefix = new Date().toISOString().slice(0, 7);

    const activeSubs = subs.filter(
      (s) => s.status === 'ACTIVE' && new Date(s.expiresAt).getTime() > nowMs
    );
    const expiredSubs = subs.filter(
      (s) => s.status === 'EXPIRED' || (s.status === 'ACTIVE' && new Date(s.expiresAt).getTime() <= nowMs)
    );

    const connectedExchanges = connections.filter((c) => c.status === 'CONNECTED');
    const binanceCount = connectedExchanges.filter((c) => c.exchange === 'binance').length;
    const mexcCount = connectedExchanges.filter((c) => c.exchange === 'mexc').length;
    const exchangeErrors = connections.filter(
      (c) => c.status === 'CONNECTION_ERROR' || c.status === 'API_INVALID' || c.status === 'PERMISSION_ERROR'
    ).length;

    const liveModeUsers = await platformRepo.listAllLiveAutoUsers();
    const openLivePos = livePositions.filter((p) => isLivePositionActive(p.status));
    const filledOrders = liveOrders.filter((o) => o.status === 'FILLED' || o.status === 'PARTIALLY_FILLED');
    const rejectedOrders = liveOrders.filter((o) => o.status === 'REJECTED');

    // Verified Paid Revenue ONLY (excludes Free, Promotional, Comped, Pending, Refunded)
    const paidPayments = payments.filter((p) => p.paymentType === 'Paid' && p.status === 'Paid');
    const revenueAllTimeUsd = paidPayments.reduce((acc, p) => acc + p.amountUsd, 0);
    const revenueMonthUsd = paidPayments
      .filter((p) => p.createdAt.startsWith(monthPrefix))
      .reduce((acc, p) => acc + p.amountUsd, 0);
    const revenueTodayUsd = paidPayments
      .filter((p) => p.createdAt.startsWith(todayPrefix))
      .reduce((acc, p) => acc + p.amountUsd, 0);
    const refundedUsd = payments
      .filter((p) => p.paymentType === 'Refunded' || p.status === 'Refunded')
      .reduce((acc, p) => acc + p.amountUsd, 0);

    const freePromoCount = codes.filter(
      (c) => c.tierType === 'free' || c.tierType === 'trial'
    ).length;

    const engine = getBackgroundEngine();
    const supabaseStatus = await repo.inspectSupabase();

    return {
      kpis: {
        totalUsers: profiles.length,
        activeUsers: profiles.filter((p) => p.status === 'active').length,
        suspendedUsers: profiles.filter((p) => p.status === 'suspended' || p.status === 'banned').length,
        activeSubscriptions: activeSubs.length,
        expiredSubscriptions: expiredSubs.length,
        paperUsers: Math.max(0, profiles.length - liveModeUsers.length),
        liveEnabledUsers: liveModeUsers.length,
        openLivePositions: openLivePos.length,
        totalLiveOrders: liveOrders.length,
        filledLiveOrders: filledOrders.length,
        rejectedLiveOrders: rejectedOrders.length,
        connectedExchanges: connectedExchanges.length,
        binanceConnected: binanceCount,
        mexcConnected: mexcCount,
        exchangeErrors,
        totalCodes: codes.length,
        unusedCodes: codes.filter((c) => c.status === 'UNUSED').length,
        activeCodes: codes.filter((c) => c.status === 'ACTIVE').length,
        revokedCodes: codes.filter((c) => c.status === 'REVOKED' || c.status === 'SUSPENDED').length,
        freePromoCodesCount: freePromoCount,
        revenueTodayUsd,
        revenueMonthUsd,
        revenueAllTimeUsd,
        refundedUsd,
      },
      analytics: {
        plansBreakdown: plans.map((p) => ({
          planId: p.id,
          code: p.code,
          name: p.name,
          activeSubscribers: activeSubs.filter((s) => s.planId === p.id).length,
          codesIssued: codes.filter((c) => c.planId === p.id).length,
        })),
        codeTiersBreakdown: ['paid', 'trial', 'free', 'vip', 'custom'].map((t) => ({
          tierType: t,
          total: codes.filter((c) => c.tierType === t).length,
          used: codes.filter((c) => c.tierType === t && c.usesCount > 0).length,
        })),
        topSymbolsLive: Object.entries(
          livePositions.reduce<Record<string, number>>((acc, p) => {
            acc[p.symbol] = (acc[p.symbol] || 0) + 1;
            return acc;
          }, {})
        )
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8)
          .map(([symbol, count]) => ({ symbol, count })),
      },
      monitoring: {
        worker: engine.status,
        supabase: {
          configured: supabaseStatus.configured,
          connected: supabaseStatus.connected,
          schemaReady: supabaseStatus.schemaReady,
          pendingV4Schema: (supabaseStatus as any).pendingV4Schema ?? false,
          mode: supabaseStatus.mode,
        },
        recentCriticalErrors: auditLogs
          .filter((l) => l.outcome === 'ERROR' || l.outcome === 'DENIED')
          .slice(0, 20),
      },
    };
  },

  async listUsersDetailed() {
    const [profiles, subs, plans, connections, livePositions, liveOrders] = await Promise.all([
      platformRepo.listProfiles(),
      platformRepo.listSubscriptions(),
      platformRepo.listPlans(false),
      platformRepo.listAllConnectionsPublic(),
      platformRepo.listLivePositions(),
      platformRepo.listLiveOrders(undefined, 500),
    ]);

    const out = [];
    for (const p of profiles) {
      const userSubs = subs.filter((s) => s.userId === p.userId);
      const latestSub = userSubs.find((s) => s.status === 'ACTIVE') || userSubs[0] || null;
      const plan = latestSub ? plans.find((pl) => pl.id === latestSub.planId) || null : null;
      const userConns = connections.filter((c) => c.userId === p.userId);
      const liveCfg = await platformRepo.getLiveSettings(p.userId);
      const userLivePos = livePositions.filter((lp) => lp.userId === p.userId);
      const userLiveOrders = liveOrders.filter((lo) => lo.userId === p.userId);
      const snapshot = liveCfg.activeConnectionId
        ? await platformRepo.getLiveSnapshot(p.userId, liveCfg.activeConnectionId)
        : null;

      out.push({
        profile: p,
        subscription: latestSub,
        plan,
        tradingMode: liveCfg.tradingMode,
        liveEmergencyStopped: liveCfg.liveEmergencyStopped,
        connections: userConns,
        openLivePositionsCount: userLivePos.filter((x) => isLivePositionActive(x.status)).length,
        totalLiveOrdersCount: userLiveOrders.length,
        liveSnapshotBalanceUsdt: snapshot?.totalBalanceUsdt ?? null,
      });
    }
    return out;
  },

  async getUserDeepDetails(userId: string) {
    const [profile, subs, plans, connections, liveCfg, livePositions, liveOrders, activationEvents, auditLogs, payments] =
      await Promise.all([
        platformRepo.getOrCreateProfile(userId),
        platformRepo.listSubscriptions(userId),
        platformRepo.listPlans(false),
        platformRepo.listPublicConnections(userId),
        platformRepo.getLiveSettings(userId),
        platformRepo.listLivePositions(userId),
        platformRepo.listLiveOrders(userId, 100),
        platformRepo.listActivationEvents(userId, 100),
        platformRepo.listAuditLogs({ actorUserId: userId, limit: 100 }),
        platformRepo.listPayments(userId, 100),
      ]);

    const snapshot = liveCfg.activeConnectionId
      ? await platformRepo.getLiveSnapshot(userId, liveCfg.activeConnectionId)
      : null;

    return {
      profile,
      subscriptions: subs,
      plans,
      connections,
      liveSettings: liveCfg,
      snapshot,
      livePositions,
      liveOrders,
      activationEvents,
      auditLogs,
      payments,
    };
  },

  async manageUserAccount(params: {
    actorUserId: string;
    targetUserId: string;
    action: 'suspend' | 'activate' | 'ban' | 'extend_subscription' | 'change_plan' | 'revoke_sessions';
    days?: number;
    planId?: string;
    reason?: string;
  }) {
    const targetUserId = String(params.targetUserId || '').trim();
    if (!targetUserId) {
      return { ok: false, error: 'معرّف المستخدم المستهدف مطلوب' };
    }
    const prof = await platformRepo.getOrCreateProfile(targetUserId);
    const now = Date.now();

    if (params.action === 'suspend' || params.action === 'ban') {
      prof.status = params.action === 'ban' ? 'banned' : 'suspended';
      await platformRepo.saveProfile(prof);
      revokeUserSessions(params.targetUserId);
      // Safely pause any active auto trading without touching open positions
      const liveCfg = await platformRepo.getLiveSettings(params.targetUserId);
      liveCfg.autoTradeEnabled = false;
      liveCfg.tradingMode = 'PAPER';
      liveCfg.liveConfirmedAt = null;
      await platformRepo.saveLiveSettings(liveCfg);

      const paperCfg = await repo.getBotSettings(params.targetUserId);
      paperCfg.autoTradeEnabled = false;
      paperCfg.executionMode = 'MANUAL';
      await repo.saveBotSettings(paperCfg);

      await platformRepo.appendAuditLog({
        actorUserId: params.actorUserId,
        actorRole: 'admin',
        action: `ADMIN_USER_${params.action.toUpperCase()}`,
        targetType: 'user',
        targetId: params.targetUserId,
        outcome: 'SUCCESS',
        reason: params.reason || `تم تغيير حالة المستخدم إلى ${prof.status}`,
      });
      return { ok: true, profile: prof };
    }

    if (params.action === 'activate') {
      prof.status = 'active';
      await platformRepo.saveProfile(prof);
      await platformRepo.appendAuditLog({
        actorUserId: params.actorUserId,
        actorRole: 'admin',
        action: 'ADMIN_USER_ACTIVATE',
        targetType: 'user',
        targetId: params.targetUserId,
        outcome: 'SUCCESS',
        reason: params.reason || 'إعادة تفعيل الحساب',
      });
      return { ok: true, profile: prof };
    }

    if (params.action === 'extend_subscription') {
      const days = Math.max(1, Math.min(3650, Math.round(params.days || 30)));
      const subs = await platformRepo.listSubscriptions(params.targetUserId);
      const current = subs[0];
      if (current) {
        const baseMs = Math.max(now, new Date(current.expiresAt).getTime());
        const updated = await platformRepo.saveSubscription({
          ...current,
          status: 'ACTIVE',
          expiresAt: new Date(baseMs + days * 86_400_000).toISOString(),
        });
        prof.subscriptionStatus = 'ACTIVE';
        prof.activePlanId = updated.planId;
        await platformRepo.saveProfile(prof);
      } else {
        const plans = await platformRepo.listPlans(true);
        const fallbackPlan = plans[0];
        if (!fallbackPlan) return { ok: false, error: 'لا توجد باقة مفعلة لإنشاء الاشتراك' };
        const createdSub: SubscriptionRecord = {
          id: `sub-adm-${Date.now().toString(36)}`,
          userId: params.targetUserId,
          planId: fallbackPlan.id,
          status: 'ACTIVE',
          tierType: 'custom',
          startedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + days * 86_400_000).toISOString(),
          autoRenew: false,
          devicesUsed: [],
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        };
        await platformRepo.saveSubscription(createdSub);
        prof.subscriptionStatus = 'ACTIVE';
        prof.activePlanId = fallbackPlan.id;
        await platformRepo.saveProfile(prof);
      }
      await platformRepo.appendAuditLog({
        actorUserId: params.actorUserId,
        actorRole: 'admin',
        action: 'ADMIN_SUBSCRIPTION_EXTEND',
        targetType: 'user',
        targetId: params.targetUserId,
        outcome: 'SUCCESS',
        reason: `تمديد الاشتراك بمقدار ${days} يوم`,
      });
      return { ok: true, profile: prof };
    }

    if (params.action === 'change_plan') {
      const plan = await platformRepo.getPlan(String(params.planId || ''));
      if (!plan) return { ok: false, error: 'الباقة غير موجودة' };
      const subs = await platformRepo.listSubscriptions(params.targetUserId);
      for (const s of subs) {
        if (s.status === 'ACTIVE') await platformRepo.saveSubscription({ ...s, status: 'CANCELLED' });
      }
      const createdSub: SubscriptionRecord = {
        id: `sub-adm-${Date.now().toString(36)}`,
        userId: params.targetUserId,
        planId: plan.id,
        status: 'ACTIVE',
        tierType: 'custom',
        startedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + (params.days || plan.durationDays) * 86_400_000).toISOString(),
        autoRenew: false,
        devicesUsed: [],
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
      };
      await platformRepo.saveSubscription(createdSub);
      prof.activePlanId = plan.id;
      prof.subscriptionStatus = 'ACTIVE';
      await platformRepo.saveProfile(prof);
      await platformRepo.appendAuditLog({
        actorUserId: params.actorUserId,
        actorRole: 'admin',
        action: 'ADMIN_PLAN_CHANGE',
        targetType: 'user',
        targetId: params.targetUserId,
        outcome: 'SUCCESS',
        reason: `تغيير الباقة إلى ${plan.code}`,
      });
      return { ok: true, profile: prof, subscription: createdSub };
    }

    if (params.action === 'revoke_sessions') {
      prof.devices = [];
      await platformRepo.saveProfile(prof);
      revokeUserSessions(params.targetUserId);
      const subs = await platformRepo.listSubscriptions(params.targetUserId);
      for (const s of subs) {
        if (s.status === 'ACTIVE') await platformRepo.saveSubscription({ ...s, devicesUsed: [] });
      }
      await platformRepo.appendAuditLog({
        actorUserId: params.actorUserId,
        actorRole: 'admin',
        action: 'ADMIN_REVOKE_SESSIONS',
        targetType: 'user',
        targetId: params.targetUserId,
        outcome: 'SUCCESS',
        reason: 'إبطال جلسات الأجهزة ورموز التوكن المسجلة للمستخدم',
      });
      return { ok: true, profile: prof };
    }

    return { ok: false, error: 'إجراء غير مدعوم' };
  },

  async savePlan(actorUserId: string, input: Partial<SubscriptionPlan> & { code: string; name: string }) {
    const rawCode = String(input?.code || '').trim().toUpperCase();
    const rawName = String(input?.name || '').trim();
    if (!rawCode || !rawName) {
      throw new Error('رمز الباقة واسمها مطلوبان');
    }
    if (!/^[A-Z0-9_-]{2,40}$/.test(rawCode)) {
      throw new Error('رمز الباقة يجب أن يحتوي على أحرف إنجليزية وأرقام فقط (2-40 حرفاً)');
    }
    const now = new Date().toISOString();
    const existing = input.id ? await platformRepo.getPlan(input.id) : null;
    const filteredExchanges: ExchangeId[] = Array.isArray(input.allowedExchanges)
      ? (input.allowedExchanges.filter((e) => e === 'binance' || e === 'mexc') as ExchangeId[])
      : existing?.allowedExchanges || ['binance', 'mexc'];
    const allowedExchanges: ExchangeId[] = filteredExchanges.length > 0 ? filteredExchanges : ['binance'];

    const priceNum = Number(input.priceUsd ?? existing?.priceUsd ?? 0);
    const durNum = Number(input.durationDays ?? existing?.durationDays ?? 30);
    const devNum = Number(input.maxDevices ?? existing?.maxDevices ?? 2);
    const stratNum = Number(input.maxStrategies ?? existing?.maxStrategies ?? 4);

    const plan: SubscriptionPlan = {
      id: existing?.id || input.id || `plan-${rawCode.toLowerCase().replace(/[^a-z0-9]/g, '-')}-${Date.now().toString(36)}`,
      code: rawCode,
      name: rawName,
      nameAr: String(input.nameAr || rawName).trim(),
      priceUsd: Number.isFinite(priceNum) ? Math.max(0, priceNum) : 0,
      durationDays: Number.isFinite(durNum) ? Math.max(1, Math.min(3650, Math.round(durNum))) : 30,
      maxDevices: Number.isFinite(devNum) ? Math.max(1, Math.min(50, Math.round(devNum))) : 2,
      maxStrategies: Number.isFinite(stratNum) ? Math.max(1, Math.min(20, Math.round(stratNum))) : 4,
      allowAutoTrade: Boolean(input.allowAutoTrade ?? existing?.allowAutoTrade ?? true),
      allowEarlyEntry: Boolean(input.allowEarlyEntry ?? existing?.allowEarlyEntry ?? true),
      allowPaper: Boolean(input.allowPaper ?? existing?.allowPaper ?? true),
      allowLive: Boolean(input.allowLive ?? existing?.allowLive ?? false),
      allowedExchanges,
      allowAnalytics: Boolean(input.allowAnalytics ?? existing?.allowAnalytics ?? true),
      allowNotifications: Boolean(input.allowNotifications ?? existing?.allowNotifications ?? true),
      isActive: Boolean(input.isActive ?? existing?.isActive ?? true),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    const saved = await platformRepo.savePlan(plan);
    await platformRepo.appendAuditLog({
      actorUserId,
      actorRole: 'admin',
      action: existing ? 'ADMIN_PLAN_UPDATED' : 'ADMIN_PLAN_CREATED',
      targetType: 'subscription_plan',
      targetId: saved.id,
      outcome: 'SUCCESS',
      reason: `${existing ? 'تعديل' : 'إنشاء'} باقة ${saved.code}`,
    });
    return saved;
  },

  async manageCode(params: {
    actorUserId: string;
    codeId: string;
    action: 'revoke' | 'suspend' | 'activate' | 'extend' | 'regenerate' | 'delete';
    extraDays?: number;
  }) {
    const allowedActions = new Set(['revoke', 'suspend', 'activate', 'extend', 'regenerate', 'delete']);
    if (!allowedActions.has(params.action)) {
      return { ok: false, error: 'إجراء الكود غير مدعوم' };
    }
    const cleanCodeId = String(params.codeId || '').trim();
    if (!cleanCodeId) {
      return { ok: false, error: 'معرّف الكود مطلوب' };
    }
    const code = await platformRepo.findCodeById(cleanCodeId);
    if (!code) return { ok: false, error: 'الكود غير موجود' };

    if (params.action === 'delete') {
      await platformRepo.deleteCode(code.id);
      await platformRepo.appendAuditLog({
        actorUserId: params.actorUserId,
        actorRole: 'admin',
        action: 'ADMIN_CODE_DELETED',
        targetType: 'activation_code',
        targetId: code.id,
        outcome: 'SUCCESS',
        reason: `حذف كود ${code.codePrefix}`,
      });
      return { ok: true };
    }

    if (params.action === 'regenerate') {
      await platformRepo.saveCode({ ...code, status: 'REVOKED' });
      const batch = await generateActivationCodesBatch({
        actorUserId: params.actorUserId,
        planId: code.planId,
        tierType: code.tierType,
        durationDays: code.durationDays,
        count: 1,
        maxUses: code.maxUses,
        maxDevices: code.maxDevices,
        allowReactivation: code.allowReactivation,
        boundUserId: code.boundUserId,
        expiresAt: code.expiresAt,
        notes: `بديل للكود ${code.codePrefix}`,
      });
      if (!batch.ok || !batch.created?.[0]) {
        return { ok: false, error: batch.error || 'تعذر إعادة توليد الكود' };
      }
      return { ok: true, regenerated: batch.created[0] };
    }

    let next: ActivationCodeRecord = { ...code };
    if (params.action === 'revoke') next.status = 'REVOKED';
    if (params.action === 'suspend') next.status = 'SUSPENDED';
    if (params.action === 'activate') next.status = code.usesCount > 0 ? 'ACTIVE' : 'UNUSED';
    if (params.action === 'extend') {
      const days = Math.max(1, Math.min(3650, Math.round(Number(params.extraDays) || 30)));
      next.durationDays = code.durationDays + days;
      if (code.expiresAt) {
        const base = Math.max(Date.now(), new Date(code.expiresAt).getTime());
        next.expiresAt = new Date(base + days * 86_400_000).toISOString();
      }
    }

    await platformRepo.saveCode(next);
    await platformRepo.appendAuditLog({
      actorUserId: params.actorUserId,
      actorRole: 'admin',
      action: `ADMIN_CODE_${params.action.toUpperCase()}`,
      targetType: 'activation_code',
      targetId: code.id,
      outcome: 'SUCCESS',
      reason: `تحديث كود ${code.codePrefix} (${params.action})`,
    });
    return { ok: true, code: next };
  },

  async recordManualPayment(params: {
    actorUserId: string;
    userId: string;
    planId?: string | null;
    amountUsd: number;
    paymentType: PaymentType;
    paymentSource: string;
    transactionRef?: string | null;
    notes?: string | null;
  }) {
    const cleanUserId = String(params.userId || '').trim();
    if (!cleanUserId) {
      throw new Error('معرّف المستخدم مطلوب لتسجيل الدفعة');
    }
    const validPaymentTypes: PaymentType[] = ['Paid', 'Free', 'Promotional', 'Comped', 'Pending', 'Refunded'];
    if (!validPaymentTypes.includes(params.paymentType)) {
      throw new Error('نوع العملية المالية غير صالح');
    }
    const rawAmount = Number(params.amountUsd);
    if (!Number.isFinite(rawAmount) || rawAmount < 0) {
      throw new Error('المبلغ المالي غير صالح');
    }
    const cleanAmount =
      params.paymentType === 'Free' || params.paymentType === 'Promotional' || params.paymentType === 'Comped'
        ? 0
        : rawAmount;

    const status: PaymentRecord['status'] =
      params.paymentType === 'Refunded'
        ? 'Refunded'
        : params.paymentType === 'Pending'
          ? 'Pending'
          : 'Paid';

    const rec: PaymentRecord = {
      id: `pay-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      userId: cleanUserId,
      planId: params.planId ?? null,
      amountUsd: cleanAmount,
      currency: 'USD',
      paymentSource: params.paymentSource || 'manual_admin',
      paymentType: params.paymentType,
      transactionRef: params.transactionRef ?? null,
      status,
      notes: params.notes ?? null,
      recordedBy: params.actorUserId,
      createdAt: new Date().toISOString(),
    };
    await platformRepo.savePayment(rec);
    await platformRepo.appendAuditLog({
      actorUserId: params.actorUserId,
      actorRole: 'admin',
      action: 'ADMIN_PAYMENT_RECORDED',
      targetType: 'payment',
      targetId: rec.id,
      outcome: 'SUCCESS',
      reason: `تسجيل سجل مالي (${rec.paymentType}: $${rec.amountUsd}) للمستخدم ${rec.userId}`,
    });
    return rec;
  },
};
