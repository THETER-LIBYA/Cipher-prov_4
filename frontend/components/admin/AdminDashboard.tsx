'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BarChart2,
  CheckCircle2,
  Copy,
  CreditCard,
  Download,
  KeyRound,
  Languages,
  Layers,
  Lock,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  Server,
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
  SubscriptionPlan,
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

type AdminSection = 'overview' | 'users' | 'plans' | 'codes' | 'analytics' | 'finance' | 'audit' | 'security';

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

export default function AdminDashboard() {
  const [lang, setLang] = useState<'ar' | 'en'>('ar');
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
      if (ov.ok) setOverview(ov);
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
          <div className="mut">جارٍ التحقق من صلاحيات لوحة الإدارة...</div>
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
                <span>{isEn ? 'عربي' : 'EN'}</span>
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
    { id: 'analytics', labelAr: 'التحليلات', labelEn: 'Analytics', icon: <BarChart2 size={16} /> },
    { id: 'finance', labelAr: 'المالية والإيرادات', labelEn: 'Verified Finance', icon: <CreditCard size={16} /> },
    { id: 'audit', labelAr: 'سجل التدقيق الأمني', labelEn: 'Audit Logs', icon: <ShieldAlert size={16} /> },
    { id: 'security', labelAr: 'أمان الإدارة', labelEn: 'Admin Security', icon: <Lock size={16} /> },
  ];

  const kpis = overview?.kpis || {};
  const monitoring = overview?.monitoring || {};
  const analytics = overview?.analytics || {};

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
              <span>{isEn ? 'عربي' : 'EN'}</span>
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
                        ? 'تنبيه: يرجى تشغيل جداول v4 في supabase/schema.sql'
                        : monitoring.supabase?.schemaReady
                          ? 'جميع الجداول جاهزة ✔'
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
                          <th>الوقت</th>
                          <th>المستخدم</th>
                          <th>الإجراء</th>
                          <th>النتيجة</th>
                          <th>السبب</th>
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
                        className="cx-input-rtl"
                        value={userSearch}
                        onChange={(e) => setUserSearch(e.target.value)}
                        placeholder={isEn ? 'Search user ID / email...' : 'بحث بالمعرّف أو البريد...'}
                        style={{ paddingInlineStart: 32 }}
                      />
                      <Search size={14} className="cx-search-icon" />
                    </div>
                    <select value={userStatusFilter} onChange={(e) => setUserStatusFilter(e.target.value as any)}>
                      <option value="all">كل الحالات</option>
                      <option value="active">نشط</option>
                      <option value="suspended">معلق</option>
                      <option value="banned">محظور</option>
                    </select>
                    <select value={userPlanFilter} onChange={(e) => setUserPlanFilter(e.target.value)}>
                      <option value="ALL">كل الباقات</option>
                      <option value="NONE">بدون باقة</option>
                      {plans.map((pl) => (
                        <option key={pl.id} value={pl.id}>
                          {pl.nameAr || pl.name}
                        </option>
                      ))}
                    </select>
                    <select value={userSort} onChange={(e) => setUserSort(e.target.value as any)}>
                      <option value="newest">الأحدث</option>
                      <option value="status">الحالة</option>
                      <option value="mode">الوضع (LIVE أولاً)</option>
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
                        <span>{u.plan?.nameAr || u.plan?.name || 'بدون باقة'}</span>
                        <div className="row" style={{ gap: 4 }}>
                          <span className={`b ${u.profile.role === 'admin' ? 'b-good' : 'b-pend'}`}>{u.profile.role}</span>
                          <span className={`b ${u.profile.status === 'active' ? 'b-open' : 'b-short'}`}>{u.profile.status}</span>
                        </div>
                      </div>
                      <div className="row sb wrap" style={{ gap: 6 }}>
                        <span className="hint num">
                          منصات: {u.connections?.length || 0} ·{' '}
                          {u.liveSnapshotBalanceUsdt != null ? `$${Number(u.liveSnapshotBalanceUsdt).toFixed(2)}` : '—'}
                        </span>
                        <div className="row" style={{ gap: 6 }}>
                          <button type="button" className="btn sm pri" onClick={() => openUserDetail(u.profile.userId)}>
                            تفاصيل
                          </button>
                          {u.profile.status !== 'active' ? (
                            <button type="button" className="btn sm green" onClick={() => handleUserAction(u.profile.userId, 'activate')}>
                              تفعيل
                            </button>
                          ) : (
                            <button type="button" className="btn sm red" onClick={() => handleUserAction(u.profile.userId, 'suspend')}>
                              تعليق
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
                        <th>المستخدم</th>
                        <th>الدور والحالة</th>
                        <th>الباقة والاشتراك</th>
                        <th>الوضع</th>
                        <th>المنصات المربوطة</th>
                        <th>رصيد المنصة (للقراءة فقط)</th>
                        <th>إجراءات</th>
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
                            <div>{u.plan?.nameAr || u.plan?.name || '—'}</div>
                            <div className="mut" style={{ fontSize: 11 }}>
                              {u.subscription ? `${u.subscription.status} · ${fmtDt(u.subscription.expiresAt)}` : 'بدون اشتراك'}
                            </div>
                          </td>
                          <td>
                            <span className={`b ${u.tradingMode === 'LIVE' ? 'b-short' : 'b-open'}`}>
                              {u.tradingMode}
                            </span>
                          </td>
                          <td className="num">{u.connections?.length || 0}</td>
                          <td className="num">
                            {u.liveSnapshotBalanceUsdt != null ? `$${Number(u.liveSnapshotBalanceUsdt).toFixed(2)}` : '—'}
                          </td>
                          <td>
                            <div className="row wrap" style={{ gap: 4 }}>
                              <button type="button" className="btn sm pri" onClick={() => openUserDetail(u.profile.userId)}>
                                تفاصيل
                              </button>
                              {u.profile.status !== 'active' ? (
                                <button type="button" className="btn sm green" onClick={() => handleUserAction(u.profile.userId, 'activate')}>
                                  تفعيل
                                </button>
                              ) : (
                                <button type="button" className="btn sm red" onClick={() => handleUserAction(u.profile.userId, 'suspend')}>
                                  تعليق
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
                    ? `ملف المستخدم التفصيلي: ${selectedUserDetail.profile?.userId}`
                    : 'ملف المستخدم'
                }
                subtitle={selectedUserDetail?.profile?.email || selectedUserDetail?.profile?.displayName || 'إدارة الصلاحيات والاشتراك والمنصات'}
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
                        تمديد الاشتراك (يوم)
                      </button>
                    </div>
                    <div className="row" style={{ gap: 6 }}>
                      <select className="cx-inline-ctrl" value={changePlanInput} onChange={(e) => setChangePlanInput(e.target.value)}>
                        {plans.map((pl) => (
                          <option key={pl.id} value={pl.id}>
                            {pl.nameAr || pl.name} ({pl.durationDays}d)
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
                        تغيير الباقة
                      </button>
                    </div>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => handleUserAction(selectedUserDetail.profile.userId, 'revoke_sessions')}
                    >
                      إبطال جلسات الأجهزة
                    </button>
                    <button
                      type="button"
                      className="btn sm red"
                      onClick={() => handleUserAction(selectedUserDetail.profile.userId, 'ban')}
                    >
                      حظر الحساب
                    </button>
                  </div>

                  <div className="grid g4" style={{ gap: 8, marginBottom: 12 }}>
                    <div className="tile">
                      <div className="l">الأجهزة النشطة</div>
                      <div className="v">{selectedUserDetail.profile?.devices?.length || 0}</div>
                    </div>
                    <div className="tile">
                      <div className="l">الاشتراكات المسجلة</div>
                      <div className="v">{selectedUserDetail.subscriptions?.length || 0}</div>
                    </div>
                    <div className="tile">
                      <div className="l">المراكز / الأوامر الحقيقية</div>
                      <div className="v">
                        {selectedUserDetail.livePositions?.length || 0} / {selectedUserDetail.liveOrders?.length || 0}
                      </div>
                    </div>
                    <div className="tile">
                      <div className="l">رصيد المنصة المقروء</div>
                      <div className="v">
                        {selectedUserDetail.snapshot
                          ? `$${Number(selectedUserDetail.snapshot.totalBalanceUsdt).toFixed(2)}`
                          : '—'}
                      </div>
                    </div>
                  </div>

                  {/* Connected Exchanges (Read-Only, Masked) */}
                  <h4 style={{ fontSize: 13, marginBottom: 6 }}>
                    المنصات المربوطة ({selectedUserDetail.connections?.length || 0})
                  </h4>
                  {selectedUserDetail.connections?.length > 0 ? (
                    <div className="tblw" style={{ marginBottom: 12 }}>
                      <table className="tbl">
                        <thead>
                          <tr>
                            <th>المنصة / السوق</th>
                            <th>المفتاح (مخفي)</th>
                            <th>الحالة</th>
                            <th>الصلاحيات</th>
                            <th>آخر فحص / خطأ</th>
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
                                قراءة:{conn.permissions?.canRead ? '✔' : '✕'} · تداول:{conn.permissions?.canTrade ? '✔' : '✕'} · فيوتشر:{conn.permissions?.canFutures ? '✔' : '✕'}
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
                    <div className="mut" style={{ marginBottom: 12 }}>لا توجد منصات مربوطة.</div>
                  )}

                  {/* Subscriptions & Activation History */}
                  <div className="grid g2" style={{ gap: 10, marginBottom: 12 }}>
                    <div className="tile">
                      <div className="l" style={{ marginBottom: 6 }}>سجل الاشتراكات ({selectedUserDetail.subscriptions?.length || 0})</div>
                      {(selectedUserDetail.subscriptions || []).length === 0 ? (
                        <div className="mut" style={{ fontSize: 11 }}>لا توجد اشتراكات مسجلة.</div>
                      ) : (
                        (selectedUserDetail.subscriptions || []).slice(0, 6).map((s: any) => (
                          <div key={s.id} className="kv" style={{ fontSize: 11 }}>
                            <span>{s.planId} ({s.tierType})</span>
                            <span className="num">{s.status} · ينتهي {fmtDt(s.expiresAt)}</span>
                          </div>
                        ))
                      )}
                    </div>
                    <div className="tile">
                      <div className="l" style={{ marginBottom: 6 }}>أحداث التفعيل ({selectedUserDetail.activationEvents?.length || 0})</div>
                      {(selectedUserDetail.activationEvents || []).length === 0 ? (
                        <div className="mut" style={{ fontSize: 11 }}>لا توجد أحداث تفعيل مسجلة.</div>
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

                  {/* Live Positions & Orders (Read-Only) */}
                  {(selectedUserDetail.livePositions?.length > 0 || selectedUserDetail.liveOrders?.length > 0) && (
                    <div className="tblw" style={{ marginBottom: 12 }}>
                      <h4 style={{ fontSize: 13, marginBottom: 6 }}>
                        المراكز والأوامر الحقيقية (للقراءة فقط)
                      </h4>
                      <table className="tbl">
                        <thead>
                          <tr>
                            <th>الزوج</th>
                            <th>المنصة / الجانب</th>
                            <th>الكمية / السعر</th>
                            <th>الحالة</th>
                            <th>الوقت</th>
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
                      <div className="l" style={{ marginBottom: 6 }}>المدفوعات ({selectedUserDetail.payments?.length || 0})</div>
                      {(selectedUserDetail.payments || []).length === 0 ? (
                        <div className="mut" style={{ fontSize: 11 }}>لا توجد مدفوعات مسجلة.</div>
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
                      <div className="l" style={{ marginBottom: 6 }}>أحدث سجلات التدقيق ({selectedUserDetail.auditLogs?.length || 0})</div>
                      {(selectedUserDetail.auditLogs || []).length === 0 ? (
                        <div className="mut" style={{ fontSize: 11 }}>لا توجد سجلات تدقيق لهذا المستخدم.</div>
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
                      <label className="f">رمز الباقة (Code)</label>
                      <input
                        value={planForm.code || ''}
                        onChange={(e) => setPlanForm((p) => ({ ...p, code: e.target.value.toUpperCase() }))}
                        placeholder="PRO-MONTHLY"
                      />
                    </div>
                    <div>
                      <label className="f">الاسم الإنجليزي</label>
                      <input
                        value={planForm.name || ''}
                        onChange={(e) => setPlanForm((p) => ({ ...p, name: e.target.value }))}
                        placeholder="Pro Live Trader"
                      />
                    </div>
                    <div>
                      <label className="f">الاسم العربي</label>
                      <input
                        value={planForm.nameAr || ''}
                        onChange={(e) => setPlanForm((p) => ({ ...p, nameAr: e.target.value }))}
                        placeholder="احترافي تداول حقيقي"
                        style={{ direction: 'rtl', textAlign: 'right' }}
                      />
                    </div>
                    <div>
                      <label className="f">السعر (USD)</label>
                      <input
                        type="number"
                        value={planForm.priceUsd ?? 49}
                        onChange={(e) => setPlanForm((p) => ({ ...p, priceUsd: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">المدة (أيام)</label>
                      <input
                        type="number"
                        value={planForm.durationDays ?? 30}
                        onChange={(e) => setPlanForm((p) => ({ ...p, durationDays: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">الحد الأقصى للأجهزة</label>
                      <input
                        type="number"
                        value={planForm.maxDevices ?? 2}
                        onChange={(e) => setPlanForm((p) => ({ ...p, maxDevices: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">الحد الأقصى للاستراتيجيات</label>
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
                      <span>{planForm.id ? 'تحديث الباقة' : 'إنشاء وحفظ الباقة'}</span>
                    </button>
                    {planForm.id && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setPlanForm(DEFAULT_PLAN_FORM)}
                      >
                        باقة جديدة / مسح النموذج
                      </button>
                    )}
                  </div>
                </form>
              </div>

              <div className="card cx-card-cyan">
                <h3 style={{ marginBottom: 8 }}>الباقات المتاحة ({plans.length})</h3>
                <div className="tblw">
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>الرمز</th>
                        <th>الاسم</th>
                        <th>السعر / المدة</th>
                        <th>الصلاحيات</th>
                        <th>المنصات</th>
                        <th>تعديل</th>
                      </tr>
                    </thead>
                    <tbody>
                      {plans.map((pl) => (
                        <tr key={pl.id}>
                          <td className="num">{pl.code}</td>
                          <td>{pl.nameAr || pl.name}</td>
                          <td className="num">${pl.priceUsd} / {pl.durationDays}d</td>
                          <td style={{ fontSize: 11 }}>
                            Paper:{pl.allowPaper ? '✔' : '✕'} · Live:{pl.allowLive ? '✔' : '✕'} · Auto:{pl.allowAutoTrade ? '✔' : '✕'}
                          </td>
                          <td className="num">{pl.allowedExchanges.join(', ').toUpperCase()}</td>
                          <td>
                            <button type="button" className="btn sm" onClick={() => setPlanForm(pl)}>
                              تحرير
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
                <div className="row" style={{ marginBottom: 10 }}>
                  <KeyRound size={17} color="var(--purple)" />
                  <h2 style={{ fontSize: 15, margin: 0, fontWeight: 700 }}>
                    {isEn ? 'Generate Single or Bulk Activation Codes' : 'توليد أكواد تفعيل (فردي أو جماعي)'}
                  </h2>
                </div>
                <form onSubmit={handleGenerateCodes}>
                  <div className="grid g4" style={{ gap: 8 }}>
                    <div>
                      <label className="f">الباقة</label>
                      <select
                        value={codeGenForm.planId || plans[0]?.id || ''}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, planId: e.target.value }))}
                      >
                        {plans.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.nameAr || p.name} (${p.priceUsd})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="f">النوع (Tier)</label>
                      <select
                        value={codeGenForm.tierType}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, tierType: e.target.value as CodeTierType }))}
                      >
                        <option value="paid">paid (مدفوع)</option>
                        <option value="trial">trial (تجريبي)</option>
                        <option value="free">free (مجاني/هدية)</option>
                        <option value="vip">vip</option>
                        <option value="custom">custom</option>
                      </select>
                    </div>
                    <div>
                      <label className="f">عدد الأكواد (1-200)</label>
                      <input
                        type="number"
                        min={1}
                        max={200}
                        value={codeGenForm.count}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, count: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">المدة (أيام)</label>
                      <input
                        type="number"
                        min={1}
                        value={codeGenForm.durationDays}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, durationDays: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">أقصى استخدامات للكود</label>
                      <input
                        type="number"
                        min={1}
                        value={codeGenForm.maxUses}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, maxUses: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">أقصى أجهزة</label>
                      <input
                        type="number"
                        min={1}
                        value={codeGenForm.maxDevices}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, maxDevices: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">ربط بمستخدم محدد (اختياري)</label>
                      <input
                        value={codeGenForm.boundUserId}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, boundUserId: e.target.value }))}
                        placeholder="usr-..."
                      />
                    </div>
                    <div>
                      <label className="f">بادئة الكود (Prefix)</label>
                      <input
                        value={codeGenForm.prefix}
                        maxLength={6}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, prefix: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') }))}
                        placeholder="CXP"
                      />
                    </div>
                    <div>
                      <label className="f">تاريخ انتهاء الصلاحية (اختياري)</label>
                      <input
                        type="date"
                        value={codeGenForm.expiresAt}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, expiresAt: e.target.value }))}
                      />
                    </div>
                    <div>
                      <label className="f">ملاحظات</label>
                      <input
                        value={codeGenForm.notes}
                        onChange={(e) => setCodeGenForm((c) => ({ ...c, notes: e.target.value }))}
                        placeholder="دفعة مشتركين"
                        style={{ direction: 'rtl', textAlign: 'right' }}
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
                      <span>السماح بإعادة التفعيل لنفس المستخدم</span>
                    </label>
                    <button type="submit" disabled={busy} className="btn pri">
                      <KeyRound size={14} />
                      <span>توليد الأكواد الآن</span>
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
                        الأكواد المولدة (تظهر لمرة واحدة فقط — لا تُخزن كنص صريح):
                      </strong>
                      <div className="row" style={{ gap: 6 }}>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => {
                            navigator.clipboard?.writeText(generatedOnce.map((g) => g.rawCode).join('\n'));
                            notify('تم نسخ جميع الأكواد ✔');
                          }}
                        >
                          <Copy size={12} />
                          <span>نسخ الكل</span>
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
                          <span>تصدير CSV</span>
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
                  <h3 style={{ margin: 0 }}>سجل الأكواد ({filteredCodes.length})</h3>
                  <div className="cx-filter-bar" style={{ maxWidth: 460 }}>
                    <div className="cx-search-wrap">
                      <input
                        className="cx-input-rtl"
                        value={codeSearch}
                        onChange={(e) => setCodeSearch(e.target.value)}
                        placeholder="بحث بالبادئة أو الباقة..."
                        style={{ paddingInlineStart: 32 }}
                      />
                      <Search size={14} className="cx-search-icon" />
                    </div>
                    <select value={codeStatusFilter} onChange={(e) => setCodeStatusFilter(e.target.value)}>
                      <option value="ALL">كل الحالات</option>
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
                        <th>البادئة (Hash المخزن)</th>
                        <th>الباقة / النوع</th>
                        <th>المدة / الاستخدام / الأجهزة</th>
                        <th>الانتهاء والربط</th>
                        <th>الحالة</th>
                        <th>إجراءات</th>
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
                            {c.expiresAt ? fmtDt(c.expiresAt) : 'مفتوح'} {c.boundUserId ? `· ${c.boundUserId}` : ''}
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
                                  إلغاء (Revoke)
                                </button>
                              )}
                              {c.status === 'SUSPENDED' || c.status === 'REVOKED' ? (
                                <button
                                  type="button"
                                  className="btn sm green"
                                  onClick={() => handleManageCode(c.id, 'activate')}
                                >
                                  تفعيل
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn sm"
                                  onClick={() => handleManageCode(c.id, 'suspend')}
                                >
                                  تعليق
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn sm"
                                onClick={() => handleManageCode(c.id, 'extend', 30)}
                              >
                                +30ي
                              </button>
                              <button
                                type="button"
                                className="btn sm"
                                onClick={() => handleManageCode(c.id, 'regenerate')}
                              >
                                إعادة توليد
                              </button>
                              <button
                                type="button"
                                className="btn sm red"
                                onClick={() => handleManageCode(c.id, 'delete')}
                                title="حذف"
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
                  <div className="l" style={{ marginBottom: 6 }}>المشتركون حسب الباقة</div>
                  {(analytics.plansBreakdown || []).map((pb: any) => (
                    <div key={pb.planId} className="kv">
                      <span>{pb.name} ({pb.code})</span>
                      <span className="num">نشط: {pb.activeSubscribers} · أكواد: {pb.codesIssued}</span>
                    </div>
                  ))}
                </div>
                <div className="tile">
                  <div className="l" style={{ marginBottom: 6 }}>الأكواد حسب النوع</div>
                  {(analytics.codeTiersBreakdown || []).map((tb: any) => (
                    <div key={tb.tierType} className="kv">
                      <span className="num">{tb.tierType}</span>
                      <span className="num">مستخدم {tb.used} / {tb.total}</span>
                    </div>
                  ))}
                </div>
              </div>
              {analytics.topSymbolsLive?.length > 0 && (
                <div style={{ marginTop: 12 }}>
                  <h4 style={{ fontSize: 13 }}>أكثر العملات تداولاً في الوضع الحقيقي</h4>
                  <div className="chips">
                    {analytics.topSymbolsLive.map((s: any) => (
                      <span key={s.symbol} className="b b-open">
                        {s.symbol} ({s.count})
                      </span>
                    ))}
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
                    <div className="l">إيراد اليوم (Paid)</div>
                    <div className="v pos">${Number(financeSummary?.revenueTodayUsd || 0).toFixed(2)}</div>
                  </div>
                  <div className="tile">
                    <div className="l">إيراد الشهر (Paid)</div>
                    <div className="v pos">${Number(financeSummary?.revenueMonthUsd || 0).toFixed(2)}</div>
                  </div>
                  <div className="tile">
                    <div className="l">إجمالي الإيراد الموثق</div>
                    <div className="v">${Number(financeSummary?.revenueAllTimeUsd || 0).toFixed(2)}</div>
                  </div>
                  <div className="tile">
                    <div className="l">أكواد مجانية / ترويجية (0$ إيراد)</div>
                    <div className="v">{financeSummary?.freePromoCodesCount ?? 0}</div>
                  </div>
                </div>

                <form onSubmit={handleRecordPayment}>
                  <h4 style={{ fontSize: 13, marginBottom: 8 }}>تسجيل دفعة موثقة يدوياً</h4>
                  <div className="grid g3" style={{ gap: 8 }}>
                    <div>
                      <label className="f">معرّف المستخدم</label>
                      <input
                        value={paymentForm.userId}
                        onChange={(e) => setPaymentForm((p) => ({ ...p, userId: e.target.value }))}
                        placeholder="usr-..."
                      />
                    </div>
                    <div>
                      <label className="f">النوع</label>
                      <select
                        value={paymentForm.paymentType}
                        onChange={(e) => setPaymentForm((p) => ({ ...p, paymentType: e.target.value as PaymentType }))}
                      >
                        <option value="Paid">Paid (مدفوع موثق)</option>
                        <option value="Promotional">Promotional (ترويجي — 0$)</option>
                        <option value="Comped">Comped (إهداء — 0$)</option>
                        <option value="Pending">Pending (معلق)</option>
                        <option value="Refunded">Refunded (مسترد)</option>
                      </select>
                    </div>
                    <div>
                      <label className="f">المبلغ (USD)</label>
                      <input
                        type="number"
                        step="0.01"
                        value={paymentForm.amountUsd}
                        onChange={(e) => setPaymentForm((p) => ({ ...p, amountUsd: Number(e.target.value) }))}
                      />
                    </div>
                    <div>
                      <label className="f">رقم المرجع</label>
                      <input
                        value={paymentForm.transactionRef}
                        onChange={(e) => setPaymentForm((p) => ({ ...p, transactionRef: e.target.value }))}
                        placeholder="TXN-..."
                      />
                    </div>
                    <div>
                      <label className="f">الباقة</label>
                      <select
                        value={paymentForm.planId}
                        onChange={(e) => setPaymentForm((p) => ({ ...p, planId: e.target.value }))}
                      >
                        <option value="">—</option>
                        {plans.map((pl) => (
                          <option key={pl.id} value={pl.id}>
                            {pl.nameAr || pl.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="f">ملاحظة</label>
                      <input
                        value={paymentForm.notes}
                        onChange={(e) => setPaymentForm((p) => ({ ...p, notes: e.target.value }))}
                        style={{ direction: 'rtl', textAlign: 'right' }}
                      />
                    </div>
                  </div>
                  <button type="submit" disabled={busy} className="btn pri" style={{ marginTop: 10 }}>
                    تسجيل السجل المالي
                  </button>
                </form>
              </div>

              <div className="card cx-card-cyan">
                <h3 style={{ marginBottom: 8 }}>سجل المدفوعات ({payments.length})</h3>
                <div className="tblw">
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>التاريخ</th>
                        <th>المستخدم</th>
                        <th>النوع</th>
                        <th>المبلغ</th>
                        <th>المصدر والمرجع</th>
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
                    placeholder="تصفية حسب userId"
                  />
                  <input
                    value={auditActionFilter}
                    onChange={(e) => setAuditActionFilter(e.target.value)}
                    placeholder="تصفية حسب الإجراء"
                  />
                  <button type="button" className="btn sm pri" onClick={fetchFilteredAudit}>
                    بحث
                  </button>
                </div>
              </div>
              <div className="tblw">
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>التاريخ</th>
                      <th>الفاعل</th>
                      <th>الدور</th>
                      <th>الإجراء</th>
                      <th>النتيجة</th>
                      <th>السبب</th>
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
