'use client';

import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Languages,
  Lock,
  Sparkles,
} from 'lucide-react';
import { motion } from 'motion/react';
import type { ResolvedAccessState } from '@/backend/server/subscription-service';

interface ActivationGateProps {
  access: ResolvedAccessState | null;
  onActivated: () => Promise<void>;
}

function getOrCreateDeviceId(): string {
  if (typeof window === 'undefined') return 'web-device';
  try {
    const k = 'cx_device_id';
    let id = window.localStorage.getItem(k);
    if (!id) {
      id = `dev-${Math.random().toString(36).slice(2, 10)}`;
      window.localStorage.setItem(k, id);
    }
    return id;
  } catch {
    return 'web-device';
  }
}

export default function ActivationGate({ access, onActivated }: ActivationGateProps) {
  const [lang, setLang] = useState<'ar' | 'en'>('ar');
  const [code, setCode] = useState('');
  const [displayName, setDisplayName] = useState(access?.profile?.displayName || '');
  const [email, setEmail] = useState(access?.profile?.email || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const isEn = lang === 'en';
  const reason = access?.gateReason || 'NO_SUBSCRIPTION';

  const handleActivate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim()) {
      setError(isEn ? 'Please enter an activation code.' : 'يرجى إدخال كود التفعيل.');
      return;
    }
    setBusy(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const res = await fetch('/api/activation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: code.trim(),
          deviceId: getOrCreateDeviceId(),
          displayName: displayName.trim() || undefined,
          email: email.trim() || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        setError(json.error || (isEn ? 'Invalid activation code.' : 'كود التفعيل غير صالح أو منتهي.'));
        return;
      }
      setSuccessMsg(isEn ? 'Access activated successfully!' : 'تم تفعيل الاشتراك بنجاح! جارٍ فتح المنصة...');
      await onActivated();
    } catch {
      setError(isEn ? 'Connection error while activating.' : 'تعذر الاتصال بالخادم أثناء التفعيل.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      dir={isEn ? 'ltr' : 'rtl'}
      className="min-h-screen flex items-center justify-center p-4"
      style={{
        background:
          'radial-gradient(900px 500px at 80% 0%, rgba(0, 245, 255, 0.12), transparent 60%), radial-gradient(700px 500px at 0% 100%, rgba(191, 0, 255, 0.08), transparent 60%), var(--bg-void)',
      }}
    >
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.22 }}
        className="w-full max-w-lg card"
        style={{ padding: 24, borderColor: 'var(--bd2)' }}
      >
        <div className="row sb" style={{ marginBottom: 18 }}>
          <div className="brand" style={{ fontSize: 18 }}>
            CIPHER X<small>PRO</small>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn sm"
              onClick={() => setLang(isEn ? 'ar' : 'en')}
              title="Language"
            >
              <Languages size={14} />
              <span>{isEn ? 'عربي' : 'EN'}</span>
            </button>
          </div>
        </div>

        <div className="row" style={{ gap: 10, marginBottom: 10 }}>
          <div
            style={{
              width: 40,
              height: 40,
              borderRadius: 10,
              background: 'rgba(0,245,255,0.1)',
              border: '1px solid var(--bd2)',
              display: 'grid',
              placeItems: 'center',
              flexShrink: 0,
            }}
          >
            <Lock size={20} color="var(--cyan)" />
          </div>
          <div>
            <h1 style={{ fontSize: 17, fontWeight: 700, color: 'var(--tx)' }}>
              {isEn ? 'CIPHER X PRO — ACTIVATE YOUR ACCESS' : 'CIPHER X PRO — تفعيل الوصول للمنصة'}
            </h1>
            <p className="hint" style={{ margin: 0 }}>
              {isEn
                ? 'Enter a valid activation code to unlock Paper & Live Trading, Early Entry, and Exchange Integrations.'
                : 'أدخل كود التفعيل الصالح للوصول إلى محرك الإشارات، التداول التجريبي والحقيقي (Binance & MEXC).'}
            </p>
          </div>
        </div>

        <div className="sep" />

        {/* Current Account / Subscription Status Summary */}
        <div className="grid g2" style={{ gap: 8, marginBottom: 14 }}>
          <div className="tile">
            <div className="l">{isEn ? 'Account Status' : 'حالة الحساب'}</div>
            <div
              className="v"
              style={{
                fontSize: 13,
                textAlign: isEn ? 'left' : 'right',
                color:
                  reason === 'BANNED' || reason === 'SUSPENDED'
                    ? 'var(--red)'
                    : reason === 'EXPIRED'
                      ? 'var(--orange)'
                      : 'var(--cyan)',
              }}
            >
              {reason === 'EXPIRED'
                ? isEn
                  ? 'Subscription Expired'
                  : 'اشتراك منتهي'
                : reason === 'SUSPENDED'
                  ? isEn
                    ? 'Account Suspended'
                    : 'الحساب معلق'
                  : reason === 'BANNED'
                    ? isEn
                      ? 'Account Banned'
                      : 'الحساب محظور'
                    : isEn
                      ? 'Awaiting Activation'
                      : 'بانتظار التفعيل'}
            </div>
          </div>
          <div className="tile">
            <div className="l">{isEn ? 'Previous Plan' : 'الباقة السابقة / الحالية'}</div>
            <div className="v" style={{ fontSize: 13, textAlign: isEn ? 'left' : 'right' }}>
              {access?.plan?.name || (isEn ? 'None' : 'لا يوجد اشتراك')}
            </div>
          </div>
        </div>

        {reason === 'EXPIRED' && (
          <div className="warn" style={{ marginBottom: 12 }}>
            <div className="row" style={{ gap: 6 }}>
              <AlertTriangle size={15} />
              <strong>
                {isEn
                  ? 'Your subscription has expired. Your data and settings are safely preserved.'
                  : 'انتهت صلاحية اشتراكك. بياناتك وإعداداتك محفوظة بالكامل.'}
              </strong>
            </div>
            {access && access.openLivePositionsCount > 0 && (
              <div style={{ marginTop: 4, fontSize: 12 }}>
                {isEn
                  ? `Note: You have ${access.openLivePositionsCount} open live position(s) still protected by background SL/TP monitoring.`
                  : `ملاحظة: لديك ${access.openLivePositionsCount} صفقة حقيقية مفتوحة ما زالت محمية بمراقبة الخادم الخلفي.`}
              </div>
            )}
          </div>
        )}

        {(reason === 'SUSPENDED' || reason === 'BANNED') && (
          <div
            className="warn"
            style={{
              marginBottom: 12,
              borderColor: 'rgba(255,45,85,0.45)',
              color: '#ff9eb0',
              background: 'rgba(255,45,85,0.08)',
            }}
          >
            {isEn
              ? 'This account has been suspended or banned by platform administration. Please contact support.'
              : 'تم تعليق أو حظر هذا الحساب من قبل إدارة المنصة. يرجى مراجعة الإدارة.'}
          </div>
        )}

        <form onSubmit={handleActivate}>
          <label className="f">
            {isEn ? 'Activation Code (Required)' : 'كود التفعيل (مطلوب)'}
          </label>
          <div className="row" style={{ gap: 8 }}>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder="CXP-XXXX-XXXX-XXXX"
              disabled={busy || reason === 'BANNED' || reason === 'SUSPENDED'}
              style={{ letterSpacing: 1.5, fontWeight: 600, fontSize: 15 }}
            />
          </div>

          <div className="grid g2" style={{ gap: 8, marginTop: 6 }}>
            <div>
              <label className="f">{isEn ? 'Trader Name (Optional)' : 'اسم المتداول (اختياري)'}</label>
              <input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={isEn ? 'Trader Alpha' : 'مثال: أحمد'}
                style={{ direction: isEn ? 'ltr' : 'rtl', textAlign: isEn ? 'left' : 'right' }}
              />
            </div>
            <div>
              <label className="f">{isEn ? 'Email (Optional)' : 'البريد الإلكتروني (اختياري)'}</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="trader@example.com"
              />
            </div>
          </div>

          {error && (
            <div
              className="warn"
              style={{
                marginTop: 12,
                borderColor: 'rgba(255,45,85,0.5)',
                color: '#ff9eb0',
                background: 'rgba(255,45,85,0.08)',
              }}
            >
              {error}
            </div>
          )}

          {successMsg && (
            <div
              className="warn"
              style={{
                marginTop: 12,
                borderColor: 'rgba(0,255,136,0.45)',
                color: 'var(--green)',
                background: 'rgba(0,255,136,0.08)',
              }}
            >
              <div className="row" style={{ gap: 6 }}>
                <CheckCircle2 size={15} />
                <span>{successMsg}</span>
              </div>
            </div>
          )}

          <button
            type="submit"
            disabled={busy || reason === 'BANNED' || reason === 'SUSPENDED'}
            className="btn pri"
            style={{ width: '100%', marginTop: 16, minHeight: 44 }}
          >
            <KeyRound size={16} />
            <span>
              {busy
                ? isEn
                  ? 'Verifying Code...'
                  : 'جارٍ التحقق من الكود...'
                : isEn
                  ? 'Activate & Enter Platform'
                  : 'تفعيل الاشتراك ودخول المنصة'}
            </span>
          </button>
        </form>

        <div className="sep" style={{ marginTop: 18 }} />
        <div className="row sb wrap" style={{ gap: 8 }}>
          <span className="hint" style={{ fontSize: 11 }}>
            <Sparkles size={12} style={{ display: 'inline', marginInlineEnd: 4 }} />
            {isEn
              ? `Account ID: ${access?.userId || 'new-session'}`
              : `معرّف الحساب: ${access?.userId || 'جلسة جديدة'}`}
          </span>
          <span className="hint" style={{ fontSize: 11 }}>
            {isEn
              ? 'Need an activation code or renewal? Contact your service provider.'
              : 'للحصول على كود تفعيل أو تجديد الاشتراك، تواصل مع مزود الخدمة.'}
          </span>
        </div>
      </motion.div>
    </div>
  );
}
