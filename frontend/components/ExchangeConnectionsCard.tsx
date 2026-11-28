'use client';

import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Link2,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Unplug,
} from 'lucide-react';
import type {
  ExchangeConnectionPublic,
  ExchangeId,
  ExchangeMarketType,
} from '@/shared/cx-engine/types';
import { fmtDt } from '@/frontend/client/formatters';
import NeonModal from './NeonModal';

interface ExchangeConnectionsCardProps {
  connections: ExchangeConnectionPublic[];
  allowedExchanges: ExchangeId[];
  allowLive: boolean;
  activeConnectionId: string | null;
  onRefreshLive: () => Promise<void>;
  onSelectActiveConnection?: (connectionId: string) => Promise<void>;
  onToast: (msg: string, kind?: 'long' | 'short' | 'bad' | 'info') => void;
}

const STATUS_AR: Record<string, { label: string; cls: string }> = {
  CONNECTED: { label: 'متصل', cls: 'b-open' },
  CONNECTING: { label: 'جارٍ الاتصال', cls: 'b-good' },
  NOT_CONNECTED: { label: 'غير متصل', cls: 'b-watch' },
  CONNECTION_ERROR: { label: 'خطأ اتصال', cls: 'b-pend' },
  API_INVALID: { label: 'مفتاح API غير صالح', cls: 'b-short' },
  PERMISSION_ERROR: { label: 'خطأ صلاحيات', cls: 'b-short' },
};

export default function ExchangeConnectionsCard({
  connections,
  allowedExchanges,
  allowLive,
  activeConnectionId,
  onRefreshLive,
  onSelectActiveConnection,
  onToast,
}: ExchangeConnectionsCardProps) {
  const [exchange, setExchange] = useState<ExchangeId>('binance');
  const [marketType, setMarketType] = useState<ExchangeMarketType>('futures');
  const [isTestnet, setIsTestnet] = useState(false);
  const [label, setLabel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [testBanner, setTestBanner] = useState<{ ok: boolean; msg: string; warning?: string | null } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const exchangePermitted = allowedExchanges.includes(exchange);

  const handleTestOrSave = async (action: 'test_connection' | 'save_connection') => {
    if (!apiKey.trim() || !apiSecret.trim()) {
      onToast('أدخل API Key و Secret Key أولاً', 'bad');
      return;
    }
    setBusy(true);
    setTestBanner(null);
    try {
      const res = await fetch('/api/exchanges', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          exchange,
          marketType,
          isTestnet: exchange === 'binance' ? isTestnet : false,
          label: label.trim() || undefined,
          apiKey: apiKey.trim(),
          apiSecret: apiSecret.trim(),
        }),
      });
      const json = await res.json();
      const tr = json.testResult;
      if (json.ok) {
        const msg =
          action === 'test_connection'
            ? `تم التحقق بنجاح: ${exchange.toUpperCase()} (${marketType.toUpperCase()})`
            : `تم تشفير وحفظ اتصال ${exchange.toUpperCase()} بأمان ✔`;
        setTestBanner({ ok: true, msg, warning: tr?.permissions?.warning });
        onToast(msg, 'info');
        if (action === 'save_connection') {
          setApiKey('');
          setApiSecret('');
          setLabel('');
        }
        await onRefreshLive();
      } else {
        const errMsg = json.error || tr?.error || 'فشل الاتصال بالمنصة';
        setTestBanner({ ok: false, msg: errMsg, warning: tr?.permissions?.warning });
        onToast(errMsg, 'bad');
      }
    } catch {
      onToast('تعذر الاتصال بخادم المنصة', 'bad');
    } finally {
      setBusy(false);
    }
  };

  const handleRetest = async (connId: string) => {
    setBusy(true);
    try {
      const res = await fetch('/api/exchanges', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'retest_connection', connectionId: connId }),
      });
      const json = await res.json();
      if (json.ok) {
        onToast('نجح فحص الاتصال ومزامنة المنصة ✔', 'info');
      } else {
        onToast(json.error || 'فشل إعادة فحص الاتصال', 'bad');
      }
      await onRefreshLive();
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async (connId: string) => {
    setBusy(true);
    try {
      const res = await fetch('/api/exchanges', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'disconnect', connectionId: connId }),
      });
      const json = await res.json();
      setConfirmDeleteId(null);
      if (json.ok) {
        onToast('تم فصل المنصة ومسح المفاتيح المشفرة', 'info');
        await onRefreshLive();
      } else {
        onToast(json.error || 'تعذر فصل الاتصال', 'bad');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card cx-card-cyan">
      <div className="row sb wrap" style={{ marginBottom: 8 }}>
        <div className="row">
          <Link2 size={17} color="var(--cyan)" />
          <h3 style={{ margin: 0 }}>ربط منصات التداول الرسمية (Binance & MEXC)</h3>
        </div>
        <span className={`b ${allowLive ? 'b-open' : 'b-watch'}`}>
          {allowLive ? 'اشتراك يدعم التداول الحقيقي' : 'تداول حقيقي غير مشمول بالباقة'}
        </span>
      </div>

      <p className="hint" style={{ marginBottom: 10 }}>
        تُشفّر مفاتيح API على الخادم بتشفير AES-256-GCM ولا تُحفظ في المتصفح أو localStorage ولا تظهر بعد الحفظ. يُرجى تعطيل صلاحية السحب (Withdraw) دائماً.
      </p>

      {/* New / Update Exchange Form */}
      <div className="grid g3" style={{ gap: 8 }}>
        <div>
          <label className="f" style={{ marginTop: 0 }}>المنصة</label>
          <select value={exchange} onChange={(e) => setExchange(e.target.value as ExchangeId)}>
            <option value="binance">Binance (Official REST)</option>
            <option value="mexc">MEXC (Official REST)</option>
          </select>
        </div>
        <div>
          <label className="f" style={{ marginTop: 0 }}>نوع السوق</label>
          <select value={marketType} onChange={(e) => setMarketType(e.target.value as ExchangeMarketType)}>
            <option value="futures">العقود الآجلة (Futures)</option>
            <option value="spot">الفوري (Spot)</option>
          </select>
        </div>
        <div>
          <label className="f" style={{ marginTop: 0 }}>اسم تعريفي (اختياري)</label>
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={`${exchange.toUpperCase()} ${marketType.toUpperCase()}`}
            style={{ direction: 'rtl', textAlign: 'right' }}
          />
        </div>
      </div>

      {exchange === 'binance' && (
        <div className="tog" style={{ borderBottom: 0, paddingBottom: 2 }}>
          <div>
            <b>بيئة Binance Testnet (اختبار بدون أموال حقيقية)</b>
            <div className="hint">تُميّز بوضوح ولا تُعامل أبداً كأموال حقيقية</div>
          </div>
          <div className={`sw ${isTestnet ? 'on' : ''}`} onClick={() => setIsTestnet((v) => !v)} />
        </div>
      )}

      {exchange === 'mexc' && (
        <div className="warn" style={{ marginTop: 6 }}>
          ملاحظة MEXC: تعمل فقط ضد API الرسمي الحقيقي (Spot v3 / Contract v1) ولا توفر المنصة بيئة Testnet للتداول (تغذية السوق العامة للقراءة فقط، وللاختبار بدون أموال استخدم Binance Testnet).
        </div>
      )}

      {!exchangePermitted && (
        <div className="warn" style={{ marginTop: 6 }}>
          باقتك الحالية لا تدعم ربط {exchange.toUpperCase()}. يرجى الترقية أو استخدام المنصة المتاحة.
        </div>
      )}

      <div className="grid g2" style={{ gap: 8, marginTop: 8 }}>
        <div>
          <label className="f" style={{ marginTop: 0 }}>API Key</label>
          <input
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="أدخل API Key"
          />
        </div>
        <div>
          <label className="f" style={{ marginTop: 0 }}>API Secret</label>
          <input
            type="password"
            autoComplete="off"
            value={apiSecret}
            onChange={(e) => setApiSecret(e.target.value)}
            placeholder="أدخل Secret Key"
          />
        </div>
      </div>

      {testBanner && (
        <div
          className="warn"
          style={{
            marginTop: 10,
            borderColor: testBanner.ok ? 'rgba(0,255,136,0.45)' : 'rgba(255,45,85,0.45)',
            color: testBanner.ok ? 'var(--green)' : '#ff9eb0',
            background: testBanner.ok ? 'rgba(0,255,136,0.08)' : 'rgba(255,45,85,0.08)',
          }}
        >
          <div className="row" style={{ gap: 6 }}>
            {testBanner.ok ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
            <span>{testBanner.msg}</span>
          </div>
          {testBanner.warning && (
            <div style={{ marginTop: 4, color: 'var(--gold)', fontSize: 11.5 }}>{testBanner.warning}</div>
          )}
        </div>
      )}

      <div className="row wrap" style={{ marginTop: 10, gap: 8 }}>
        <button
          type="button"
          className="btn sm"
          disabled={busy || !exchangePermitted}
          onClick={() => handleTestOrSave('test_connection')}
        >
          <RefreshCw size={13} />
          <span>{busy ? 'جارٍ الفحص…' : 'TEST CONNECTION'}</span>
        </button>
        <button
          type="button"
          className="btn sm pri"
          disabled={busy || !exchangePermitted}
          onClick={() => handleTestOrSave('save_connection')}
        >
          <CheckCircle2 size={13} />
          <span>SAVE CONNECTION (تشفير وحفظ)</span>
        </button>
      </div>

      {/* Saved Connections List */}
      <div className="sep" style={{ marginTop: 14 }} />
      <h3 style={{ fontSize: 12.5, marginBottom: 8 }}>
        الحسابات المربوطة ({connections.length})
      </h3>

      {connections.length === 0 ? (
        <div className="empty" style={{ padding: 12 }}>
          لا توجد حسابات منصات مربوطة حتى الآن.
        </div>
      ) : (
        <div className="grid" style={{ gap: 8 }}>
          {connections.map((c) => {
            const st = STATUS_AR[c.status] || { label: c.status, cls: 'b-watch' };
            const isActive = activeConnectionId === c.id;
            return (
              <div
                key={c.id}
                className="tile"
                style={{
                  padding: 10,
                  borderColor: isActive ? 'var(--cyan)' : 'var(--bd)',
                }}
              >
                <div className="row sb wrap" style={{ gap: 6 }}>
                  <div className="row wrap" style={{ gap: 6 }}>
                    <b style={{ fontSize: 13 }}>{c.label}</b>
                    <span className={`b ${st.cls}`}>{st.label}</span>
                    {c.isTestnet && <span className="b b-pend">TESTNET</span>}
                    {isActive && <span className="b b-strong">الحساب النشط</span>}
                  </div>
                  <span className="num dim" style={{ fontSize: 11.5 }}>
                    {c.apiKeyMasked}
                  </span>
                </div>

                <div className="row wrap hint" style={{ marginTop: 6, gap: 10, fontSize: 11 }}>
                  <span>قراءة: {c.permissions.canRead ? 'نعم' : 'لا'}</span>
                  <span>تداول: {c.permissions.canTrade ? 'نعم' : 'لا'}</span>
                  <span style={{ color: c.permissions.canWithdraw ? 'var(--red)' : 'var(--green)' }}>
                    سحب: {c.permissions.canWithdraw ? 'مفعّل (خطر!)' : 'معطّل (آمن)'}
                  </span>
                  {c.lastConnectedAt && <span>آخر مزامنة: {fmtDt(c.lastConnectedAt)}</span>}
                </div>

                {c.permissions.warning && (
                  <div className="warn" style={{ marginTop: 6, fontSize: 11.5 }}>
                    <ShieldAlert size={13} style={{ display: 'inline', marginInlineEnd: 4 }} />
                    {c.permissions.warning}
                  </div>
                )}
                {c.lastError && (
                  <div className="hint neg" style={{ marginTop: 4 }}>
                    آخر خطأ: {c.lastError}
                  </div>
                )}

                <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
                  {onSelectActiveConnection && !isActive && c.status === 'CONNECTED' && (
                    <button
                      type="button"
                      className="btn sm green"
                      disabled={busy}
                      onClick={() => onSelectActiveConnection(c.id)}
                    >
                      تحديد للحساب الحقيقي
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busy}
                    onClick={() => handleRetest(c.id)}
                  >
                    <RefreshCw size={12} />
                    <span>RE-TEST</span>
                  </button>
                  <button
                    type="button"
                    className="btn sm red"
                    disabled={busy}
                    onClick={() => setConfirmDeleteId(c.id)}
                  >
                    <Unplug size={12} />
                    <span>DISCONNECT</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <NeonModal
        open={Boolean(confirmDeleteId)}
        onClose={() => setConfirmDeleteId(null)}
        title="تأكيد فصل المنصة ومسح المفاتيح المشفرة"
        subtitle="سيتم حذف API Key و Secret المشفرة نهائياً من الخادم"
        icon={<ShieldAlert size={19} />}
        tone="red"
        maxWidth={420}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setConfirmDeleteId(null)}>
              إلغاء
            </button>
            <button
              type="button"
              className="btn red"
              disabled={busy || !confirmDeleteId}
              onClick={() => confirmDeleteId && handleDisconnect(confirmDeleteId)}
            >
              <Trash2 size={14} />
              <span>تأكيد الفصل والحذف</span>
            </button>
          </>
        }
      >
        <div className="card cx-card-red" style={{ marginBottom: 0, padding: 12 }}>
          <div className="hint" style={{ color: '#ffd5de' }}>
            بعد الفصل لن يتمكن النظام من إرسال أي أوامر جديدة لهذه المنصة حتى تقوم بإعادة ربطها.
          </div>
        </div>
      </NeonModal>
    </div>
  );
}
