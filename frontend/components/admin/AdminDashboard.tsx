'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BarChart2,
  Bot,
  CheckCircle2,
  Copy,
  CreditCard,
  Download,
  ExternalLink,
  KeyRound,
  Languages,
  Layers,
  Lock,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  Send,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type {
  ActivationCodeRecord,
  AuditLogEntry,
  CodeTierType,
  ExchangeId,
  PaymentRecord,
  PaymentType,
  PublicTelegramActivationConfig,
  SubscriptionPlan,
  TelegramActivationConfig,
} from '@/shared/cx-engine/types';
import { downloadCsv } from '@/frontend/client/export';
import { fmtDt } from '@/frontend/client/formatters';
import NeonModal from '../NeonModal';

function AdminBrandLockup({ sub = 'ADMIN CONSOLE' }: { sub?: string }) {
  return (
    <div className="cx-brand-lockup" style={{ justifyContent: 'flex-start' }}>
      <svg width="30" height="30" viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id="cx-adm-c" x1="0" y1="0" x2="40" y2="40">
            <stop offset="0%" stopColor="#00e5ff" />
            <stop offset="100%" stopColor="#0088ff" />
          </linearGradient>
          <linearGradient id="cx-adm-g" x1="40" y1="0" x2="0" y2="40">
            <stop offset="0%" stopColor="#ffd700" />
            <stop offset="100%" stopColor="#ff8c00" />
          </linearGradient>
        </defs>
        <path
          d="M7 9L20 20L7 31"
          stroke="url(#cx-adm-c)"
          strokeWidth="5.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M33 9L20 20L33 31"
          stroke="url(#cx-adm-g)"
          strokeWidth="5.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <div className="cx-brand-text">
        <div className="brand" style={{ fontSize: 16 }}>
          CIPHER <span className="x-gold">X</span> PRO
        </div>
        <div className="cx-brand-sub">{sub}</div>
      </div>
    </div>
  );
}

type AdminSection = 'overview' | 'users' | 'plans' | 'codes' | 'telegram' | 'analytics' | 'finance' | 'audit' | 'security';

interface GeneratedCodeItem {
  id: string;
  rawCode: string;
  codePrefix: string;
  planCode: string;
  tierType: string;
  durationDays: number;
  maxUses: number;
  maxDevices: number;
}

const DEFAULT_TG_FORM: TelegramActivationConfig = {
  enabled: false,
  botUsername: '',
  botUrl: '',
  startParam: 'activate',
  buttonLabelEn: 'Get Activation Code via Telegram Bot',
  buttonLabelAr: 'الحصول على كود التفعيل عبر بوت تيليجرام',
  helperTextEn: 'Open our official Telegram bot to request or purchase an activation key.',
  helperTextAr: 'افتح بوت تيليجرام الرسمي لطلب أو شراء كود التفعيل.',
  supportHandle: '',
  updatedAt: '',
  updatedBy: null,
};

function getSafeTelegramPreviewHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const h = u.hostname.toLowerCase();
    if (u.protocol === 'https:' && (h === 't.me' || h === 'www.t.me' || h === 'telegram.me')) {
      return u.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export default function AdminDashboard() {
  const [lang, setLang] = useState<'ar' | 'en'>('en');
  const isEn = lang === 'en';

  const [checkingAuth, setCheckingAuth] = useState(true);
  const [setupRequired, setSetupRequired] = useState(false);
  const [envControlled, setEnvControlled] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [adminUserId, setAdminUserId] = useState<string | null>(null);
  const [adminToken, setAdminToken] = useState<string | null>(null);

  const [passcode, setPasscode] = useState('');
  const [passcodeConfirm, setPasscodeConfirm] = useState('');
  const [bootstrapToken, setBootstrapToken] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // Admin password change
  const [currentPassInput, setCurrentPassInput] = useState('');
  const [newPassInput, setNewPassInput] = useState('');
  const [newPassConfirmInput, setNewPassConfirmInput] = useState('');

  const [section, setSection] = useState<AdminSection>('overview');
  const [busy, setBusy] = useState(false);
  const [bannerMsg, setBannerMsg] = useState<{ text: string; kind: 'ok' | 'err' } | null>(null);

  const [overview, setOverview] = useState<any>(null);
  const [users, setUsers] = useState<any[]>([]);
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [codes, setCodes] = useState<ActivationCodeRecord[]>([]);
  const [payments, setPayments] = useState<PaymentRecord[]>([]);
  const [financeSummary, setFinanceSummary] = useState<any>(null);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);

  // Users filter & deep details
  const [userSearch, setUserSearch] = useState('');
  const [userStatusFilter, setUserStatusFilter] = useState<'all' | 'active' | 'suspended' | 'banned'>('all');
  const [userPlanFilter, setUserPlanFilter] = useState<string>('ALL');
  const [userSort, setUserSort] = useState<'newest' | 'status' | 'mode'>('newest');
  const [selectedUserDetail, setSelectedUserDetail] = useState<any>(null);
  const [extendDaysInput, setExtendDaysInput] = useState('30');
  const [changePlanInput, setChangePlanInput] = useState('');

  // Plan editor
  const DEFAULT_PLAN_FORM: Partial<SubscriptionPlan> = {
    code: '',
    name: '',
    nameAr: '',
    priceUsd: 49,
    durationDays: 30,
    maxDevices: 2,
    maxStrategies: 4,
    allowPaper: true,
    allowLive: true,
    allowAutoTrade: true,
    allowEarlyEntry: true,
    allowAnalytics: true,
    allowNotifications: true,
    allowedExchanges: ['binance', 'mexc'],
    isActive: true,
  };
  const [planForm, setPlanForm] = useState<Partial<SubscriptionPlan>>(DEFAULT_PLAN_FORM);

  // Activation codes generator & filters
  const [codeGenForm, setCodeGenForm] = useState({
    planId: '',
    tierType: 'paid' as CodeTierType,
    durationDays: 30,
    count: 1,
    maxUses: 1,
    maxDevices: 2,
    allowReactivation: false,
    boundUserId: '',
    expiresAt: '',
    notes: '',
    prefix: 'CXP',
  });
  const [generatedOnce, setGeneratedOnce] = useState<GeneratedCodeItem[]>([]);
  const [codeSearch, setCodeSearch] = useState('');
  const [codeStatusFilter, setCodeStatusFilter] = useState<string>('ALL');

  // Finance form
  const [paymentForm, setPaymentForm] = useState({
    userId: '',
    planId: '',
    amountUsd: 49,
    paymentType: 'Paid' as PaymentType,
    paymentSource: 'manual_admin',
    transactionRef: '',
    notes: '',
  });

  // Audit filter
  const [auditUserFilter, setAuditUserFilter] = useState('');
  const [auditActionFilter, setAuditActionFilter] = useState('');

  // Telegram Activation Bot settings
  const [tgForm, setTgForm] = useState<TelegramActivationConfig>(DEFAULT_TG_FORM);
  const [tgResolvedUrl, setTgResolvedUrl] = useState<string | null>(null);

  const notify = useCallback((text: string, kind: 'ok' | 'err' = 'ok') => {
    setBannerMsg({ text, kind });
    setTimeout(() => setBannerMsg((cur) => (cur?.text === text ? null : cur)), 6500);
  }, []);

  const adminFetch = useCallback(
    async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers || {});
      if (adminToken) headers.set('x-admin-token', adminToken);
      if (init?.body && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      return fetch(url, { ...init, headers, cache: 'no-store' });
    },
    [adminToken]
  );

  const checkAuth = useCallback(async () => {
    setCheckingAuth(true);
    try {
      const res = await adminFetch('/api/admin/auth');
      const json = await res.json();
      setSetupRequired(Boolean(json.setupRequired));
      setEnvControlled(Boolean(json.envControlled));
      setAuthenticated(Boolean(json.authenticated));
      setAdminUserId(json.userId || null);
    } catch {
      setAuthenticated(false);
    } finally {
      setCheckingAuth(false);
    }
  }, [adminFetch]);

  const loadAllAdminData = useCallback(async () => {
    setBusy(true);
    try {
      const [ovRes, usRes, plRes, cdRes, fnRes, auRes] = await Promise.all([
        adminFetch('/api/admin/overview'),
        adminFetch('/api/admin/users'),
        adminFetch('/api/admin/plans'),
        adminFetch('/api/admin/codes'),
        adminFetch('/api/admin/finance'),
        adminFetch('/api/admin/audit'),
      ]);
      const [ov, us, pl, cd, fn, au] = await Promise.all([
        ovRes.json(),
        usRes.json(),
        plRes.json(),
        cdRes.json(),
        fnRes.json(),
        auRes.json(),
      ]);
      if (ov.ok) {
        setOverview(ov);
        if (ov.telegramActivation) {
          const tg: PublicTelegramActivationConfig = ov.telegramActivation;
          setTgForm({
            enabled: Boolean(tg.enabled),
            botUsername: tg.botUsername || '',
            botUrl: tg.botUrl || '',
            startParam: tg.startParam || '',
            buttonLabelEn: tg.buttonLabelEn || DEFAULT_TG_FORM.buttonLabelEn,
            buttonLabelAr: tg.buttonLabelAr || DEFAULT_TG_FORM.buttonLabelAr,
            helperTextEn: tg.helperTextEn || DEFAULT_TG_FORM.helperTextEn,
            helperTextAr: tg.helperTextAr || DEFAULT_TG_FORM.helperTextAr,
            supportHandle: tg.supportHandle || '',
            updatedAt: tg.updatedAt || '',
            updatedBy: tg.updatedBy || null,
          });
          setTgResolvedUrl(tg.resolvedUrl || null);
        }
      }
      if (us.ok) setUsers(us.users || []);
      if (pl.ok) {
        setPlans(pl.plans || []);
        if (pl.plans?.length) {
          setCodeGenForm((prev) => (prev.planId ? prev : { ...prev, planId: pl.plans[0].id }));
        }
      }
      if (cd.ok) setCodes(cd.codes || []);
      if (fn.ok) {
        setPayments(fn.payments || []);
        setFinanceSummary(fn.summary || null);
      }
      if (au.ok) setAuditLogs(au.logs || []);
    } catch {
      notify(isEn ? 'Failed to refresh admin data' : 'تعذر تحديث بيانات الإدارة', 'err');
    } finally {
      setBusy(false);
    }
  }, [adminFetch, isEn, notify]);

  useEffect(() => {
    const id = setTimeout(() => {
      checkAuth();
    }, 0);
    return () => clearTimeout(id);
  }, [checkAuth]);

  useEffect(() => {
    if (!authenticated) return;
    const id = setTimeout(() => {
      loadAllAdminData();
    }, 0);
    return () => clearTimeout(id);
  }, [authenticated, loadAllAdminData]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    if (setupRequired && passcode !== passcodeConfirm) {
      setAuthError(isEn ? 'Passcodes do not match.' : 'كلمتا المرور غير متطابقتين.');
      return;
    }
    if (passcode.trim().length < 8) {
      setAuthError(isEn ? 'Enter at least 8 characters.' : 'أدخل كلمة مرور لا تقل عن 8 أحرف.');
      return;
    }
    if (setupRequired && bootstrapToken.trim().length < 8) {
      setAuthError(
        isEn
          ? 'Enter the server bootstrap token (ADMIN_BOOTSTRAP_TOKEN or .data/admin-bootstrap.token).'
          : 'أدخل رمز التهيئة الأولي من الخادم (ADMIN_BOOTSTRAP_TOKEN أو .data/admin-bootstrap.token).'
      );
      return;
    }
    setAuthBusy(true);
    try {
      const res = await fetch('/api/admin/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: setupRequired ? 'claim_setup' : 'login',
          passcode: passcode.trim(),
          bootstrapToken: setupRequired ? bootstrapToken.trim() : undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        setAuthError(json.error || (isEn ? 'Authentication failed' : 'فشل التحقق من رمز الإدارة'));
        return;
      }
      setAdminToken(json.adminToken || null);
      setAdminUserId(json.userId || null);
      setSetupRequired(false);
      setAuthenticated(true);
      setPasscode('');
      setPasscodeConfirm('');
      setBootstrapToken('');
    } catch {
      setAuthError(isEn ? 'Network error' : 'تعذر الاتصال بالخادم');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async () => {
    await adminFetch('/api/admin/auth', {
      method: 'POST',
      body: JSON.stringify({ action: 'logout' }),
    }).catch(() => undefined);
    setAdminToken(null);
    setSelectedUserDetail(null);
    setOverview(null);
    setUsers([]);
    setCodes([]);
    setPayments([]);
    setAuditLogs([]);
    setGeneratedOnce([]);
    setAuthenticated(false);
  };

  const openUserDetail = async (userId: string) => {
    setBusy(true);
    try {
      const res = await adminFetch(`/api/admin/users?userId=${encodeURIComponent(userId)}`);
      const json = await res.json();
      if (res.ok && json.ok) {
        setSelectedUserDetail(json.details);
        setChangePlanInput(json.details?.subscriptions?.[0]?.planId || plans[0]?.id || '');
      } else {
        notify(json.error || (isEn ? 'Failed to load user details' : 'تعذر جلب تفاصيل المستخدم'), 'err');
      }
    } catch {
      notify(isEn ? 'Network error loading user details' : 'تعذر الاتصال بالخادم لجلب تفاصيل المستخدم', 'err');
    } finally {
      setBusy(false);
    }
  };

  const handleUserAction = async (
    targetUserId: string,
    action: 'suspend' | 'activate' | 'ban' | 'extend_subscription' | 'change_plan' | 'revoke_sessions',
    extra?: { days?: number; planId?: string }
  ) => {
    setBusy(true);
    try {
      const res = await adminFetch('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({ targetUserId, action, ...extra }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        notify(json.error || 'فشل تنفيذ الإجراء', 'err');
        return;
      }
      if (Array.isArray(json.users)) setUsers(json.users);
      notify(isEn ? 'User updated cleanly' : 'تم تحديث حالة المستخدم ✔');
      if (selectedUserDetail?.profile?.userId === targetUserId) {
        await openUserDetail(targetUserId);
      }
      await loadAllAdminData();
    } finally {
      setBusy(false);
    }
  };

  const handleChangePasscode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassInput.trim().length < 8) {
      notify(isEn ? 'New passcode must be at least 8 characters' : 'كلمة المرور الجديدة يجب أن لا تقل عن 8 أحرف', 'err');
      return;
    }
    if (newPassInput !== newPassConfirmInput) {
      notify(isEn ? 'New passcodes do not match' : 'كلمتا المرور الجديدتان غير متطابقتين', 'err');
      return;
    }
    setBusy(true);
    try {
      const res = await adminFetch('/api/admin/auth', {
        method: 'POST',
        body: JSON.stringify({
          action: 'change_passcode',
          currentPasscode: currentPassInput.trim(),
          newPasscode: newPassInput.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        notify(json.error || 'تعذر تغيير كلمة المرور', 'err');
        return;
      }
      if (json.adminToken) setAdminToken(json.adminToken);
      setCurrentPassInput('');
      setNewPassInput('');
      setNewPassConfirmInput('');
      notify(isEn ? 'Admin passcode rotated successfully' : 'تم تغيير كلمة مرور الإدارة بنجاح ✔');
    } finally {
      setBusy(false);
    }
  };

  const handleSavePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!planForm.code || !planForm.name) {
      notify(isEn ? 'Code and Name are required' : 'يرجى إدخال رمز الباقة واسمها', 'err');
      return;
    }
    setBusy(true);
    try {
      const res = await adminFetch('/api/admin/plans', {
        method: 'POST',
        body: JSON.stringify({ plan: planForm }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        notify(json.error || 'تعذر حفظ الباقة', 'err');
        return;
      }
      if (Array.isArray(json.plans)) setPlans(json.plans);
      notify(isEn ? 'Plan saved' : 'تم حفظ الباقة بنجاح ✔');
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateCodes = async (e: React.FormEvent) => {
    e.preventDefault();
    const chosenPlanId = codeGenForm.planId || plans[0]?.id || '';
    if (!chosenPlanId) {
      notify(isEn ? 'Select a plan first' : 'يرجى اختيار باقة أولاً', 'err');
      return;
    }
    setBusy(true);
    try {
      const res = await adminFetch('/api/admin/codes', {
        method: 'POST',
        body: JSON.stringify({
          action: 'generate_batch',
          ...codeGenForm,
          planId: chosenPlanId,
          boundUserId: codeGenForm.boundUserId.trim() || null,
          expiresAt: codeGenForm.expiresAt || null,
          notes: codeGenForm.notes.trim() || null,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        notify(json.error || 'تعذر توليد الأكواد', 'err');
        return;
      }
      setGeneratedOnce(json.generated || []);
      if (Array.isArray(json.codes)) setCodes(json.codes);
      notify(
        isEn
          ? `Generated ${json.generated?.length || 0} activation code(s)`
          : `تم توليد ${json.generated?.length || 0} كود تفعيل (احفظها الآن لأنها لن تظهر مجدداً) ✔`
      );
    } finally {
      setBusy(false);
    }
  };

  const handleManageCode = async (
    codeId: string,
    action: 'revoke' | 'suspend' | 'activate' | 'extend' | 'regenerate' | 'delete',
    extraDays?: number
  ) => {
    setBusy(true);
    try {
      const res = await adminFetch('/api/admin/codes', {
        method: 'POST',
        body: JSON.stringify({ action, codeId, extraDays }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        notify(json.error || 'تعذر تعديل الكود', 'err');
        return;
      }
      if (Array.isArray(json.codes)) setCodes(json.codes);
      const regenRaw = json.rawCode || json.regenerated?.rawCode;
      const regenRec = json.code || json.regenerated?.record;
      if (regenRaw && regenRec) {
        setGeneratedOnce([
          {
            id: regenRec.id,
            rawCode: regenRaw,
            codePrefix: regenRec.codePrefix,
            planCode: regenRec.planCode,
            tierType: regenRec.tierType,
            durationDays: regenRec.durationDays,
            maxUses: regenRec.maxUses,
            maxDevices: regenRec.maxDevices,
          },
        ]);
      }
      notify(isEn ? `Code ${action} done` : 'تم تحديث كود التفعيل ✔');
    } finally {
      setBusy(false);
    }
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!paymentForm.userId.trim()) {
      notify(isEn ? 'Target User ID is required' : 'يرجى تحديد معرّف المستخدم', 'err');
      return;
    }
    setBusy(true);
    try {
      const res = await adminFetch('/api/admin/finance', {
        method: 'POST',
        body: JSON.stringify({
          ...paymentForm,
          userId: paymentForm.userId.trim(),
          planId: paymentForm.planId || null,
          transactionRef: paymentForm.transactionRef.trim() || null,
          notes: paymentForm.notes.trim() || null,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        notify(json.error || 'تعذر تسجيل الدفعة', 'err');
        return;
      }
      if (Array.isArray(json.payments)) setPayments(json.payments);
      notify(isEn ? 'Payment recorded' : 'تم تسجيل العملية المالية الموثقة ✔');
      await loadAllAdminData();
    } finally {
      setBusy(false);
    }
  };

  const fetchFilteredAudit = async () => {
    setBusy(true);
    try {
      const qs = new URLSearchParams();
      if (auditUserFilter.trim()) qs.set('userId', auditUserFilter.trim());
      if (auditActionFilter.trim()) qs.set('action', auditActionFilter.trim());
      const res = await adminFetch(`/api/admin/audit?${qs.toString()}`);
      const json = await res.json();
      if (json.ok) setAuditLogs(json.logs || []);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveTelegramSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await adminFetch('/api/admin/settings', {
        method: 'POST',
        body: JSON.stringify({ telegramActivation: tgForm }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        notify(json.error || (isEn ? 'Failed to save Telegram bot settings' : 'تعذر حفظ إعدادات بوت تيليجرام'), 'err');
        return;
      }
      const tg: PublicTelegramActivationConfig = json.telegramActivation;
      setTgForm({
        enabled: Boolean(tg.enabled),
        botUsername: tg.botUsername || '',
        botUrl: tg.botUrl || '',
        startParam: tg.startParam || '',
        buttonLabelEn: tg.buttonLabelEn || DEFAULT_TG_FORM.buttonLabelEn,
        buttonLabelAr: tg.buttonLabelAr || DEFAULT_TG_FORM.buttonLabelAr,
        helperTextEn: tg.helperTextEn || DEFAULT_TG_FORM.helperTextEn,
        helperTextAr: tg.helperTextAr || DEFAULT_TG_FORM.helperTextAr,
        supportHandle: tg.supportHandle || '',
        updatedAt: tg.updatedAt || '',
        updatedBy: tg.updatedBy || null,
      });
      setTgResolvedUrl(tg.resolvedUrl || null);
      notify(isEn ? 'Telegram Activation Bot settings saved' : 'تم حفظ إعدادات بوت التفعيل بنجاح ✔');
    } finally {
      setBusy(false);
    }
  };

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    const list = users.filter((u) => {
      if (userStatusFilter !== 'all' && u.profile?.status !== userStatusFilter) return false;
      if (userPlanFilter !== 'ALL' && (u.plan?.id || 'NONE') !== userPlanFilter) return false;
      if (!q) return true;
      const hay = `${u.profile?.userId || ''} ${u.profile?.displayName || ''} ${u.profile?.email || ''}`.toLowerCase();
      return hay.includes(q);
    });
    return [...list].sort((a, b) => {
      if (userSort === 'status') {
        return String(a.profile?.status || '').localeCompare(String(b.profile?.status || ''));
      }
      if (userSort === 'mode') {
        return a.tradingMode === b.tradingMode ? 0 : a.tradingMode === 'LIVE' ? -1 : 1;
      }
      return String(b.profile?.createdAt || '').localeCompare(String(a.profile?.createdAt || ''));
    });
  }, [userPlanFilter, userSearch, userSort, userStatusFilter, users]);

  const filteredCodes = useMemo(() => {
    const q = codeSearch.trim().toLowerCase();
    return codes.filter((c) => {
      if (codeStatusFilter !== 'ALL' && c.status !== codeStatusFilter) return false;
      if (!q) return true;
      return `${c.codePrefix} ${c.planCode} ${c.tierType} ${c.notes || ''}`.toLowerCase().includes(q);
    });
  }, [codeSearch, codeStatusFilter, codes]);

  if (checkingAuth) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6">
        <div className="card cx-card-cyan" style={{ maxWidth: 420, width: '100%', textAlign: 'center', padding: 26 }}>
          <div className="row" style={{ justifyContent: 'center', marginBottom: 12 }}>
            <AdminBrandLockup sub="ADMIN CONSOLE" />
          </div>
          <div className="mut">{isEn ? 'Verifying admin session...' : 'جارٍ التحقق من صلاحيات لوحة الإدارة...'}</div>
        </div>
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div
        dir={isEn ? 'ltr' : 'rtl'}
        className="min-h-screen flex items-center justify-center p-4"
        style={{
          background:
            'radial-gradient(900px 500px at 80% 0%, rgba(255, 215, 0, 0.12), transparent 60%), radial-gradient(760px 460px at 12% 85%, rgba(0, 229, 255, 0.10), transparent 60%), var(--bg-void)',
        }}
      >
        <div className="card cx-card-gold w-full max-w-md" style={{ padding: 24 }}>
          <div className="row sb" style={{ marginBottom: 16 }}>
            <AdminBrandLockup sub="CENTRAL ADMIN" />
            <div className="row" style={{ gap: 6 }}>
              <button type="button" className="btn sm" onClick={() => setLang(isEn ? 'ar' : 'en')}>
                <Languages size={13} />
                <span>{isEn ? 'AR' : 'EN'}</span>
              </button>
            </div>
          </div>

          <div className="row" style={{ gap: 10, marginBottom: 14 }}>
            <div className="cx-modal-icon cx-modal-icon-gold">
              {setupRequired ? <ShieldCheck size={20} /> : <Lock size={20} />}
            </div>
            <div>
              <h1 style={{ fontSize: 16, fontWeight: 700, margin: 0 }}>
                {setupRequired
                  ? isEn
                    ? 'Initialize Primary Admin Access'
                    : 'تهيئة حساب المشرف الأول'
                  : isEn
                    ? 'Central Admin Console Login'
                    : 'دخول لوحة الإدارة المركزية'}
              </h1>
              <p className="hint" style={{ margin: 0 }}>
                {setupRequired
                  ? isEn
                    ? 'Set a secure administrator password for first-time ownership setup.'
                    : 'قم بتعيين كلمة مرور قوية للمشرف الأول (يتم حفظها مشفّرة باستخدام scrypt).'
                  : isEn
                    ? 'Protected by server-side RBAC, HttpOnly cookies, and audit logging.'
                    : 'دخول محمي بصلاحيات المشرف وسجل تدقيق أمني كامل.'}
              </p>
            </div>
          </div>

          <form onSubmit={handleAuthSubmit}>
            <label className="f">{isEn ? 'Admin Password' : 'كلمة مرور الإدارة'}</label>
            <input
              type="password"
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              placeholder={isEn ? 'Minimum 8 characters' : '8 أحرف على الأقل'}
              autoFocus
            />
            {setupRequired && (
              <>
                <label className="f">{isEn ? 'Confirm Admin Password' : 'تأكيد كلمة مرور الإدارة'}</label>
                <input
                  type="password"
                  value={passcodeConfirm}
                  onChange={(e) => setPasscodeConfirm(e.target.value)}
                  placeholder={isEn ? 'Repeat password' : 'أعد كتابة كلمة المرور'}
                />
                <label className="f">{isEn ? 'Server Bootstrap Token' : 'رمز التهيئة الأولي (Bootstrap Token)'}</label>
                <input
                  type="password"
                  value={bootstrapToken}
                  onChange={(e) => setBootstrapToken(e.target.value)}
                  placeholder={
                    isEn
                      ? 'From ADMIN_BOOTSTRAP_TOKEN or .data/admin-bootstrap.token'
                      : 'من متغير ADMIN_BOOTSTRAP_TOKEN أو ملف .data/admin-bootstrap.token'
                  }
                />
              </>
            )}
            {authError && (
              <div
                className="warn"
                style={{
                  marginTop: 10,
                  borderColor: 'rgba(255,45,85,0.5)',
                  color: '#ff9eb0',
                  background: 'rgba(255,45,85,0.08)',
                }}
              >
                {authError}
              </div>
            )}
            <button type="submit" disabled={authBusy} className="btn pri" style={{ width: '100%', marginTop: 14 }}>
              <ShieldCheck size={15} />
              <span>
                {authBusy
                  ? isEn
                    ? 'Authenticating...'
                    : 'جارٍ التحقق...'
                  : setupRequired
                    ? isEn
                      ? 'Create Admin & Enter Console'
                      : 'حفظ المشرف ودخول لوحة الإدارة'
                    : isEn
                      ? 'Sign In to Admin Console'
                      : 'تسجيل الدخول للوحة الإدارة'}
              </span>
            </button>
          </form>
        </div>
      </div>
    );
  }

  const navDefs: { id: AdminSection; labelAr: string; labelEn: string; icon: React.ReactNode }[] = [
    { id: 'overview', labelAr: 'النظرة العامة والمراقبة', labelEn: 'Overview & Monitoring', icon: <Activity size={16} /> },
    { id: 'users', labelAr: 'المستخدمون', labelEn: 'Users', icon: <Users size={16} /> },
    { id: 'plans', labelAr: 'الباقات والاشتراكات', labelEn: 'Plans', icon: <Layers size={16} /> },
    { id: 'codes', labelAr: 'أكواد التفعيل', labelEn: 'Activation Codes', icon: <KeyRound size={16} /> },
    { id: 'telegram', labelAr: 'بوت التفعيل (تيليجرام)', labelEn: 'Telegram Bot', icon: <Bot size={16} /> },
    { id: 'analytics', labelAr: 'التحليلات', labelEn: 'Analytics', icon: <BarChart2 size={16} /> },
    { id: 'finance', labelAr: 'المالية والإيرادات', labelEn: 'Verified Finance', icon: <CreditCard size={16} /> },
    { id: 'audit', labelAr: 'سجل التدقيق الأمني', labelEn: 'Audit Logs', icon: <ShieldAlert size={16} /> },
    { id: 'security', labelAr: 'أمان الإدارة', labelEn: 'Admin Security', icon: <Lock size={16} /> },
  ];

  const kpis = overview?.kpis || {};
  const monitoring = overview?.monitoring || {};
  const analytics = overview?.analytics || {};
  const liveTelegramPreviewHref = getSafeTelegramPreviewHref(
    tgResolvedUrl ||
      (tgForm.botUrl
        ? tgForm.botUrl
        : tgForm.botUsername
          ? `https://t.me/${tgForm.botUsername.replace(/^@+/, '')}${tgForm.startParam ? `?start=${encodeURIComponent(tgForm.startParam)}` : ''}`
          : null)
  );

  return (
    <div dir={isEn ? 'ltr' : 'rtl'} className="min-h-screen" style={{ color: 'var(--tx)' }}>
      {/* Top Bar */}
      <header className="top" style={{ margin: 0, paddingInline: 16 }}>
        <div className="row sb wrap" style={{ maxWidth: 1440, margin: '0 auto', gap: 10 }}>
          <div className="row" style={{ gap: 10 }}>
            <AdminBrandLockup sub="ADMIN CONSOLE" />
            <span className="b b-open">{adminUserId || 'admin'}</span>
          </div>
          <div className="row wrap" style={{ gap: 6 }}>
            <button type="button" className="btn sm" onClick={loadAllAdminData} disabled={busy}>
              <RefreshCw size={13} />
              <span>{isEn ? 'Refresh' : 'تحديث'}</span>
            </button>
            <button type="button" className="btn sm" onClick={() => setLang(isEn ? 'ar' : 'en')}>
              <Languages size={13} />
              <span>{isEn ? 'AR' : 'EN'}</span>
            </button>
            <button type="button" className="btn sm red" onClick={handleLogout}>
              <LogOut size={13} />
              <span>{isEn ? 'Logout' : 'خروج'}</span>
            </button>
          </div>
        </div>
      </header>

      {/* Mobile Nav */}
      <div className="lg:hidden" style={{ padding: '10px 14px 0', overflowX: 'auto' }}>
        <div className="chips" style={{ flexWrap: 'nowrap' }}>
          {navDefs.map((n) => (
            <button
              key={n.id}
              type="button"
              className={`chip ${section === n.id ? 'on' : ''}`}
              onClick={() => setSection(n.id)}
              style={{ whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 5 }}
            >
              {n.icon}
              <span>{isEn ? n.labelEn : n.labelAr}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex" style={{ maxWidth: 1440, margin: '0 auto', padding: 14, gap: 16, minWidth: 0 }}>
        {/* Desktop Sidebar */}
        <aside
          className="hidden lg:flex flex-col"
          style={{
            width: 265,
            flexShrink: 0,
            gap: 10,
            position: 'sticky',
            top: 74,
            alignSelf: 'flex-start',
          }}
        >
          <div className="card cx-card-cyan" style={{ padding: 10, marginBottom: 0 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {navDefs.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => setSection(n.id)}
                  className={`cx-drawer-item ${section === n.id ? 'on' : ''}`}
                  style={{ justifyContent: 'flex-start', gap: 9 }}
                >
                  {n.icon}
                  <span>{isEn ? n.labelEn : n.labelAr}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="card cx-card-green" style={{ fontSize: 11.5, marginBottom: 0 }}>
            <div className="row" style={{ gap: 6, marginBottom: 4 }}>
              <ShieldCheck size={14} color="var(--green)" />
              <strong>{isEn ? 'RBAC Enforced' : 'حماية مشرف نشطة'}</strong>
            </div>
            <div className="mut">
              {isEn
                ? 'Live exchange balances are read-only snapshots. Promo/free codes never generate revenue.'
                : 'أرصدة المنصات الحقيقية للقراءة فقط ولا يمكن تعديلها، والأكواد المجانية لا تُحسب كإيراد.'}
            </div>
          </div>
        </aside>

        {/* Main Panel */}
        <main style={{ flex: 1, minWidth: 0 }}>
          {bannerMsg && (
            <div
              className="warn"
              style={{
                marginBottom: 12,
                borderColor: bannerMsg.kind === 'err' ? 'rgba(255,45,85,0.5)' : 'rgba(0,255,136,0.45)',
                color: bannerMsg.kind === 'err' ? '#ff9eb0' : 'var(--green)',
                background: bannerMsg.kind === 'err' ? 'rgba(255,45,85,0.08)' : 'rgba(0,255,136,0.08)',
              }}
            >
              {bannerMsg.text}
            </div>
          )}

          {/* 1. OVERVIEW & SYSTEM MONITORING */}
          {section === 'overview' && (
            <>
              <div className="card cx-card-cyan">
                <div className="row" style={{ marginBottom: 12 }}>
                  <Activity size={17} color="var(--cyan)" />
                  <h2 style={{ fontSize: 15, margin: 0, fontWeight: 700 }}>
                    {isEn ? 'Platform Overview & KPIs' : 'النظرة العامة ومؤشرات المنصة الحقيقية'}
                  </h2>
                </div>
                <div className="grid g4" style={{ gap: 8 }}>
                  <div className="tile">
                    <div className="l">{isEn ? 'Total Users' : 'إجمالي المستخدمين'}</div>
                    <div className="v">{kpis.totalUsers ?? 0}</div>
                    <div className="mut">
                      {isEn ? `Active: ${kpis.activeUsers ?? 0}` : `نشط: ${kpis.activeUsers ?? 0} · معلق: ${kpis.suspendedUsers ?? 0}`}
                    </div>
                  </div>
                  <div className="tile">
                    <div className="l">{isEn ? 'Active Subscriptions' : 'الاشتراكات النشطة'}</div>
                    <div className="v pos">{kpis.activeSubscriptions ?? 0}</div>
                    <div className="mut">{isEn ? `Expired: ${kpis.expiredSubscriptions ?? 0}` : `منتهية: ${kpis.expiredSubscriptions ?? 0}`}</div>
                  </div>
                  <div className="tile">
                    <div className="l">{isEn ? 'Live vs Paper Users' : 'مستخدمو LIVE مقابل PAPER'}</div>
                    <div className="v">
                      <span className="neg">{kpis.liveEnabledUsers ?? 0}</span> / {kpis.paperUsers ?? 0}
                    </div>
                    <div className="mut">
                      {isEn ? `Open Live Pos: ${kpis.openLivePositions ?? 0}` : `مراكز حقيقية مفتوحة: ${kpis.openLivePositions ?? 0}`}
                    </div>
                  </div>
                  <div className="tile">
                    <div className="l">{isEn ? 'Connected Exchanges' : 'المنصات المربوطة'}</div>
                    <div className="v">{kpis.connectedExchanges ?? 0}</div>
                    <div className="mut">
                      Binance {kpis.binanceConnected ?? 0} · MEXC {kpis.mexcConnected ?? 0} · Err {kpis.exchangeErrors ?? 0}
                    </div>
                  </div>
                  <div className="tile">
                    <div className="l">{isEn ? 'Verified Revenue (Month)' : 'الإيراد الموثق (الشهر)'}</div>
                    <div className="v pos">${Number(kpis.revenueMonthUsd || 0).toFixed(2)}</div>
                    <div className="mut">
                      {isEn ? `Today: $${Number(kpis.revenueTodayUsd || 0).toFixed(2)}` : `اليوم: $${Number(kpis.revenueTodayUsd || 0).toFixed(2)}`}
                    </div>
                  </div>
                  <div className="tile">
                    <div className="l">{isEn ? 'Verified Revenue (All-Time)' : 'إجمالي الإيراد الموثق'}</div>
                    <div className="v">${Number(kpis.revenueAllTimeUsd || 0).toFixed(2)}</div>
                    <div className="mut">
                      {isEn ? `Refunded: $${Number(kpis.refundedUsd || 0).toFixed(2)}` : `المسترد: $${Number(kpis.refundedUsd || 0).toFixed(2)}`}
                    </div>
                  </div>
                  <div className="tile">
                    <div className="l">{isEn ? 'Activation Codes' : 'أكواد التفعيل'}</div>
                    <div className="v">{kpis.totalCodes ?? 0}</div>
                    <div className="mut">
                      {isEn ? `Unused ${kpis.unusedCodes ?? 0} · Active ${kpis.activeCodes ?? 0}` : `غير مستخدم ${kpis.unusedCodes ?? 0} · نشط ${kpis.activeCodes ?? 0}`}
                    </div>
                  </div>
                  <div className="tile">
                    <div className="l">{isEn ? 'Live Orders Health' : 'أوامر التداول الحقيقي'}</div>
                    <div className="v">{kpis.totalLiveOrders ?? 0}</div>
                    <div className="mut">
                      {isEn ? `Filled ${kpis.filledLiveOrders ?? 0} · Rejected ${kpis.rejectedLiveOrders ?? 0}` : `منفذ ${kpis.filledLiveOrders ?? 0} · مرفوض ${kpis.rejectedLiveOrders ?? 0}`}
                    </div>
                  </div>
                </div>
              </div>

              {/* Strict Paper vs Live Trading Separation Panel */}
              <div className="grid g2" style={{ gap: 12 }}>
                <div className="card cx-card-cyan">
                  <div className="row sb wrap" style={{ marginBottom: 10 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <Shield size={16} color="var(--cyan)" />
                      <h3 style={{ margin: 0, fontSize: 14 }}>
                        {isEn ? 'Paper Trading (Simulation)' : 'التداول التجريبي (PAPER)'}
                      </h3>
                    </div>
                    <span className="b b-open">PAPER</span>
                  </div>
                  <div className="grid g2" style={{ gap: 8 }}>
                    <div className="tile">
                      <div className="l">{isEn ? 'Paper Equity / Locked' : 'إجمالي أرصدة PAPER'}</div>
                      <div className="v num">${Number(kpis.paper?.totalBalanceUsdt || 0).toFixed(2)}</div>
                      <div className="mut num">
                        {isEn ? 'Locked Margin' : 'هامش محجوز'}: ${Number(kpis.paper?.lockedMarginUsdt || 0).toFixed(2)}
                      </div>
                    </div>
                    <div className="tile">
                      <div className="l">{isEn ? 'Paper Realized PnL' : 'صافي ربح PAPER'}</div>
                      <div className={`v num ${Number(kpis.paper?.realizedPnlUsdt || 0) >= 0 ? 'pos' : 'neg'}`}>
                        {Number(kpis.paper?.realizedPnlUsdt || 0) >= 0 ? '+' : ''}
                        ${Number(kpis.paper?.realizedPnlUsdt || 0).toFixed(2)}
                      </div>
                      <div className="mut num">
                        WR {Number(kpis.paper?.winRate || 0).toFixed(1)}% · PF {Number(kpis.paper?.profitFactor || 0).toFixed(2)}
                      </div>
                    </div>
                    <div className="tile">
                      <div className="l">{isEn ? 'Open / Pending' : 'مفتوحة / معلقة'}</div>
                      <div className="v num">
                        {kpis.paper?.openTrades ?? 0} / {kpis.paper?.pendingTrades ?? 0}
                      </div>
                      <div className="mut num">
                        {isEn ? 'Closed' : 'مغلقة'}: {kpis.paper?.closedTrades ?? 0}
                      </div>
                    </div>
                    <div className="tile">
                      <div className="l">{isEn ? 'Auto-Trade Paper Users' : 'مستخدمو PAPER الآلي'}</div>
                      <div className="v num">{kpis.paper?.autoTradeUsers ?? 0}</div>
                      <div className="mut num">
                        {isEn ? 'Total Paper Users' : 'إجمالي المستخدمين'}: {kpis.paper?.users ?? 0}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="card cx-card-gold">
                  <div className="row sb wrap" style={{ marginBottom: 10 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <Activity size={16} color="var(--gold)" />
                      <h3 style={{ margin: 0, fontSize: 14 }}>
                        {isEn ? 'Live Trading (Real Exchange)' : 'التداول الحقيقي (LIVE)'}
                      </h3>
                    </div>
                    <span className="b b-short">LIVE</span>
                  </div>
                  <div className="grid g2" style={{ gap: 8 }}>
                    <div className="tile">
                      <div className="l">{isEn ? 'Live Snapshot Equity' : 'رصيد المنصات الحقيقي'}</div>
                      <div className="v num">${Number(kpis.live?.totalSnapshotEquityUsdt || 0).toFixed(2)}</div>
                      <div className="mut num">
                        {isEn ? 'Available' : 'المتاح'}: ${Number(kpis.live?.availableUsdt || 0).toFixed(2)}
                      </div>
                    </div>
                    <div className="tile">
                      <div className="l">{isEn ? 'Live Net Realized PnL' : 'صافي ربح LIVE المحقق'}</div>
                      <div className={`v num ${Number(kpis.live?.realizedPnlUsdt || 0) >= 0 ? 'pos' : 'neg'}`}>
                        {Number(kpis.live?.realizedPnlUsdt || 0) >= 0 ? '+' : ''}
                        ${Number(kpis.live?.realizedPnlUsdt || 0).toFixed(2)}
                      </div>
                      <div className="mut num">
                        WR {Number(kpis.live?.winRate || 0).toFixed(1)}% · PF {Number(kpis.live?.profitFactor || 0).toFixed(2)}
                      </div>
                    </div>
                    <div className="tile">
                      <div className="l">{isEn ? 'Open / Closed Pos' : 'مراكز مفتوحة / مغلقة'}</div>
                      <div className="v num">
                        {kpis.live?.openPositions ?? 0} / {kpis.live?.closedPositions ?? 0}
                      </div>
                      <div className="mut num">
                        {isEn ? 'Unrealized' : 'عائم'}: ${Number(kpis.live?.unrealizedPnlUsdt || 0).toFixed(2)}
                      </div>
                    </div>
                    <div className="tile">
                      <div className="l">{isEn ? 'Filled / Rejected Orders' : 'أوامر منفذة / مرفوضة'}</div>
                      <div className="v num">
                        {kpis.live?.filledOrders ?? 0} / {kpis.live?.rejectedOrders ?? 0}
                      </div>
                      <div className="mut num">
                        {isEn ? 'Live Active Users' : 'حسابات LIVE نشطة'}: {kpis.live?.users ?? 0}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="card cx-card-purple">
                <div className="row" style={{ gap: 8, marginBottom: 10 }}>
                  <Server size={16} color="var(--purple)" />
                  <h3 style={{ margin: 0 }}>{isEn ? 'System & Worker Monitoring' : 'مراقبة الخادم الخلفي وقاعدة البيانات'}</h3>
                </div>
                <div className="grid g3" style={{ gap: 8, marginBottom: 12 }}>
                  <div className="tile">
                    <div className="l">{isEn ? 'Worker Status' : 'حالة المحرك الخلفي'}</div>
                    <div className={`v ${monitoring.worker?.started ? 'pos' : 'neg'}`}>
                      {monitoring.worker?.started ? (isEn ? 'RUNNING' : 'يعمل 24/7') : (isEn ? 'STOPPED' : 'متوقف')}
                    </div>
                    <div className="mut">
                      Cycles: {monitoring.worker?.cyclesCompleted ?? 0} · Symbols: {monitoring.worker?.monitoredSymbols?.length ?? 0} · Signals: {monitoring.worker?.activeSignalsCount ?? 0}
                    </div>
                  </div>
                  <div className="tile">
                    <div className="l">{isEn ? 'Database Mode' : 'وضع التخزين (Supabase)'}</div>
                    <div className="v" style={{ fontSize: 13 }}>
                      {monitoring.supabase?.mode || 'local-fallback'}
                    </div>
                    <div className="mut">
                      {monitoring.supabase?.pendingV4Schema
                        ? isEn
                          ? 'Notice: Run v4 tables from supabase/schema.sql'
                          : 'تنبيه: يرجى تشغيل جداول v4 في supabase/schema.sql'
                        : monitoring.supabase?.schemaReady
                          ? isEn
                            ? 'All tables ready'
                            : 'جميع الجداول جاهزة ✔'
                          : isEn
                            ? 'Using local persistent storage'
                            : 'يعمل عبر التخزين المحلي الآمن'}
                    </div>
                  </div>
                  <div className="tile">
                    <div className="l">{isEn ? 'Last Heartbeat' : 'آخر نبض للخادم'}</div>
                    <div className="v" style={{ fontSize: 13 }}>
                      {monitoring.worker?.lastHeartbeatAt ? fmtDt(monitoring.worker.lastHeartbeatAt) : '—'}
                    </div>
                    <div className="mut">{monitoring.worker?.lastError || (isEn ? 'No active errors' : 'لا توجد أخطاء')}</div>
                  </div>
                </div>

                <h4 style={{ fontSize: 13, marginBottom: 8 }}>{isEn ? 'Recent Critical / Denied Events' : 'أحدث الأحداث الحرجة والمرفوضة'}</h4>
                {!monitoring.recentCriticalErrors?.length ? (
                  <div className="mut">{isEn ? 'No critical errors logged.' : 'لا توجد أخطاء حرجة أو محاولات وصول مرفوضة.'}</div>
                ) : (
                  <div className="tblw">
                    <table className="tbl">
                      <thead>
                        <tr>
                          <th>{isEn ? 'Time' : 'الوقت'}</th>
                          <th>{isEn ? 'User' : 'المستخدم'}</th>
                          <th>{isEn ? 'Action' : 'الإجراء'}</th>
                          <th>{isEn ? 'Outcome' : 'النتيجة'}</th>
                          <th>{isEn ? 'Reason' : 'السبب'}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {monitoring.recentCriticalErrors.map((e: AuditLogEntry) => (
                          <tr key={e.id}>
                            <td className="num">{fmtDt(e.createdAt)}</td>
                            <td className="num">{e.actorUserId}</td>
                            <td>{e.action}</td>
                            <td><span className="b b-short">{e.outcome}</span></td>
                            <td>{e.reason || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}

          {/* 2. USERS MANAGEMENT */}
          {section === 'users' && (
            <>
              <div className="card cx-card-cyan">
                <div className="row sb wrap" style={{ marginBottom: 12, gap: 10 }}>
                  <div className="row">
                    <Users size={17} color="var(--cyan)" />
                    <h2 style={{ fontSize: 15, margin: 0, fontWeight: 700 }}>{isEn ? 'Users Management' : 'إدارة المستخدمين'}</h2>
                  </div>
                  <div className="cx-filter-bar" style={{ maxWidth: 740 }}>
                    <div className="cx-search-wrap">
                      <input
                        className={isEn ? '' : 'cx-input-rtl'}
                        value={userSearch}
                        onChange={(e) => setUserSearch(e.target.value)}
                        placeholder={isEn ? 'Search user ID / email...' : 'بحث بالمعرّف أو البريد...'}
                        style={{ paddingInlineStart: 32 }}
                      />
                      <Search size={14} className="cx-search-icon" />
                    </div>
                    <select value={userStatusFilter} onChange={(e) => setUserStatusFilter(e.target.value as any)}>
                      <option value="all">{isEn ? 'All Statuses' : 'كل الحالات'}</option>
                      <option value="active">{isEn ? 'Active' : 'نشط'}</option>
                      <option value="suspended">{isEn ? 'Suspended' : 'معلق'}</option>
                      <option value="banned">{isEn ? 'Banned' : 'محظور'}</option>
                    </select>
                    <select value={userPlanFilter} onChange={(e) => setUserPlanFilter(e.target.value)}>
                      <option value="ALL">{isEn ? 'All Plans' : 'كل الباقات'}</option>
                      <option value="NONE">{isEn ? 'No Plan' : 'بدون باقة'}</option>
                      {plans.map((pl) => (
                        <option key={pl.id} value={pl.id}>
                          {isEn ? pl.name : pl.nameAr || pl.name}
                        </option>
                      ))}
                    </select>
                    <select value={userSort} onChange={(e) => setUserSort(e.target.value as any)}>
                      <option value="newest">{isEn ? 'Newest First' : 'الأحدث'}</option>
                      <option value="status">{isEn ? 'Status' : 'الحالة'}</option>
                      <option value="mode">{isEn ? 'Mode (LIVE First)' : 'الوضع (LIVE أولاً)'}</option>
                    </select>
                  </div>
                </div>

                <div className="cx-mobile-list md:hidden">
                  {filteredUsers.map((u) => (
                    <div key={u.profile.userId} className="cx-mobile-row">
                      <div className="row sb" style={{ marginBottom: 4 }}>
                        <div className="num" style={{ fontWeight: 700, color: '#fff' }}>{u.profile.userId}</div>
                        <span className={`b ${u.tradingMode === 'LIVE' ? 'b-short' : 'b-open'}`}>
                          {u.tradingMode}
                        </span>
                      </div>
                      <div className="row sb wrap hint" style={{ marginBottom: 6 }}>
                        <span>{(isEn ? u.plan?.name : u.plan?.nameAr || u.plan?.name) || (isEn ? 'No Plan' : 'بدون باقة')}</span>
                        <div className="row" style={{ gap: 4 }}>
                          <span className={`b ${u.profile.role === 'admin' ? 'b-good' : 'b-pend'}`}>{u.profile.role}</span>
                          <span className={`b ${u.profile.status === 'active' ? 'b-open' : 'b-short'}`}>{u.profile.status}</span>
                        </div>
                      </div>
                      <div className="row sb wrap" style={{ gap: 6 }}>
                        <div className="hint num" style={{ fontSize: 11 }}>
                          <div>
                            PAPER: {u.paper?.balanceUsdt != null ? `$${Number(u.paper.balanceUsdt).toFixed(2)}` : '—'} ·{' '}
                            {u.paper?.openTradesCount ?? 0} {isEn ? 'open' : 'مفتوح'}
                          </div>
                          <div>
                            LIVE: {u.live?.totalBalanceUsdt != null ? `$${Number(u.live.totalBalanceUsdt).toFixed(2)}` : '—'} ·{' '}
                            {u.live?.openPositionsCount ?? 0} {isEn ? 'open' : 'مفتوح'} · {isEn ? 'Exch' : 'منصات'} {u.connections?.length || 0}
                          </div>
                        </div>
                        <div className="row" style={{ gap: 6 }}>
                          <button type="button" className="btn sm pri" onClick={() => openUserDetail(u.profile.userId)}>
                            {isEn ? 'Details' : 'تفاصيل'}
                          </button>
                          {u.profile.status !== 'active' ? (
                            <button type="button" className="btn sm green" onClick={() => handleUserAction(u.profile.userId, 'activate')}>
                              {isEn ? 'Activate' : 'تفعيل'}
                            </button>
                          ) : (
                            <button type="button" className="btn sm red" onClick={() => handleUserAction(u.profile.userId, 'suspend')}>
                              {isEn ? 'Suspend' : 'تعليق'}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="tblw hidden md:block">
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>{isEn ? 'User' : 'المستخدم'}</th>
                        <th>{isEn ? 'Role & Status' : 'الدور والحالة'}</th>
                        <th>{isEn ? 'Plan & Subscription' : 'الباقة والاشتراك'}</th>
                        <th>{isEn ? 'Mode' : 'الوضع'}</th>
                        <th>{isEn ? 'Paper Trading' : 'التداول التجريبي (PAPER)'}</th>
                        <th>{isEn ? 'Live Trading' : 'التداول الحقيقي (LIVE)'}</th>
                        <th>{isEn ? 'Actions' : 'إجراءات'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredUsers.map((u) => (
                        <tr key={u.profile.userId}>
                          <td>
                            <div className="num" style={{ fontWeight: 600 }}>{u.profile.userId}</div>
                            <div className="mut" style={{ fontSize: 11 }}>
                              {u.profile.displayName || '—'} {u.profile.email ? `· ${u.profile.email}` : ''}
                            </div>
                          </td>
                          <td>
                            <span className={`b ${u.profile.role === 'admin' ? 'b-good' : 'b-pend'}`} style={{ marginInlineEnd: 4 }}>
                              {u.profile.role}
                            </span>
                            <span className={`b ${u.profile.status === 'active' ? 'b-open' : 'b-short'}`}>
                              {u.profile.status}
                            </span>
                          </td>
                          <td>
                            <div>{(isEn ? u.plan?.name : u.plan?.nameAr || u.plan?.name) || '—'}</div>
                            <div className="mut" style={{ fontSize: 11 }}>
                              {u.subscription ? `${u.subscription.status} · ${fmtDt(u.subscription.expiresAt)}` : isEn ? 'No subscription' : 'بدون اشتراك'}
                            </div>
                          </td>
                          <td>
                            <span className={`b ${u.tradingMode === 'LIVE' ? 'b-short' : 'b-open'}`}>
                              {u.tradingMode}
                            </span>
                          </td>
                          <td>
                            <div className="num" style={{ fontWeight: 600 }}>
                              {u.paper?.balanceUsdt != null ? `$${Number(u.paper.balanceUsdt).toFixed(2)}` : '—'}
                            </div>
                            <div className="mut num" style={{ fontSize: 11 }}>
                              PnL {Number(u.paper?.realizedPnlUsdt || 0) >= 0 ? '+' : ''}
                              ${Number(u.paper?.realizedPnlUsdt || 0).toFixed(2)} · {isEn ? 'Open' : 'مفتوح'} {u.paper?.openTradesCount ?? 0} · WR {Number(u.paper?.winRate || 0).toFixed(0)}%
                            </div>
                          </td>
                          <td>
                            <div className="num" style={{ fontWeight: 600 }}>
                              {u.live?.totalBalanceUsdt != null ? `$${Number(u.live.totalBalanceUsdt).toFixed(2)}` : '—'}
                            </div>
                            <div className="mut num" style={{ fontSize: 11 }}>
                              {isEn ? 'Exch' : 'منصات'} {u.connections?.length || 0} · {isEn ? 'Open' : 'مفتوح'} {u.live?.openPositionsCount ?? 0} · {isEn ? 'Orders' : 'أوامر'} {u.live?.totalOrdersCount ?? 0}
                            </div>
                          </td>
                          <td>
                            <div className="row wrap" style={{ gap: 4 }}>
                              <button type="button" className="btn sm pri" onClick={() => openUserDetail(u.profile.userId)}>
                                {isEn ? 'Details' : 'تفاصيل'}
                              </button>
                              {u.profile.status !== 'active' ? (
                                <button type="button" className="btn sm green" onClick={() => handleUserAction(u.profile.userId, 'activate')}>
                                  {isEn ? 'Activate' : 'تفعيل'}
                                </button>
                              ) : (
                                <button type="button" className="btn sm red" onClick={() => handleUserAction(u.profile.userId, 'suspend')}>
                                  {isEn ? 'Suspend' : 'تعليق'}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <NeonModal
                open={Boolean(selectedUserDetail)}
                onClose={() => setSelectedUserDetail(null)}
                title={
                  selectedUserDetail
                    ? isEn
                      ? `User Profile: ${selectedUserDetail.profile?.userId}`
                      : `ملف المستخدم التفصيلي: ${selectedUserDetail.profile?.userId}`
                    : isEn
                      ? 'User Profile'
                      : 'ملف المستخدم'
                }
                subtitle={
                  selectedUserDetail?.profile?.email ||
                  selectedUserDetail?.profile?.displayName ||
                  (isEn ? 'Permissions, Subscription & Connected Exchanges' : 'إدارة الصلاحيات والاشتراك والمنصات')
                }
                tone="cyan"
                maxWidth={860}
                dir={isEn ? 'ltr' : 'rtl'}
                icon={<Users size={18} />}
              >
                {selectedUserDetail && (
                  <>
                  <div className="row wrap" style={{ gap: 8, marginBottom: 12 }}>
                    <div className="row" style={{ gap: 6 }}>
                      <input
                        className="cx-inline-ctrl"
                        type="number"
                        min={1}
                        value={extendDaysInput}
                        onChange={(e) => setExtendDaysInput(e.target.value)}
                        style={{ width: 84 }}
                      />
                      <button
                        type="button"
                        className="btn sm pri"
                        onClick={() =>
                          handleUserAction(selectedUserDetail.profile.userId, 'extend_subscription', {
                            days: Number(extendDaysInput || 30),
                          })
                        }
                      >
                        {isEn ? 'Extend (Days)' : 'تمديد الاشتراك (يوم)'}
                      </button>
                    </div>
                    <div className="row" style={{ gap: 6 }}>
                      <select className="cx-inline-ctrl" value={changePlanInput} onChange={(e) => setChangePlanInput(e.target.value)}>
                        {plans.map((pl) => (
                          <option key={pl.id} value={pl.id}>
                            {(isEn ? pl.name : pl.nameAr || pl.name)} ({pl.durationDays}d)
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() =>
                          handleUserAction(selectedUserDetail.profile.userId, 'change_plan', {
                            planId: changePlanInput,
                          })
                        }
                      >
                        {isEn ? 'Change Plan' : 'تغيير الباقة'}
                      </button>
                    </div>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => handleUserAction(selectedUserDetail.profile.userId, 'revoke_sessions')}
                    >
                      {isEn ? 'Revoke Sessions' : 'إبطال جلسات الأجهزة'}
                    </button>
                    <button
                      type="button"
                      className="btn sm red"
                      onClick={() => handleUserAction(selectedUserDetail.profile.userId, 'ban')}
                    >
                      {isEn ? 'Ban Account' : 'حظر الحساب'}
                    </button>
                  </div>

                  <div className="grid g2" style={{ gap: 10, marginBottom: 12 }}>
                    <div className="tile">
                      <div className="row sb" style={{ marginBottom: 6 }}>
                        <span className="l">{isEn ? 'Paper Trading Section' : 'قسم التداول التجريبي (PAPER)'}</span>
                        <span className="b b-open">PAPER</span>
                      </div>
                      <div className="kv" style={{ fontSize: 11.5 }}>
                        <span>{isEn ? 'Paper Balance / Locked Margin' : 'الرصيد التجريبي / الهامش المحجوز'}</span>
                        <span className="num">
                          ${Number(selectedUserDetail.paperWallet?.balanceUsdt || 0).toFixed(2)} / $
                          {Number(selectedUserDetail.paperWallet?.lockedMarginUsdt || 0).toFixed(2)}
                        </span>
                      </div>
                      <div className="kv" style={{ fontSize: 11.5 }}>
                        <span>{isEn ? 'Realized Net PnL' : 'صافي الربح المحقق'}</span>
                        <span className={`num ${Number(selectedUserDetail.paperStats?.realizedPnlUsdt || 0) >= 0 ? 'pos' : 'neg'}`}>
                          {Number(selectedUserDetail.paperStats?.realizedPnlUsdt || 0) >= 0 ? '+' : ''}
                          ${Number(selectedUserDetail.paperStats?.realizedPnlUsdt || 0).toFixed(2)}
                        </span>
                      </div>
                      <div className="kv" style={{ fontSize: 11.5 }}>
                        <span>{isEn ? 'Open / Pending / Closed' : 'مفتوحة / معلقة / مغلقة'}</span>
                        <span className="num">
                          {selectedUserDetail.paperStats?.openTrades ?? 0} / {selectedUserDetail.paperStats?.pendingTrades ?? 0} /{' '}
                          {selectedUserDetail.paperStats?.closedTrades ?? 0}
                        </span>
                      </div>
                      <div className="kv" style={{ fontSize: 11.5 }}>
                        <span>{isEn ? 'Win Rate / Profit Factor' : 'معدل الفوز / Profit Factor'}</span>
                        <span className="num">
                          {Number(selectedUserDetail.paperStats?.winRate || 0).toFixed(1)}% · PF{' '}
                          {Number(selectedUserDetail.paperStats?.profitFactor || 0).toFixed(2)}
                        </span>
                      </div>
                    </div>

                    <div className="tile">
                      <div className="row sb" style={{ marginBottom: 6 }}>
                        <span className="l">{isEn ? 'Live Trading Section (Read-Only)' : 'قسم التداول الحقيقي (LIVE — قراءة فقط)'}</span>
                        <span className="b b-short">LIVE</span>
                      </div>
                      <div className="kv" style={{ fontSize: 11.5 }}>
                        <span>{isEn ? 'Exchange Snapshot Equity' : 'رصيد المنصة المقروء'}</span>
                        <span className="num">
                          {selectedUserDetail.snapshot
                            ? `$${Number(selectedUserDetail.snapshot.totalBalanceUsdt).toFixed(2)}`
                            : '—'}
                        </span>
                      </div>
                      <div className="kv" style={{ fontSize: 11.5 }}>
                        <span>{isEn ? 'Realized / Unrealized PnL' : 'الربح المحقق / العائم'}</span>
                        <span className="num">
                          {Number(selectedUserDetail.liveStats?.realizedPnlUsdt || 0) >= 0 ? '+' : ''}
                          ${Number(selectedUserDetail.liveStats?.realizedPnlUsdt || 0).toFixed(2)} / $
                          {Number(selectedUserDetail.liveStats?.unrealizedPnlUsdt || 0).toFixed(2)}
                        </span>
                      </div>
                      <div className="kv" style={{ fontSize: 11.5 }}>
                        <span>{isEn ? 'Open / Closed / Orders' : 'مراكز مفتوحة / مغلقة / أوامر'}</span>
                        <span className="num">
                          {selectedUserDetail.liveStats?.openPositions ?? 0} / {selectedUserDetail.liveStats?.closedPositions ?? 0} /{' '}
                          {selectedUserDetail.liveOrders?.length || 0}
                        </span>
                      </div>
                      <div className="kv" style={{ fontSize: 11.5 }}>
                        <span>{isEn ? 'Win Rate / Profit Factor' : 'معدل الفوز / Profit Factor'}</span>
                        <span className="num">
                          {Number(selectedUserDetail.liveStats?.winRate || 0).toFixed(1)}% · PF{' '}
                          {Number(selectedUserDetail.liveStats?.profitFactor || 0).toFixed(2)}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Connected Exchanges (Read-Only, Masked) */}
                  <h4 style={{ fontSize: 13, marginBottom: 6 }}>
                    {isEn ? `Connected Exchanges (${selectedUserDetail.connections?.length || 0})` : `المنصات المربوطة (${selectedUserDetail.connections?.length || 0})`}
                  </h4>
                  {selectedUserDetail.connections?.length > 0 ? (
                    <div className="tblw" style={{ marginBottom: 12 }}>
                      <table className="tbl">
                        <thead>
                          <tr>
                            <th>{isEn ? 'Exchange / Market' : 'المنصة / السوق'}</th>
                            <th>{isEn ? 'Masked Key' : 'المفتاح (مخفي)'}</th>
                            <th>{isEn ? 'Status' : 'الحالة'}</th>
                            <th>{isEn ? 'Permissions' : 'الصلاحيات'}</th>
                            <th>{isEn ? 'Last Check / Error' : 'آخر فحص / خطأ'}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {selectedUserDetail.connections.map((conn: any) => (
                            <tr key={conn.id}>
                              <td className="num">
                                {conn.exchange.toUpperCase()} · {conn.marketType} {conn.isTestnet ? '(Testnet)' : '(Mainnet)'}
                              </td>
                              <td className="num">{conn.apiKeyMasked}</td>
                              <td>
                                <span className={`b ${conn.status === 'CONNECTED' ? 'b-open' : 'b-short'}`}>
                                  {conn.status}
                                </span>
                              </td>
                              <td style={{ fontSize: 11 }}>
                                {isEn ? 'Read' : 'قراءة'}:{conn.permissions?.canRead ? '✔' : '✕'} · {isEn ? 'Trade' : 'تداول'}:{conn.permissions?.canTrade ? '✔' : '✕'} · {isEn ? 'Futures' : 'فيوتشر'}:{conn.permissions?.canFutures ? '✔' : '✕'}
                              </td>
                              <td className="mut" style={{ fontSize: 11 }}>
                                {conn.lastError || (conn.lastConnectedAt ? fmtDt(conn.lastConnectedAt) : '—')}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="mut" style={{ marginBottom: 12 }}>{isEn ? 'No connected exchanges.' : 'لا توجد منصات مربوطة.'}</div>
                  )}

                  {/* Subscriptions & Activation History */}
                  <div className="grid g2" style={{ gap: 10, marginBottom: 12 }}>
                    <div className="tile">
                      <div className="l" style={{ marginBottom: 6 }}>
                        {isEn ? `Subscriptions (${selectedUserDetail.subscriptions?.length || 0})` : `سجل الاشتراكات (${selectedUserDetail.subscriptions?.length || 0})`}
                      </div>
                      {(selectedUserDetail.subscriptions || []).length === 0 ? (
                        <div className="mut" style={{ fontSize: 11 }}>{isEn ? 'No subscriptions recorded.' : 'لا توجد اشتراكات مسجلة.'}</div>
                      ) : (
                        (selectedUserDetail.subscriptions || []).slice(0, 6).map((s: any) => (
                          <div key={s.id} className="kv" style={{ fontSize: 11 }}>
                            <span>{s.planId} ({s.tierType})</span>
                            <span className="num">{s.status} · {isEn ? 'Exp' : 'ينتهي'} {fmtDt(s.expiresAt)}</span>
                          </div>
                        ))
                      )}
                    </div>
                    <div className="tile">
                      <div className="l" style={{ marginBottom: 6 }}>
                        {isEn ? `Activation Events (${selectedUserDetail.activationEvents?.length || 0})` : `أحداث التفعيل (${selectedUserDetail.activationEvents?.length || 0})`}
                      </div>
                      {(selectedUserDetail.activationEvents || []).length === 0 ? (
                        <div className="mut" style={{ fontSize: 11 }}>{isEn ? 'No activation events logged.' : 'لا توجد أحداث تفعيل مسجلة.'}</div>
                      ) : (
                        (selectedUserDetail.activationEvents || []).slice(0, 6).map((ev: any) => (
                          <div key={ev.id} className="kv" style={{ fontSize: 11 }}>
                            <span className="num">
                              {ev.eventType} {ev.note ? `· ${ev.note}` : ''}
                            </span>
                            <span className="mut">{fmtDt(ev.createdAt)}</span>
                          </div>
                        ))
                      )}
                    </div>
                  </div>

                  {/* Paper Trades History */}
                  {selectedUserDetail.paperTrades?.length > 0 && (
                    <div className="tblw" style={{ marginBottom: 12 }}>
                      <h4 style={{ fontSize: 13, marginBottom: 6 }}>
                        {isEn ? 'Paper Trades History (PAPER)' : 'صفقات التداول التجريبي (PAPER)'}
                      </h4>
                      <table className="tbl">
                        <thead>
                          <tr>
                            <th>{isEn ? 'Symbol' : 'الزوج'}</th>
                            <th>{isEn ? 'Side' : 'الجانب'}</th>
                            <th>{isEn ? 'Qty / Price' : 'السعر / الكمية'}</th>
                            <th>{isEn ? 'Outcome / Net' : 'النتيجة / الصافي'}</th>
                            <th>{isEn ? 'Status' : 'الحالة'}</th>
                            <th>{isEn ? 'Time' : 'الوقت'}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(selectedUserDetail.paperTrades || []).slice(0, 10).map((pt: any) => (
                            <tr key={pt.id}>
                              <td className="num">{pt.symbol}</td>
                              <td className="num">{pt.side}</td>
                              <td className="num">{pt.qty} @ {pt.entryPrice}</td>
                              <td className={`num ${Number(pt.netPnlUsdt || 0) >= 0 ? 'pos' : 'neg'}`}>
                                {pt.outcome || '—'} ({Number(pt.netPnlUsdt || 0) >= 0 ? '+' : ''}
                                {Number(pt.netPnlUsdt || 0).toFixed(2)}$)
                              </td>
                              <td><span className={`b ${pt.status === 'OPEN' ? 'b-open' : pt.status === 'PENDING' ? 'b-pend' : 'b-short'}`}>{pt.status}</span></td>
                              <td className="num">{fmtDt(pt.closedAt || pt.openedAt)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {/* Live Positions & Orders (Read-Only) */}
                  {(selectedUserDetail.livePositions?.length > 0 || selectedUserDetail.liveOrders?.length > 0) && (
                    <div className="tblw" style={{ marginBottom: 12 }}>
                      <h4 style={{ fontSize: 13, marginBottom: 6 }}>
                        {isEn ? 'Live Positions & Orders (Read-Only)' : 'المراكز والأوامر الحقيقية (LIVE — للقراءة فقط)'}
                      </h4>
                      <table className="tbl">
                        <thead>
                          <tr>
                            <th>{isEn ? 'Symbol' : 'الزوج'}</th>
                            <th>{isEn ? 'Exchange / Side' : 'المنصة / الجانب'}</th>
                            <th>{isEn ? 'Qty / Price' : 'الكمية / السعر'}</th>
                            <th>{isEn ? 'Status' : 'الحالة'}</th>
                            <th>{isEn ? 'Time' : 'الوقت'}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(selectedUserDetail.livePositions || []).slice(0, 10).map((pos: any) => (
                            <tr key={pos.id}>
                              <td className="num">{pos.symbol}</td>
                              <td className="num">{pos.exchange} · {pos.side}</td>
                              <td className="num">{pos.qty} @ {pos.entryPrice}</td>
                              <td>
                                <span
                                  className={`b ${
                                    pos.status === 'OPEN' || pos.status === 'PARTIALLY_CLOSED' || pos.status === 'CLOSING'
                                      ? 'b-open'
                                      : pos.status === 'CLOSE_FAILED' || pos.status === 'EMERGENCY'
                                        ? 'b-short'
                                        : 'b-pend'
                                  }`}
                                >
                                  {pos.status}
                                </span>
                              </td>
                              <td className="num">{fmtDt(pos.closedAt || pos.openedAt)}</td>
                            </tr>
                          ))}
                          {(selectedUserDetail.liveOrders || []).slice(0, 10).map((ord: any) => (
                            <tr key={ord.id}>
                              <td className="num">{ord.symbol} ({ord.purpose})</td>
                              <td className="num">{ord.exchange} · {ord.side}</td>
                              <td className="num">{ord.qty} @ {ord.avgPrice || ord.price || 'MKT'}</td>
                              <td><span className={`b ${ord.status === 'FILLED' ? 'b-open' : ord.status === 'REJECTED' ? 'b-short' : 'b-pend'}`}>{ord.status}</span></td>
                              <td className="num">{fmtDt(ord.createdAt)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {/* Payments & User Audit Logs */}
                  <div className="grid g2" style={{ gap: 10 }}>
                    <div className="tile">
                      <div className="l" style={{ marginBottom: 6 }}>
                        {isEn ? `Payments (${selectedUserDetail.payments?.length || 0})` : `المدفوعات (${selectedUserDetail.payments?.length || 0})`}
                      </div>
                      {(selectedUserDetail.payments || []).length === 0 ? (
                        <div className="mut" style={{ fontSize: 11 }}>{isEn ? 'No payments recorded.' : 'لا توجد مدفوعات مسجلة.'}</div>
                      ) : (
                        (selectedUserDetail.payments || []).slice(0, 6).map((p: any) => (
                          <div key={p.id} className="kv" style={{ fontSize: 11 }}>
                            <span>{p.paymentType} · {p.paymentSource}</span>
                            <span className="num">${Number(p.amountUsd).toFixed(2)}</span>
                          </div>
                        ))
                      )}
                    </div>
                    <div className="tile">
                      <div className="l" style={{ marginBottom: 6 }}>
                        {isEn ? `Recent Audit Logs (${selectedUserDetail.auditLogs?.length || 0})` : `أحدث سجلات التدقيق (${selectedUserDetail.auditLogs?.length || 0})`}
                      </div>
                      {(selectedUserDetail.auditLogs || []).length === 0 ? (
                        <div className="mut" style={{ fontSize: 11 }}>{isEn ? 'No audit logs for this user.' : 'لا توجد سجلات تدقيق لهذا المستخدم.'}</div>
                      ) : (
                        (selectedUserDetail.auditLogs || []).slice(0, 6).map((lg: any) => (
                          <div key={lg.id} className="kv" style={{ fontSize: 11 }}>
                            <span className="num">{lg.action} ({lg.outcome})</span>
                            <span className="mut">{fmtDt(lg.createdAt)}</span>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                  </>
                )}
              </NeonModal>
            </>
          )}

          {/* 3. SUBSCRIPTION PLANS */}
          {section === 'plans' && (
            <>
              <div className="card cx-card-gold">
                <div className="row" style={{ marginBottom: 10 }}>
                  <Layers size={17} color="var(--gold)" />
                  <h2 style={{ fontSize: 15, margin: 0, fontWeight: 700 }}>
                    {isEn ? 'Create / Update Subscription Plan' : 'إنشاء أو تعديل باقة اشتراك'}
                  </h2>
                </div>
                <form onSubmit={handleSavePlan}>
                  <div className="grid g3" style={{ gap: 8 }}>
                    <div>
                      <label className="f">{isEn ? 'Plan Code' : 'رمز الباقة (Code)'}</label>
                      <input
                        value={planForm.code || ''}
                        onChange={(e) => setPlanForm((p) => ({ ...p, code: e.target.value.toUpperCase() }))}
                        placeholder="PRO-MONTHLY"
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'English Name' : 'الاسم الإنجليزي'}</label>
                      <input
                        value={planForm.name || ''}
                        onChange={(e) => setPlanForm((p) => ({ ...p, name: e.target.value }))}
                        placeholder="Pro Live Trader"
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Arabic Name' : 'الاسم العربي'}</label>
                      <input
                        value={planForm.nameAr || ''}
                        onChange={(e) => setPlanForm((p) => ({ ...p, nameAr: e.target.value }))}
                        placeholder={isEn ? 'Optional Arabic title' : 'احترافي تداول حقيقي'}
                        style={{ direction: isEn ? 'ltr' : 'rtl', textAlign: isEn ? 'left' : 'right' }}
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Price (USD)' : 'السعر (USD)'}</label>
                      <input
                        type="number"
                        value={planForm.priceUsd ?? 49}
                        onChange={(e) => setPlanForm((p) => ({ ...p, priceUsd: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Duration (Days)' : 'المدة (أيام)'}</label>
                      <input
                        type="number"
                        value={planForm.durationDays ?? 30}
                        onChange={(e) => setPlanForm((p) => ({ ...p, durationDays: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Max Devices' : 'الحد الأقصى للأجهزة'}</label>
                      <input
                        type="number"
                        value={planForm.maxDevices ?? 2}
                        onChange={(e) => setPlanForm((p) => ({ ...p, maxDevices: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Max Strategies' : 'الحد الأقصى للاستراتيجيات'}</label>
                      <input
                        type="number"
                        min={1}
                        value={planForm.maxStrategies ?? 4}
                        onChange={(e) => setPlanForm((p) => ({ ...p, maxStrategies: Number(e.target.value) }))}
                      />
                    </div>
                  </div>
                  <div className="row wrap" style={{ gap: 10, marginTop: 10 }}>
                    {([
                      ['allowPaper', isEn ? 'Paper Trading' : 'التداول التجريبي (Paper)'],
                      ['allowLive', isEn ? 'Live Trading' : 'التداول الحقيقي (Live)'],
                      ['allowAutoTrade', isEn ? 'Auto Trading' : 'التداول الآلي'],
                      ['allowEarlyEntry', isEn ? 'Early Entry' : 'الدخول المبكر'],
                      ['allowAnalytics', isEn ? 'Analytics' : 'التحليلات'],
                      ['allowNotifications', isEn ? 'Notifications' : 'التنبيهات'],
                      ['isActive', isEn ? 'Active Plan' : 'باقة نشطة'],
                    ] as const).map(([k, label]) => (
                      <label key={k} className="row" style={{ gap: 5, fontSize: 12 }}>
                        <input
                          type="checkbox"
                          checked={Boolean(planForm[k])}
                          onChange={(e) => setPlanForm((p) => ({ ...p, [k]: e.target.checked }))}
                          style={{ width: 'auto' }}
                        />
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                  <div className="row wrap" style={{ gap: 10, marginTop: 8 }}>
                    {(['binance', 'mexc'] as ExchangeId[]).map((ex) => {
                      const has = (planForm.allowedExchanges || []).includes(ex);
                      return (
                        <label key={ex} className="row" style={{ gap: 5, fontSize: 12 }}>
                          <input
                            type="checkbox"
                            checked={has}
                            onChange={(e) => {
                              const cur = planForm.allowedExchanges || [];
                              setPlanForm((p) => ({
                                ...p,
                                allowedExchanges: e.target.checked
                                  ? [...new Set([...cur, ex])]
                                  : cur.filter((x) => x !== ex),
                              }));
                            }}
                            style={{ width: 'auto' }}
                          />
                          <span>{ex.toUpperCase()}</span>
                        </label>
                      );
                    })}
                  </div>
                  <div className="row wrap" style={{ gap: 8, marginTop: 12 }}>
                    <button type="submit" disabled={busy} className="btn pri">
                      <Plus size={14} />
                      <span>
                        {planForm.id
                          ? isEn
                            ? 'Update Plan'
                            : 'تحديث الباقة'
                          : isEn
                            ? 'Create & Save Plan'
                            : 'إنشاء وحفظ الباقة'}
                      </span>
                    </button>
                    {planForm.id && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setPlanForm(DEFAULT_PLAN_FORM)}
                      >
                        {isEn ? 'New Plan / Clear Form' : 'باقة جديدة / مسح النموذج'}
                      </button>
                    )}
                  </div>
                </form>
              </div>

              <div className="card cx-card-cyan">
                <h3 style={{ marginBottom: 8 }}>{isEn ? `Available Plans (${plans.length})` : `الباقات المتاحة (${plans.length})`}</h3>
                <div className="tblw">
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>{isEn ? 'Code' : 'الرمز'}</th>
                        <th>{isEn ? 'Name' : 'الاسم'}</th>
                        <th>{isEn ? 'Price / Duration' : 'السعر / المدة'}</th>
                        <th>{isEn ? 'Permissions' : 'الصلاحيات'}</th>
                        <th>{isEn ? 'Exchanges' : 'المنصات'}</th>
                        <th>{isEn ? 'Edit' : 'تعديل'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {plans.map((pl) => (
                        <tr key={pl.id}>
                          <td className="num">{pl.code}</td>
                          <td>{isEn ? pl.name : pl.nameAr || pl.name}</td>
                          <td className="num">${pl.priceUsd} / {pl.durationDays}d</td>
                          <td style={{ fontSize: 11 }}>
                            Paper:{pl.allowPaper ? '✔' : '✕'} · Live:{pl.allowLive ? '✔' : '✕'} · Auto:{pl.allowAutoTrade ? '✔' : '✕'}
                          </td>
                          <td className="num">{pl.allowedExchanges.join(', ').toUpperCase()}</td>
                          <td>
                            <button type="button" className="btn sm" onClick={() => setPlanForm(pl)}>
                              {isEn ? 'Edit' : 'تحرير'}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          {/* 4. ACTIVATION CODES */}
          {section === 'codes' && (
            <>
              <div className="card cx-card-purple">
                <div className="row sb wrap" style={{ marginBottom: 10, gap: 8 }}>
                  <div className="row">
                    <KeyRound size={17} color="var(--purple)" />
                    <h2 style={{ fontSize: 15, margin: 0, fontWeight: 700 }}>
                      {isEn ? 'Generate Single or Bulk Activation Codes' : 'توليد أكواد تفعيل (فردي أو جماعي)'}
                    </h2>
                  </div>
                  <button type="button" className="btn sm" onClick={() => setSection('telegram')}>
                    <Bot size={13} />
                    <span>{isEn ? 'Configure Telegram Bot CTA' : 'إعداد زر بوت تيليجرام'}</span>
                  </button>
                </div>
                <form onSubmit={handleGenerateCodes}>
                  <div className="grid g4" style={{ gap: 8 }}>
                    <div>
                      <label className="f">{isEn ? 'Plan' : 'الباقة'}</label>
                      <select
                        value={codeGenForm.planId || plans[0]?.id || ''}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, planId: e.target.value }))}
                      >
                        {plans.map((p) => (
                          <option key={p.id} value={p.id}>
                            {(isEn ? p.name : p.nameAr || p.name)} (${p.priceUsd})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Tier Type' : 'النوع (Tier)'}</label>
                      <select
                        value={codeGenForm.tierType}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, tierType: e.target.value as CodeTierType }))}
                      >
                        <option value="paid">{isEn ? 'paid (Revenue)' : 'paid (مدفوع)'}</option>
                        <option value="trial">{isEn ? 'trial (Demo)' : 'trial (تجريبي)'}</option>
                        <option value="free">{isEn ? 'free (Gift/Promo)' : 'free (مجاني/هدية)'}</option>
                        <option value="vip">vip</option>
                        <option value="custom">custom</option>
                      </select>
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Code Count (1-200)' : 'عدد الأكواد (1-200)'}</label>
                      <input
                        type="number"
                        min={1}
                        max={200}
                        value={codeGenForm.count}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, count: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Duration (Days)' : 'المدة (أيام)'}</label>
                      <input
                        type="number"
                        min={1}
                        value={codeGenForm.durationDays}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, durationDays: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Max Uses Per Code' : 'أقصى استخدامات للكود'}</label>
                      <input
                        type="number"
                        min={1}
                        value={codeGenForm.maxUses}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, maxUses: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Max Devices' : 'أقصى أجهزة'}</label>
                      <input
                        type="number"
                        min={1}
                        value={codeGenForm.maxDevices}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, maxDevices: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Bind User ID (Optional)' : 'ربط بمستخدم محدد (اختياري)'}</label>
                      <input
                        value={codeGenForm.boundUserId}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, boundUserId: e.target.value }))}
                        placeholder="usr-..."
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Code Prefix' : 'بادئة الكود (Prefix)'}</label>
                      <input
                        value={codeGenForm.prefix}
                        maxLength={6}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, prefix: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') }))}
                        placeholder="CXP"
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Expiration Date (Optional)' : 'تاريخ انتهاء الصلاحية (اختياري)'}</label>
                      <input
                        type="date"
                        value={codeGenForm.expiresAt}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, expiresAt: e.target.value }))}
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Notes' : 'ملاحظات'}</label>
                      <input
                        value={codeGenForm.notes}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, notes: e.target.value }))}
                        placeholder={isEn ? 'Subscriber batch' : 'دفعة مشتركين'}
                        style={{ direction: isEn ? 'ltr' : 'rtl', textAlign: isEn ? 'left' : 'right' }}
                      />
                    </div>
                  </div>
                  <div className="row wrap" style={{ gap: 10, marginTop: 10 }}>
                    <label className="row" style={{ gap: 5, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={codeGenForm.allowReactivation}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, allowReactivation: e.target.checked }))}
                        style={{ width: 'auto' }}
                      />
                      <span>{isEn ? 'Allow reactivation for same user' : 'السماح بإعادة التفعيل لنفس المستخدم'}</span>
                    </label>
                    <button type="submit" disabled={busy} className="btn pri">
                      <KeyRound size={14} />
                      <span>{isEn ? 'Generate Codes' : 'توليد الأكواد الآن'}</span>
                    </button>
                  </div>
                </form>

                {generatedOnce.length > 0 && (
                  <div
                    className="warn"
                    style={{
                      marginTop: 14,
                      borderColor: 'rgba(0,255,136,0.45)',
                      background: 'rgba(0,255,136,0.06)',
                      color: 'var(--tx)',
                    }}
                  >
                    <div className="row sb wrap" style={{ marginBottom: 8 }}>
                      <strong style={{ color: 'var(--green)' }}>
                        <CheckCircle2 size={14} style={{ display: 'inline', marginInlineEnd: 5 }} />
                        {isEn
                          ? 'Generated Codes (shown once only — stored hashed on server):'
                          : 'الأكواد المولدة (تظهر لمرة واحدة فقط — لا تُخزن كنص صريح):'}
                      </strong>
                      <div className="row" style={{ gap: 6 }}>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => {
                            navigator.clipboard?.writeText(generatedOnce.map((g) => g.rawCode).join('\n'));
                            notify(isEn ? 'All codes copied' : 'تم نسخ جميع الأكواد ✔');
                          }}
                        >
                          <Copy size={12} />
                          <span>{isEn ? 'Copy All' : 'نسخ الكل'}</span>
                        </button>
                        <button
                          type="button"
                          className="btn sm pri"
                          onClick={() =>
                            downloadCsv(
                              `cipher-codes-${Date.now()}.csv`,
                              ['rawCode', 'planCode', 'tierType', 'durationDays', 'maxUses'],
                              generatedOnce.map((g) => [
                                g.rawCode,
                                g.planCode,
                                g.tierType,
                                g.durationDays,
                                g.maxUses,
                              ])
                            )
                          }
                        >
                          <Download size={12} />
                          <span>{isEn ? 'Export CSV' : 'تصدير CSV'}</span>
                        </button>
                      </div>
                    </div>
                    <div className="grid g2" style={{ gap: 6 }}>
                      {generatedOnce.map((g) => (
                        <div key={g.id} className="tile row sb" style={{ padding: '6px 10px' }}>
                          <span className="num" style={{ fontWeight: 700, color: 'var(--cyan)' }}>
                            {g.rawCode}
                          </span>
                          <span className="mut" style={{ fontSize: 11 }}>
                            {g.planCode} · {g.durationDays}d
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="card cx-card-cyan">
                <div className="row sb wrap" style={{ marginBottom: 10, gap: 10 }}>
                  <h3 style={{ margin: 0 }}>{isEn ? `Activation Codes (${filteredCodes.length})` : `سجل الأكواد (${filteredCodes.length})`}</h3>
                  <div className="cx-filter-bar" style={{ maxWidth: 460 }}>
                    <div className="cx-search-wrap">
                      <input
                        className={isEn ? '' : 'cx-input-rtl'}
                        value={codeSearch}
                        onChange={(e) => setCodeSearch(e.target.value)}
                        placeholder={isEn ? 'Search prefix or plan...' : 'بحث بالبادئة أو الباقة...'}
                        style={{ paddingInlineStart: 32 }}
                      />
                      <Search size={14} className="cx-search-icon" />
                    </div>
                    <select value={codeStatusFilter} onChange={(e) => setCodeStatusFilter(e.target.value)}>
                      <option value="ALL">{isEn ? 'All Statuses' : 'كل الحالات'}</option>
                      <option value="UNUSED">UNUSED</option>
                      <option value="ACTIVE">ACTIVE</option>
                      <option value="SUSPENDED">SUSPENDED</option>
                      <option value="REVOKED">REVOKED</option>
                      <option value="EXPIRED">EXPIRED</option>
                    </select>
                  </div>
                </div>
                <div className="tblw">
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>{isEn ? 'Prefix (Hashed)' : 'البادئة (Hash المخزن)'}</th>
                        <th>{isEn ? 'Plan / Tier' : 'الباقة / النوع'}</th>
                        <th>{isEn ? 'Duration / Uses / Devices' : 'المدة / الاستخدام / الأجهزة'}</th>
                        <th>{isEn ? 'Expiry & Binding' : 'الانتهاء والربط'}</th>
                        <th>{isEn ? 'Status' : 'الحالة'}</th>
                        <th>{isEn ? 'Actions' : 'إجراءات'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredCodes.map((c) => (
                        <tr key={c.id}>
                          <td className="num">{c.codePrefix}••••</td>
                          <td>
                            <span className="num">{c.planCode}</span> · <span className="b b-pend">{c.tierType}</span>
                          </td>
                          <td className="num">
                            {c.durationDays}d · {c.usesCount}/{c.maxUses} · {c.maxDevices} dev
                          </td>
                          <td className="mut" style={{ fontSize: 11 }}>
                            {c.expiresAt ? fmtDt(c.expiresAt) : isEn ? 'Open' : 'مفتوح'} {c.boundUserId ? `· ${c.boundUserId}` : ''}
                          </td>
                          <td>
                            <span
                              className={`b ${
                                c.status === 'ACTIVE' || c.status === 'UNUSED' ? 'b-open' : 'b-short'
                              }`}
                            >
                              {c.status}
                            </span>
                          </td>
                          <td>
                            <div className="row wrap" style={{ gap: 4 }}>
                              {c.status !== 'REVOKED' && (
                                <button
                                  type="button"
                                  className="btn sm red"
                                  onClick={() => handleManageCode(c.id, 'revoke')}
                                >
                                  {isEn ? 'Revoke' : 'إلغاء (Revoke)'}
                                </button>
                              )}
                              {c.status === 'SUSPENDED' || c.status === 'REVOKED' ? (
                                <button
                                  type="button"
                                  className="btn sm green"
                                  onClick={() => handleManageCode(c.id, 'activate')}
                                >
                                  {isEn ? 'Activate' : 'تفعيل'}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn sm"
                                  onClick={() => handleManageCode(c.id, 'suspend')}
                                >
                                  {isEn ? 'Suspend' : 'تعليق'}
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn sm"
                                onClick={() => handleManageCode(c.id, 'extend', 30)}
                              >
                                +30d
                              </button>
                              <button
                                type="button"
                                className="btn sm"
                                onClick={() => handleManageCode(c.id, 'regenerate')}
                              >
                                {isEn ? 'Regenerate' : 'إعادة توليد'}
                              </button>
                              <button
                                type="button"
                                className="btn sm red"
                                onClick={() => handleManageCode(c.id, 'delete')}
                                title={isEn ? 'Delete' : 'حذف'}
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          {/* 4B. TELEGRAM ACTIVATION BOT CONFIG */}
          {section === 'telegram' && (
            <>
              <div className="card cx-card-cyan">
                <div className="row sb wrap" style={{ marginBottom: 12, gap: 10 }}>
                  <div className="row" style={{ gap: 8 }}>
                    <Bot size={18} color="var(--cyan)" />
                    <h2 style={{ fontSize: 15, margin: 0, fontWeight: 700 }}>
                      {isEn ? 'Telegram Activation Bot CTA Settings' : 'إعدادات بوت تيليجرام للحصول على كود التفعيل'}
                    </h2>
                  </div>
                  <div className="row wrap" style={{ gap: 6 }}>
                    <span className={`b ${tgForm.enabled ? 'b-open' : 'b-short'}`}>
                      {tgForm.enabled ? (isEn ? 'ENABLED' : 'مفعل') : isEn ? 'DISABLED' : 'معطل'}
                    </span>
                    <span className={`b ${tgForm.enabled && liveTelegramPreviewHref ? 'b-good' : 'b-pend'}`}>
                      {tgForm.enabled && liveTelegramPreviewHref
                        ? isEn
                          ? 'Visible on Activation Gate'
                          : 'ظاهر في شاشة التفعيل'
                        : isEn
                          ? 'Hidden until URL/username saved'
                          : 'مخفي حتى حفظ الرابط'}
                    </span>
                  </div>
                </div>

                <p className="hint" style={{ marginBottom: 14 }}>
                  {isEn
                    ? 'Configure the official Telegram bot link displayed on the Activation Gate so traders can obtain or renew activation codes. Only verified https://t.me/ or https://telegram.me/ links are accepted.'
                    : 'تحكم ببيانات ورابط بوت تيليجرام الرسمي الظاهر في شاشة التفعيل ليتمكن المستخدمون من طلب أو شراء كود التفعيل. تُقبل روابط https://t.me/ أو https://telegram.me/ فقط.'}
                </p>

                <form onSubmit={handleSaveTelegramSettings}>
                  <div className="tog" style={{ marginBottom: 10 }}>
                    <div>
                      <strong style={{ fontSize: 13 }}>
                        {isEn ? 'Show Telegram Bot Button on Activation Screen' : 'إظهار زر بوت تيليجرام في شاشة التفعيل'}
                      </strong>
                      <div className="hint" style={{ fontSize: 11.5 }}>
                        {isEn
                          ? 'Displays a dedicated green CTA card right below the activation code form.'
                          : 'يعرض بطاقة وزر مباشر أسفل نموذج إدخال كود التفعيل.'}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`sw ${tgForm.enabled ? 'on' : ''}`}
                      onClick={() => setTgForm((p) => ({ ...p, enabled: !p.enabled }))}
                      aria-label={isEn ? 'Toggle Telegram activation bot button' : 'تفعيل زر بوت تيليجرام'}
                    />
                  </div>

                  <div className="grid g2" style={{ gap: 10 }}>
                    <div>
                      <label className="f">{isEn ? 'Bot Username (without @)' : 'اسم مستخدم البوت (بدون @)'}</label>
                      <input
                        value={tgForm.botUsername}
                        onChange={(e) => setTgForm((p) => ({ ...p, botUsername: e.target.value.replace(/^@+/, '') }))}
                        placeholder="CipherActivationBot"
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Custom Bot URL (Optional Override, https://t.me/...)' : 'رابط البوت المخصص (اختياري، https://t.me/...)'}</label>
                      <input
                        value={tgForm.botUrl}
                        onChange={(e) => setTgForm((p) => ({ ...p, botUrl: e.target.value }))}
                        placeholder="https://t.me/CipherActivationBot"
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Deep-Link Start Parameter (?start=...)' : 'معامل البداية (?start=...)'}</label>
                      <input
                        value={tgForm.startParam}
                        onChange={(e) => setTgForm((p) => ({ ...p, startParam: e.target.value }))}
                        placeholder="activate"
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Support Handle (Optional, without @)' : 'حساب الدعم الفني (اختياري، بدون @)'}</label>
                      <input
                        value={tgForm.supportHandle}
                        onChange={(e) => setTgForm((p) => ({ ...p, supportHandle: e.target.value.replace(/^@+/, '') }))}
                        placeholder="CipherSupport"
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Button Label (English)' : 'نص الزر (إنجليزي)'}</label>
                      <input
                        value={tgForm.buttonLabelEn}
                        onChange={(e) => setTgForm((p) => ({ ...p, buttonLabelEn: e.target.value }))}
                        placeholder="Get Activation Code via Telegram Bot"
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Button Label (Arabic)' : 'نص الزر (عربي)'}</label>
                      <input
                        value={tgForm.buttonLabelAr}
                        onChange={(e) => setTgForm((p) => ({ ...p, buttonLabelAr: e.target.value }))}
                        placeholder="الحصول على كود التفعيل عبر بوت تيليجرام"
                        style={{ direction: 'rtl', textAlign: 'right' }}
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Helper Text (English)' : 'النص التوضيحي (إنجليزي)'}</label>
                      <input
                        value={tgForm.helperTextEn}
                        onChange={(e) => setTgForm((p) => ({ ...p, helperTextEn: e.target.value }))}
                        placeholder="Open our official Telegram bot to request or purchase an activation key."
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Helper Text (Arabic)' : 'النص التوضيحي (عربي)'}</label>
                      <input
                        value={tgForm.helperTextAr}
                        onChange={(e) => setTgForm((p) => ({ ...p, helperTextAr: e.target.value }))}
                        placeholder="افتح بوت تيليجرام الرسمي لطلب أو شراء كود التفعيل."
                        style={{ direction: 'rtl', textAlign: 'right' }}
                      />
                    </div>
                  </div>

                  <div className="row wrap sb" style={{ marginTop: 14, gap: 10 }}>
                    <button type="submit" disabled={busy} className="btn pri">
                      <Send size={14} />
                      <span>{isEn ? 'Save Telegram Bot Settings' : 'حفظ إعدادات بوت التفعيل'}</span>
                    </button>
                    {tgForm.updatedAt && (
                      <span className="hint num" style={{ fontSize: 11 }}>
                        {isEn ? 'Last updated' : 'آخر تحديث'}: {fmtDt(tgForm.updatedAt)}
                      </span>
                    )}
                  </div>
                </form>
              </div>

              <div className="card cx-card-green">
                <h3 style={{ marginBottom: 8 }}>
                  <ExternalLink size={15} color="var(--green)" />
                  <span>{isEn ? 'Live Activation Screen Preview' : 'معاينة مباشرة للزر في شاشة التفعيل'}</span>
                </h3>
                <div className="kv" style={{ fontSize: 12, marginBottom: 10 }}>
                  <span>{isEn ? 'Resolved Bot URL' : 'الرابط النهائي المعتمد'}</span>
                  <span className="num" style={{ color: liveTelegramPreviewHref ? 'var(--cyan)' : 'var(--tx3)' }}>
                    {liveTelegramPreviewHref || (isEn ? 'Not configured / Disabled' : 'غير مضبوط أو معطل')}
                  </span>
                </div>
                <div
                  className="card"
                  style={{
                    marginBottom: 0,
                    padding: 14,
                    background: 'linear-gradient(135deg, rgba(0, 148, 255, 0.14), rgba(0, 229, 255, 0.08))',
                    borderColor: 'rgba(0, 229, 255, 0.44)',
                  }}
                >
                  <div className="row sb wrap" style={{ gap: 8, marginBottom: 8 }}>
                    <div className="row" style={{ gap: 7 }}>
                      <Bot size={16} style={{ color: 'var(--cyan)' }} />
                      <strong style={{ fontSize: 13 }}>
                        {isEn ? 'Official Activation Bot' : 'بوت التفعيل الرسمي'}
                      </strong>
                    </div>
                    {tgForm.botUsername && (
                      <span className="b b-good mono">@{tgForm.botUsername}</span>
                    )}
                  </div>
                  <p className="hint" style={{ fontSize: 11.5, margin: '0 0 10px' }}>
                    {isEn ? tgForm.helperTextEn : tgForm.helperTextAr}
                  </p>
                  {liveTelegramPreviewHref ? (
                    <a
                      href={liveTelegramPreviewHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn green"
                      style={{ width: '100%', textDecoration: 'none' }}
                    >
                      <Send size={15} />
                      <span>{isEn ? tgForm.buttonLabelEn : tgForm.buttonLabelAr}</span>
                      <ExternalLink size={13} />
                    </a>
                  ) : (
                    <div className="mut" style={{ fontSize: 12 }}>
                      {isEn
                        ? 'Enter a valid Bot Username or https://t.me/... URL above to preview the active link.'
                        : 'أدخل اسم مستخدم البوت أو رابط https://t.me/... صالح لمعاينة الرابط الفعّال.'}
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          {/* 5. ANALYTICS */}
          {section === 'analytics' && (
            <div className="card cx-card-cyan">
              <div className="row" style={{ marginBottom: 10 }}>
                <BarChart2 size={17} color="var(--cyan)" />
                <h2 style={{ fontSize: 15, margin: 0, fontWeight: 700 }}>
                  {isEn ? 'Platform Analytics' : 'التحليلات وإحصاءات الباقات والأكواد'}
                </h2>
              </div>
              <div className="grid g2" style={{ gap: 12 }}>
                <div className="tile">
                  <div className="l" style={{ marginBottom: 6 }}>{isEn ? 'Subscribers by Plan' : 'المشتركون حسب الباقة'}</div>
                  {(analytics.plansBreakdown || []).map((pb: any) => (
                    <div key={pb.planId} className="kv">
                      <span>{pb.name} ({pb.code})</span>
                      <span className="num">
                        {isEn ? 'Active' : 'نشط'}: {pb.activeSubscribers} · {isEn ? 'Codes' : 'أكواد'}: {pb.codesIssued}
                      </span>
                    </div>
                  ))}
                </div>
                <div className="tile">
                  <div className="l" style={{ marginBottom: 6 }}>{isEn ? 'Codes by Tier' : 'الأكواد حسب النوع'}</div>
                  {(analytics.codeTiersBreakdown || []).map((tb: any) => (
                    <div key={tb.tierType} className="kv">
                      <span className="num">{tb.tierType}</span>
                      <span className="num">
                        {isEn ? 'Used' : 'مستخدم'} {tb.used} / {tb.total}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
              <div className="grid g2" style={{ gap: 12, marginTop: 12 }}>
                <div className="tile">
                  <div className="row sb" style={{ marginBottom: 6 }}>
                    <span className="l">{isEn ? 'Most Traded Pairs — PAPER' : 'أكثر العملات تداولاً — PAPER (التجريبي)'}</span>
                    <span className="b b-open">PAPER</span>
                  </div>
                  {(analytics.topSymbolsPaper || []).length === 0 ? (
                    <div className="mut" style={{ fontSize: 11 }}>{isEn ? 'No paper trades recorded yet.' : 'لا توجد صفقات تجريبية مسجلة.'}</div>
                  ) : (
                    <div className="chips">
                      {analytics.topSymbolsPaper.map((s: any) => (
                        <span key={s.symbol} className="b b-open num">
                          {s.symbol} ({s.count}) · {Number(s.netPnl || 0) >= 0 ? '+' : ''}
                          {Number(s.netPnl || 0).toFixed(1)}$
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="tile">
                  <div className="row sb" style={{ marginBottom: 6 }}>
                    <span className="l">{isEn ? 'Most Traded Pairs — LIVE' : 'أكثر العملات تداولاً — LIVE (الحقيقي)'}</span>
                    <span className="b b-short">LIVE</span>
                  </div>
                  {(analytics.topSymbolsLive || []).length === 0 ? (
                    <div className="mut" style={{ fontSize: 11 }}>{isEn ? 'No live positions recorded yet.' : 'لا توجد مراكز حقيقية مسجلة.'}</div>
                  ) : (
                    <div className="chips">
                      {analytics.topSymbolsLive.map((s: any) => (
                        <span key={s.symbol} className="b b-short num">
                          {s.symbol} ({s.count}) · {Number(s.netPnl || 0) >= 0 ? '+' : ''}
                          {Number(s.netPnl || 0).toFixed(1)}$
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              {analytics.paperVsLiveSummary && (
                <div className="grid g2" style={{ gap: 12, marginTop: 12 }}>
                  <div className="tile">
                    <div className="l" style={{ marginBottom: 6 }}>{isEn ? 'PAPER Performance Summary' : 'ملخص أداء PAPER'}</div>
                    <div className="kv"><span>{isEn ? 'Win Rate' : 'معدل الفوز'}</span><span className="num">{Number(analytics.paperVsLiveSummary.paper?.winRate || 0).toFixed(1)}%</span></div>
                    <div className="kv"><span>Profit Factor</span><span className="num">{Number(analytics.paperVsLiveSummary.paper?.profitFactor || 0).toFixed(2)}</span></div>
                    <div className="kv"><span>{isEn ? 'Net PnL' : 'صافي الربح'}</span><span className="num">${Number(analytics.paperVsLiveSummary.paper?.realizedPnlUsdt || 0).toFixed(2)}</span></div>
                  </div>
                  <div className="tile">
                    <div className="l" style={{ marginBottom: 6 }}>{isEn ? 'LIVE Performance Summary' : 'ملخص أداء LIVE'}</div>
                    <div className="kv"><span>{isEn ? 'Win Rate' : 'معدل الفوز'}</span><span className="num">{Number(analytics.paperVsLiveSummary.live?.winRate || 0).toFixed(1)}%</span></div>
                    <div className="kv"><span>Profit Factor</span><span className="num">{Number(analytics.paperVsLiveSummary.live?.profitFactor || 0).toFixed(2)}</span></div>
                    <div className="kv"><span>{isEn ? 'Realized Net PnL' : 'صافي الربح المحقق'}</span><span className="num">${Number(analytics.paperVsLiveSummary.live?.realizedPnlUsdt || 0).toFixed(2)}</span></div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 6. VERIFIED FINANCE */}
          {section === 'finance' && (
            <>
              <div className="card cx-card-green">
                <div className="row" style={{ marginBottom: 10 }}>
                  <CreditCard size={17} color="var(--green)" />
                  <h2 style={{ fontSize: 15, margin: 0, fontWeight: 700 }}>
                    {isEn ? 'Verified Revenue Only' : 'المالية والإيرادات الموثقة فقط'}
                  </h2>
                </div>
                <div className="grid g4" style={{ gap: 8, marginBottom: 14 }}>
                  <div className="tile">
                    <div className="l">{isEn ? 'Revenue Today (Paid)' : 'إيراد اليوم (Paid)'}</div>
                    <div className="v pos">${Number(financeSummary?.revenueTodayUsd || 0).toFixed(2)}</div>
                  </div>
                  <div className="tile">
                    <div className="l">{isEn ? 'Revenue This Month (Paid)' : 'إيراد الشهر (Paid)'}</div>
                    <div className="v pos">${Number(financeSummary?.revenueMonthUsd || 0).toFixed(2)}</div>
                  </div>
                  <div className="tile">
                    <div className="l">{isEn ? 'All-Time Verified Revenue' : 'إجمالي الإيراد الموثق'}</div>
                    <div className="v">${Number(financeSummary?.revenueAllTimeUsd || 0).toFixed(2)}</div>
                  </div>
                  <div className="tile">
                    <div className="l">{isEn ? 'Free / Promo Codes ($0 Rev)' : 'أكواد مجانية / ترويجية (0$ إيراد)'}</div>
                    <div className="v">{financeSummary?.freePromoCodesCount ?? 0}</div>
                  </div>
                </div>

                <form onSubmit={handleRecordPayment}>
                  <h4 style={{ fontSize: 13, marginBottom: 8 }}>{isEn ? 'Record Manual Verified Payment' : 'تسجيل دفعة موثقة يدوياً'}</h4>
                  <div className="grid g3" style={{ gap: 8 }}>
                    <div>
                      <label className="f">{isEn ? 'Target User ID' : 'معرّف المستخدم'}</label>
                      <input
                        value={paymentForm.userId}
                        onChange={(e) => setPaymentForm((p) => ({ ...p, userId: e.target.value }))}
                        placeholder="usr-..."
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Payment Type' : 'النوع'}</label>
                      <select
                        value={paymentForm.paymentType}
                        onChange={(e) => setPaymentForm((p) => ({ ...p, paymentType: e.target.value as PaymentType }))}
                      >
                        <option value="Paid">{isEn ? 'Paid (Verified Revenue)' : 'Paid (مدفوع موثق)'}</option>
                        <option value="Promotional">{isEn ? 'Promotional ($0)' : 'Promotional (ترويجي — 0$)'}</option>
                        <option value="Comped">{isEn ? 'Comped ($0)' : 'Comped (إهداء — 0$)'}</option>
                        <option value="Pending">{isEn ? 'Pending' : 'Pending (معلق)'}</option>
                        <option value="Refunded">{isEn ? 'Refunded' : 'Refunded (مسترد)'}</option>
                      </select>
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Amount (USD)' : 'المبلغ (USD)'}</label>
                      <input
                        type="number"
                        step="0.01"
                        value={paymentForm.amountUsd}
                        onChange={(e) => setPaymentForm((p) => ({ ...p, amountUsd: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Transaction Ref' : 'رقم المرجع'}</label>
                      <input
                        value={paymentForm.transactionRef}
                        onChange={(e) => setPaymentForm((p) => ({ ...p, transactionRef: e.target.value }))}
                        placeholder="TXN-..."
                      />
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Plan' : 'الباقة'}</label>
                      <select
                        value={paymentForm.planId}
                        onChange={(e) => setPaymentForm((p) => ({ ...p, planId: e.target.value }))}
                      >
                        <option value="">—</option>
                        {plans.map((pl) => (
                          <option key={pl.id} value={pl.id}>
                            {isEn ? pl.name : pl.nameAr || pl.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="f">{isEn ? 'Notes' : 'ملاحظة'}</label>
                      <input
                        value={paymentForm.notes}
                        onChange={(e) => setPaymentForm((p) => ({ ...p, notes: e.target.value }))}
                        style={{ direction: isEn ? 'ltr' : 'rtl', textAlign: isEn ? 'left' : 'right' }}
                      />
                    </div>
                  </div>
                  <button type="submit" disabled={busy} className="btn pri" style={{ marginTop: 10 }}>
                    {isEn ? 'Record Payment Entry' : 'تسجيل السجل المالي'}
                  </button>
                </form>
              </div>

              <div className="card cx-card-cyan">
                <h3 style={{ marginBottom: 8 }}>{isEn ? `Payment Ledger (${payments.length})` : `سجل المدفوعات (${payments.length})`}</h3>
                <div className="tblw">
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>{isEn ? 'Date' : 'التاريخ'}</th>
                        <th>{isEn ? 'User' : 'المستخدم'}</th>
                        <th>{isEn ? 'Type' : 'النوع'}</th>
                        <th>{isEn ? 'Amount' : 'المبلغ'}</th>
                        <th>{isEn ? 'Source & Ref' : 'المصدر والمرجع'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {payments.map((pay) => (
                        <tr key={pay.id}>
                          <td className="num">{fmtDt(pay.createdAt)}</td>
                          <td className="num">{pay.userId}</td>
                          <td>
                            <span className={`b ${pay.paymentType === 'Paid' ? 'b-open' : 'b-pend'}`}>
                              {pay.paymentType}
                            </span>
                          </td>
                          <td className="num">${Number(pay.amountUsd).toFixed(2)}</td>
                          <td className="num">{pay.paymentSource} {pay.transactionRef ? `· ${pay.transactionRef}` : ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          {/* 7. AUDIT LOGS */}
          {section === 'audit' && (
            <div className="card cx-card-purple">
              <div className="row sb wrap" style={{ marginBottom: 10, gap: 10 }}>
                <div className="row">
                  <ShieldAlert size={17} color="var(--purple)" />
                  <h2 style={{ fontSize: 15, margin: 0, fontWeight: 700 }}>{isEn ? 'Immutable Security Audit Logs' : 'سجل التدقيق الأمني والتنفيذي'}</h2>
                </div>
                <div className="cx-filter-bar" style={{ maxWidth: 520 }}>
                  <input
                    value={auditUserFilter}
                    onChange={(e) => setAuditUserFilter(e.target.value)}
                    placeholder={isEn ? 'Filter by userId' : 'تصفية حسب userId'}
                  />
                  <input
                    value={auditActionFilter}
                    onChange={(e) => setAuditActionFilter(e.target.value)}
                    placeholder={isEn ? 'Filter by action' : 'تصفية حسب الإجراء'}
                  />
                  <button type="button" className="btn sm pri" onClick={fetchFilteredAudit}>
                    {isEn ? 'Search' : 'بحث'}
                  </button>
                </div>
              </div>
              <div className="tblw">
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>{isEn ? 'Date' : 'التاريخ'}</th>
                      <th>{isEn ? 'Actor' : 'الفاعل'}</th>
                      <th>{isEn ? 'Role' : 'الدور'}</th>
                      <th>{isEn ? 'Action' : 'الإجراء'}</th>
                      <th>{isEn ? 'Outcome' : 'النتيجة'}</th>
                      <th>{isEn ? 'Reason' : 'السبب'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {auditLogs.map((l) => (
                      <tr key={l.id}>
                        <td className="num">{fmtDt(l.createdAt)}</td>
                        <td className="num">{l.actorUserId}</td>
                        <td>{l.actorRole}</td>
                        <td className="num">{l.action}</td>
                        <td>
                          <span
                            className={`b ${
                              l.outcome === 'SUCCESS' ? 'b-open' : l.outcome === 'DENIED' || l.outcome === 'ERROR' ? 'b-short' : 'b-pend'
                            }`}
                          >
                            {l.outcome}
                          </span>
                        </td>
                        <td>{l.reason || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 8. ADMIN SECURITY */}
          {section === 'security' && (
            <div className="card cx-card-gold">
              <div className="row" style={{ marginBottom: 8 }}>
                <Lock size={17} color="var(--gold)" />
                <h2 style={{ fontSize: 15, margin: 0, fontWeight: 700 }}>
                  {isEn ? 'Admin Console Security & Passcode' : 'أمان لوحة الإدارة وتدوير كلمة المرور'}
                </h2>
              </div>
              <p className="hint" style={{ marginBottom: 14 }}>
                {isEn
                  ? 'Admin authentication is completely isolated from trader accounts using dedicated HttpOnly sessions.'
                  : 'جلسة المشرف معزولة تماماً عن جلسات المستخدمين وتستخدم ملفات تعريف مشفّرة مستقلة.'}
              </p>

              {envControlled ? (
                <div className="warn" style={{ borderColor: 'rgba(255,209,102,0.4)', color: 'var(--gold)' }}>
                  {isEn
                    ? 'Admin password is currently managed via the server environment configuration (ADMIN_PASSCODE).'
                    : 'كلمة مرور لوحة الإدارة مُدارة حالياً عبر إعدادات الخادم البيئية (ADMIN_PASSCODE). لتغييرها، حدّث القيمة في بيئة التشغيل.'}
                </div>
              ) : (
                <form onSubmit={handleChangePasscode} style={{ maxWidth: 420 }}>
                  <label className="f">{isEn ? 'Current Admin Password' : 'كلمة مرور الإدارة الحالية'}</label>
                  <input
                    type="password"
                    value={currentPassInput}
                    onChange={(e) => setCurrentPassInput(e.target.value)}
                    placeholder="••••••••"
                  />
                  <label className="f">{isEn ? 'New Admin Password (min 8 chars)' : 'كلمة المرور الجديدة (8 أحرف على الأقل)'}</label>
                  <input
                    type="password"
                    value={newPassInput}
                    onChange={(e) => setNewPassInput(e.target.value)}
                    placeholder="••••••••"
                  />
                  <label className="f">{isEn ? 'Confirm New Admin Password' : 'تأكيد كلمة المرور الجديدة'}</label>
                  <input
                    type="password"
                    value={newPassConfirmInput}
                    onChange={(e) => setNewPassConfirmInput(e.target.value)}
                    placeholder="••••••••"
                  />
                  <button type="submit" disabled={busy} className="btn pri" style={{ marginTop: 12 }}>
                    <Lock size={14} />
                    <span>{isEn ? 'Update Admin Password' : 'تحديث كلمة مرور الإدارة'}</span>
                  </button>
                </form>
              )}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
