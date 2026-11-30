'use client';

import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  Languages,
  Lock,
  Send,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { motion } from 'motion/react';
import type { ResolvedAccessState } from '@/backend/server/subscription-service';
import type { PublicTelegramActivationConfig } from '../../shared/cx-engine/types';

interface ActivationGateProps {
  access: ResolvedAccessState | null;
  onActivated: () => Promise<void>;
  telegramActivation?: PublicTelegramActivationConfig | null;
}

function getSafeTelegramHref(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol === 'https:' && (host === 't.me' || host === 'www.t.me' || host === 'telegram.me')) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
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

export default function ActivationGate({ access, onActivated, telegramActivation }: ActivationGateProps) {
  const [lang, setLang] = useState<'ar' | 'en'>('en');
  const [code, setCode] = useState('');
  const [displayName, setDisplayName] = useState(access?.profile?.displayName || '');
  const [email, setEmail] = useState(access?.profile?.email || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [fetchedTg, setFetchedTg] = useState<PublicTelegramActivationConfig | null>(null);

  useEffect(() => {
    if (telegramActivation) return;
    let active = true;
    fetch('/api/activation?public=1')
      .then((r) => r.json())
      .then((j) => {
        if (active && j?.ok && j.telegramActivation) {
          setFetchedTg(j.telegramActivation);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [telegramActivation]);

  const tgConfig = telegramActivation || fetchedTg;
  const safeTelegramUrl = tgConfig?.enabled ? getSafeTelegramHref(tgConfig.resolvedUrl) : null;
  const cleanSupportHandle = (tgConfig?.supportHandle || '').replace(/^@+/, '').trim();
  const safeSupportUrl = cleanSupportHandle
    ? getSafeTelegramHref(`https://t.me/${cleanSupportHandle}`)
    : null;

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

  const cardTone =
    reason === 'BANNED' || reason === 'SUSPENDED'
      ? 'cx-card-red'
      : reason === 'EXPIRED'
        ? 'cx-card-gold'
        : 'cx-card-cyan';

  return (
    <div
      dir={isEn ? 'ltr' : 'rtl'}
      className="min-h-screen flex items-center justify-center p-4"
      style={{
        background:
          'radial-gradient(960px 540px at 85% 0%, rgba(0, 229, 255, 0.16), transparent 60%), radial-gradient(760px 520px at 5% 95%, rgba(191, 59, 255, 0.14), transparent 60%), var(--bg-void)',
      }}
    >
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.22 }}
        className={`w-full max-w-lg card ${cardTone}`}
        style={{ padding: 24 }}
      >
        <div className="row sb" style={{ marginBottom: 18 }}>
          <div className="row" style={{ gap: 10 }}>
            <svg
              width="34"
              height="34"
              viewBox="0 0 40 40"
              fill="none"
              aria-hidden="true"
              style={{ flexShrink: 0, filter: 'drop-shadow(0 0 10px rgba(0, 229, 255, 0.45))' }}
            >
              <defs>
                <linearGradient id="cx-gate-blue" x1="4" y1="6" x2="34" y2="34" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#00f0ff" />
                  <stop offset="100%" stopColor="#0066ff" />
                </linearGradient>
                <linearGradient id="cx-gate-gold" x1="34" y1="6" x2="6" y2="34" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#ffe14d" />
                  <stop offset="100%" stopColor="#ff7b00" />
                </linearGradient>
              </defs>
              <path d="M5 7L15.5 7L24 19.5L13.5 33H4.5L16.5 19.5L5 7Z" fill="url(#cx-gate-blue)" />
              <path d="M35 7H26L14 21.5L23.5 33H35L23.5 19.5L35 7Z" fill="url(#cx-gate-gold)" />
            </svg>
            <div>
              <div className="brand" style={{ fontSize: 18 }}>
                CIPHER <span className="x-gold">X</span> PRO
              </div>
              <div className="cx-brand-sub">Advanced Trading AI</div>
            </div>
          </div>

          <button
            type="button"
            className="btn sm"
            onClick={() => setLang(isEn ? 'ar' : 'en')}
            title="Language"
          >
            <Languages size={14} />
            <span>{isEn ? 'AR' : 'EN'}</span>
          </button>
        </div>

        <div className="row" style={{ gap: 12, marginBottom: 14 }}>
          <div className={`cx-modal-icon ${reason === 'EXPIRED' ? 'cx-modal-icon-gold' : reason === 'BANNED' || reason === 'SUSPENDED' ? 'cx-modal-icon-red' : 'cx-modal-icon-cyan'}`}>
            {reason === 'BANNED' || reason === 'SUSPENDED' ? <Lock size={20} /> : <ShieldCheck size={20} />}
          </div>
          <div>
            <h1 style={{ fontSize: 16.5, fontWeight: 800, color: '#f4f9ff', margin: 0 }}>
              {isEn ? 'ACTIVATE YOUR ACCESS' : 'تفعيل الوصول إلى CIPHER X PRO'}
            </h1>
            <p className="hint" style={{ margin: 0 }}>
              {isEn
                ? 'Enter a valid activation code to unlock Paper & Live Trading, Early Entry, and Exchange Integrations.'
                : 'أدخل كود التفعيل الصالح للوصول إلى محرك الإشارات، التداول التجريبي والحقيقي (Binance & MEXC).'}
            </p>
          </div>
        </div>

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
          <div className="card cx-card-gold" style={{ marginBottom: 12, padding: 12 }}>
            <div className="row" style={{ gap: 8, color: '#ffe58f' }}>
              <AlertTriangle size={16} />
              <strong style={{ fontSize: 12.5 }}>
                {isEn
                  ? 'Your subscription has expired. Your data and settings are safely preserved.'
                  : 'انتهت صلاحية اشتراكك. بياناتك وإعداداتك محفوظة بالكامل.'}
              </strong>
            </div>
            {access && access.openLivePositionsCount > 0 && (
              <div className="hint" style={{ marginTop: 4 }}>
                {isEn
                  ? `Note: You have ${access.openLivePositionsCount} open live position(s) still protected by background SL/TP monitoring.`
                  : `ملاحظة: لديك ${access.openLivePositionsCount} صفقة حقيقية مفتوحة ما زالت محمية بمراقبة الخادم الخلفي.`}
              </div>
            )}
          </div>
        )}

        {(reason === 'SUSPENDED' || reason === 'BANNED') && (
          <div className="card cx-card-red" style={{ marginBottom: 12, padding: 12, color: '#ffb3c0', fontSize: 12.5 }}>
            {isEn
              ? 'This account has been suspended or banned by platform administration. Please contact support.'
              : 'تم تعليق أو حظر هذا الحساب من قبل إدارة المنصة. يرجى مراجعة الإدارة.'}
          </div>
        )}

        <form onSubmit={handleActivate}>
          <label className="f">
            {isEn ? 'Activation Code (Required)' : 'كود التفعيل (مطلوب)'}
          </label>
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            placeholder="CXP-XXXX-XXXX-XXXX"
            disabled={busy || reason === 'BANNED' || reason === 'SUSPENDED'}
            style={{ letterSpacing: 1.5, fontWeight: 700, fontSize: 15 }}
          />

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
            <div className="card cx-card-red" style={{ marginTop: 12, marginBottom: 0, padding: 10, color: '#ffb3c0', fontSize: 12.5 }}>
              {error}
            </div>
          )}

          {successMsg && (
            <div className="card cx-card-green" style={{ marginTop: 12, marginBottom: 0, padding: 10, color: '#b7ffda', fontSize: 12.5 }}>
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
            style={{ width: '100%', marginTop: 16, minHeight: 46 }}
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

        {(safeTelegramUrl || safeSupportUrl) ? (
          <div
            className="card"
            style={{
              marginTop: 14,
              marginBottom: 0,
              padding: 12,
              background: 'linear-gradient(135deg, rgba(0, 148, 255, 0.14), rgba(0, 229, 255, 0.08))',
              borderColor: 'rgba(0, 229, 255, 0.44)',
            }}
          >
            <div className="row sb wrap" style={{ gap: 8, marginBottom: 8 }}>
              <div className="row" style={{ gap: 7 }}>
                <Bot size={16} style={{ color: 'var(--cyan)' }} />
                <strong style={{ fontSize: 12.5, color: '#eef6ff' }}>
                  {isEn ? 'Official Activation Bot' : 'بوت التفعيل الرسمي'}
                </strong>
              </div>
              {(tgConfig?.botUsername || cleanSupportHandle) && (
                <span className="b b-good mono" style={{ fontSize: 11 }}>
                  @{tgConfig?.botUsername || cleanSupportHandle}
                </span>
              )}
            </div>
            <p className="hint" style={{ fontSize: 11.5, margin: '0 0 10px' }}>
              {safeTelegramUrl
                ? isEn
                  ? tgConfig?.helperTextEn || 'Open our official Telegram bot to request or purchase an activation key.'
                  : tgConfig?.helperTextAr || 'افتح بوت تيليجرام الرسمي لطلب أو شراء كود التفعيل.'
                : isEn
                  ? 'Contact our official Telegram support handle to receive or renew your activation key.'
                  : 'تواصل مع حساب الدعم الرسمي على تيليجرام للحصول على كود التفعيل أو التجديد.'}
            </p>
            <a
              href={safeTelegramUrl || safeSupportUrl!}
              target="_blank"
              rel="noopener noreferrer"
              className="btn green"
              style={{ width: '100%', textDecoration: 'none' }}
            >
              <Send size={15} />
              <span>
                {safeTelegramUrl
                  ? isEn
                    ? tgConfig?.buttonLabelEn || 'Get Activation Code via Telegram Bot'
                    : tgConfig?.buttonLabelAr || 'الحصول على كود التفعيل عبر بوت تيليجرام'
                  : isEn
                    ? `Message @${cleanSupportHandle} on Telegram`
                    : `مراسلة @${cleanSupportHandle} على تيليجرام`}
              </span>
              <ExternalLink size={13} />
            </a>
            {safeTelegramUrl && cleanSupportHandle && (
              <div className="hint mono" style={{ marginTop: 8, fontSize: 11, textAlign: 'center' }}>
                {isEn ? `Support: @${cleanSupportHandle}` : `الدعم الفني: @${cleanSupportHandle}`}
              </div>
            )}
          </div>
        ) : (
          <div
            className="card"
            style={{
              marginTop: 14,
              marginBottom: 0,
              padding: 12,
              background: 'rgba(10, 22, 46, 0.72)',
              borderColor: 'rgba(0, 229, 255, 0.28)',
            }}
          >
            <div className="row sb wrap" style={{ gap: 8 }}>
              <div className="row" style={{ gap: 7 }}>
                <Bot size={16} style={{ color: 'var(--cyan)' }} />
                <strong style={{ fontSize: 12.5, color: '#eef6ff' }}>
                  {isEn ? 'Telegram Activation Bot' : 'بوت التفعيل عبر تيليجرام'}
                </strong>
              </div>
              <span className="b b-watch" style={{ fontSize: 10.5 }}>
                {isEn ? 'Provider Managed' : 'عبر مزود الخدمة'}
              </span>
            </div>
            <p className="hint" style={{ fontSize: 11.5, margin: '6px 0 0' }}>
              {isEn
                ? 'Automated Telegram bot link will appear here once published by your service provider.'
                : 'سيظهر رابط بوت التفعيل الرسمي هنا فور نشره من قبل مزود الخدمة.'}
            </p>
          </div>
        )}

        <div className="sep" style={{ marginTop: 18 }} />
        <div className="row sb wrap" style={{ gap: 8 }}>
          <span className="hint" style={{ fontSize: 11 }}>
            <Sparkles size={12} style={{ display: 'inline', marginInlineEnd: 4, color: 'var(--gold)' }} />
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
