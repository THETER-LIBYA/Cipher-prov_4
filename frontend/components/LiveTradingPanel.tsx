'use client';

import React, { useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Wallet,
  XCircle,
} from 'lucide-react';
import {
  isLivePositionActive,
  type ExchangeConnectionPublic,
  type LiveAccountSnapshot,
  type LiveOrderRecord,
  type LivePositionRecord,
  type LiveTradingSettings,
} from '@/shared/cx-engine/types';
import type { LivePreFlightReport } from '@/backend/server/live-execution-guard';
import type { ResolvedAccessState } from '@/backend/server/subscription-service';
import { clsPnL, fmtDt, fmtP } from '@/frontend/client/formatters';
import ExchangeConnectionsCard from './ExchangeConnectionsCard';

interface LiveTradingPanelProps {
  access: ResolvedAccessState | null;
  liveSettings: LiveTradingSettings | null;
  connections: ExchangeConnectionPublic[];
  snapshot: LiveAccountSnapshot | null;
  livePositions: LivePositionRecord[];
  liveOrders: LiveOrderRecord[];
  preFlight: LivePreFlightReport | null;
  onRefreshLive: () => Promise<void>;
  onOpenChart: (sym: string) => void;
  onToast: (msg: string, kind?: 'long' | 'short' | 'bad' | 'info') => void;
}

export default function LiveTradingPanel({
  access,
  liveSettings,
  connections,
  snapshot,
  livePositions,
  liveOrders,
  preFlight,
  onRefreshLive,
  onOpenChart,
  onToast,
}: LiveTradingPanelProps) {
  const [busy, setBusy] = useState(false);
  const [showLiveConfirmModal, setShowLiveConfirmModal] = useState(false);
  const [showPaperSwitchModal, setShowPaperSwitchModal] = useState(false);
  const [keepOpenManaged, setKeepOpenManaged] = useState(liveSettings?.manageOpenOnLiveOff ?? true);
  const [showEmergencyModal, setShowEmergencyModal] = useState(false);
  const [closeOpenOnEmergency, setCloseOpenOnEmergency] = useState(false);
  const [confirmClosePosId, setConfirmClosePosId] = useState<string | null>(null);
  const [section, setSection] = useState<'overview' | 'exchanges' | 'settings'>('overview');
  const [draft, setDraft] = useState<Partial<LiveTradingSettings> | null>(null);

  const isLive = liveSettings?.tradingMode === 'LIVE';
  const eff = { ...(liveSettings || {}), ...(draft || {}) } as LiveTradingSettings;
  const openLivePositions = livePositions.filter((p) => isLivePositionActive(p.status));
  const closedLivePositions = livePositions.filter((p) => !isLivePositionActive(p.status));
  const activeConn = connections.find((c) => c.id === liveSettings?.activeConnectionId) || null;

  const callLiveApi = async (payload: Record<string, any>) => {
    setBusy(true);
    try {
      const res = await fetch('/api/live-trading', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      await onRefreshLive();
      return { ok: res.ok && json.ok, json };
    } catch {
      return { ok: false, json: { error: 'تعذر الاتصال بخادم التداول الحقيقي' } };
    } finally {
      setBusy(false);
    }
  };

  const handleSync = async (connId?: string) => {
    const r = await callLiveApi({ action: 'sync_account', connectionId: connId });
    if (r.ok) onToast('تمت مزامنة رصيد ومراكز المنصة الحقيقية ✔', 'info');
    else onToast(r.json?.error || 'فشل المزامنة', 'bad');
  };

  const handleConfirmSwitchToLive = async () => {
    const r = await callLiveApi({
      action: 'switch_mode',
      targetMode: 'LIVE',
      connectionId: liveSettings?.activeConnectionId,
      confirmLive: true,
    });
    if (r.ok) {
      setShowLiveConfirmModal(false);
      onToast('تم تفعيل وضع التداول الحقيقي (LIVE) بنجاح — جميع الصفقات الآن على المنصة المرتبطة!', 'long');
    } else {
      onToast(r.json?.error || 'لم تكتمل شروط التحويل إلى LIVE', 'bad');
    }
  };

  const handleConfirmSwitchToPaper = async () => {
    const r = await callLiveApi({
      action: 'switch_mode',
      targetMode: 'PAPER',
      keepOpenManaged,
    });
    setShowPaperSwitchModal(false);
    if (r.ok) {
      onToast(r.json?.message || 'تم التحويل إلى وضع PAPER التجريبي بأمان ✔', 'info');
    } else {
      onToast(r.json?.error || 'تعذر التحويل إلى PAPER', 'bad');
    }
  };

  const handleEmergencyStop = async () => {
    const r = await callLiveApi({
      action: 'emergency_stop',
      closeOpenPositions: closeOpenOnEmergency,
      reason: 'إيقاف طارئ يدوي للتداول الحقيقي (LIVE EMERGENCY STOP)',
    });
    setShowEmergencyModal(false);
    if (r.ok) {
      onToast(
        `LIVE EMERGENCY STOP: تم حجب الدخول وإلغاء ${r.json.cancelledOrdersCount || 0} أمر معلق`,
        'bad'
      );
    } else {
      onToast(r.json?.error || 'فشل الإيقاف الطارئ', 'bad');
    }
  };

  const handleSaveLiveSettings = async (patch?: Partial<LiveTradingSettings>) => {
    const payload = patch || draft || {};
    const r = await callLiveApi({ action: 'update_live_settings', settings: payload });
    if (r.ok) {
      setDraft(null);
      onToast('تم حفظ إعدادات المخاطرة الحقيقية ✔', 'info');
    } else {
      onToast(r.json?.error || 'تعذر حفظ إعدادات Live', 'bad');
    }
  };

  return (
    <div style={{ marginBottom: 14 }}>
      {/* Dual Mode Switcher Card (Strictly Separated PAPER / LIVE) */}
      <div
        className="card"
        style={{
          borderColor: isLive ? 'rgba(255,45,85,0.55)' : 'var(--bd2)',
          background: isLive
            ? 'linear-gradient(180deg, rgba(45,10,20,0.88), rgba(10,22,40,0.94))'
            : undefined,
        }}
      >
        <div className="row sb wrap" style={{ marginBottom: 10 }}>
          <div className="row">
            <ShieldCheck size={18} color={isLive ? 'var(--red)' : 'var(--cyan)'} />
            <h3 style={{ margin: 0, color: isLive ? '#ff8ba0' : 'var(--cyan)' }}>
              نمط الحساب والتنفيذ (TRADING MODE — PAPER / LIVE)
            </h3>
          </div>
          <div className="row wrap" style={{ gap: 6 }}>
            <span className={`b ${isLive ? 'b-short' : 'b-good'}`}>
              {isLive
                ? activeConn?.isTestnet
                  ? 'LIVE · TESTNET'
                  : 'LIVE REAL ACCOUNT'
                : 'PAPER SIMULATION'}
            </span>
            {liveSettings?.liveEmergencyStopped && (
              <span className="b b-short">LIVE EMERGENCY STOP</span>
            )}
          </div>
        </div>

        <div className="seg" style={{ marginBottom: 10 }}>
          <button
            type="button"
            className={!isLive ? 'on' : ''}
            disabled={busy}
            onClick={() => {
              if (!isLive) return;
              if (openLivePositions.length > 0) {
                setShowPaperSwitchModal(true);
              } else {
                handleConfirmSwitchToPaper();
              }
            }}
          >
            PAPER TRADING (تجريبي معزول)
          </button>
          <button
            type="button"
            className={isLive ? 'on' : ''}
            style={isLive ? { background: 'rgba(255,45,85,0.22)', color: '#ff8ba0' } : undefined}
            disabled={busy}
            onClick={async () => {
              if (isLive) return;
              await onRefreshLive();
              setShowLiveConfirmModal(true);
            }}
          >
            LIVE TRADING (حقيقي — Binance / MEXC)
          </button>
        </div>

        {/* Mode Sub-Navigation */}
        <div className="row wrap" style={{ gap: 6 }}>
          <button
            type="button"
            className={`btn sm ${section === 'overview' ? 'pri' : ''}`}
            onClick={() => setSection('overview')}
          >
            <Wallet size={13} />
            <span>محفظة ومراكز LIVE ({openLivePositions.length})</span>
          </button>
          <button
            type="button"
            className={`btn sm ${section === 'exchanges' ? 'pri' : ''}`}
            onClick={() => setSection('exchanges')}
          >
            <span>المنصات المربوطة ({connections.length})</span>
          </button>
          <button
            type="button"
            className={`btn sm ${section === 'settings' ? 'pri' : ''}`}
            onClick={() => setSection('settings')}
          >
            <span>حدود مخاطر LIVE</span>
          </button>
          {activeConn && (
            <button
              type="button"
              className="btn sm"
              disabled={busy}
              onClick={() => handleSync(activeConn.id)}
            >
              <RefreshCw size={13} />
              <span>مزامنة الحساب الحقيقي</span>
            </button>
          )}
        </div>

        {isLive && (
          <div className="warn" style={{ marginTop: 10, borderColor: 'rgba(255,45,85,0.5)', color: '#ffb0bf' }}>
            <div className="row sb wrap" style={{ gap: 8 }}>
              <div>
                <strong>وضع LIVE نشط ({activeConn?.label || 'غير محدد'}):</strong> أي صفقة آلية أو يدوية من الإشارات تُرسل بأموال حقيقية {activeConn?.isTestnet ? '(Testnet)' : '(Real Funds)'} ولا تمس المحفظة التجريبية نهائياً.
              </div>
              <div className="row wrap" style={{ gap: 6 }}>
                <button
                  type="button"
                  className={`btn sm ${liveSettings?.autoTradeEnabled ? 'red' : 'green'}`}
                  disabled={busy || liveSettings?.liveEmergencyStopped}
                  onClick={() =>
                    handleSaveLiveSettings({ autoTradeEnabled: !liveSettings?.autoTradeEnabled })
                  }
                >
                  {liveSettings?.autoTradeEnabled ? <PauseCircle size={13} /> : <PlayCircle size={13} />}
                  <span>{liveSettings?.autoTradeEnabled ? 'إيقاف الآلي الحقيقي' : 'تفعيل الآلي الحقيقي'}</span>
                </button>
                {liveSettings?.liveEmergencyStopped ? (
                  <button
                    type="button"
                    className="btn sm green"
                    disabled={busy}
                    onClick={() => callLiveApi({ action: 'clear_emergency' })}
                  >
                    رفع الإيقاف الطارئ الحقيقي
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn sm red"
                    disabled={busy}
                    onClick={() => setShowEmergencyModal(true)}
                  >
                    <AlertOctagon size={13} />
                    <span>LIVE EMERGENCY STOP</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 12-Step Pre-Flight Live Activation Modal */}
      {showLiveConfirmModal && (
        <div
          className="card"
          style={{
            borderColor: 'var(--red)',
            background: 'rgba(18, 10, 18, 0.96)',
          }}
        >
          <div className="row sb wrap" style={{ marginBottom: 8 }}>
            <h3 style={{ margin: 0, color: '#ff8ba0' }}>
              <ShieldAlert size={16} />
              فحص الأمان الإلزامي (12 خطوة) قبل التحويل إلى LIVE
            </h3>
            <button type="button" className="btn sm" onClick={() => setShowLiveConfirmModal(false)}>
              إغلاق
            </button>
          </div>

          <p className="hint" style={{ marginBottom: 10 }}>
            التحويل إلى التداول الحقيقي يربط الإشارات والتنفيذ بحسابك الفعلي في المنصة. يجب اجتياز كافة الفحوصات التالية وتأكيد المخاطر يدوياً:
          </p>

          <div className="grid g2" style={{ gap: 6, marginBottom: 10 }}>
            {(preFlight?.checks || []).map((chk) => (
              <div
                key={chk.key}
                className="tile"
                style={{
                  borderColor: chk.ok
                    ? chk.severity === 'warning'
                      ? 'var(--gold)'
                      : 'rgba(0,255,136,0.35)'
                    : 'rgba(255,45,85,0.45)',
                }}
              >
                <div className="row sb" style={{ gap: 4 }}>
                  <span style={{ fontSize: 12, fontWeight: 700 }}>{chk.label}</span>
                  {chk.ok ? (
                    <CheckCircle2 size={14} color={chk.severity === 'warning' ? 'var(--gold)' : 'var(--green)'} />
                  ) : (
                    <XCircle size={14} color="var(--red)" />
                  )}
                </div>
                <div className="hint" style={{ fontSize: 11, marginTop: 3 }}>
                  {chk.detail}
                </div>
              </div>
            ))}
          </div>

          {!preFlight?.ready && (
            <div className="warn" style={{ marginBottom: 10 }}>
              <b>التحويل مرفوض حالياً:</b> استكمل المتطلبات غير المكتملة (مثل ربط منصة صالحة ومزامنة الرصيد أو تفعيل باقة LIVE). يمكنك فتح تبويب «المنصات المربوطة» أدناه لإكمال الربط.
            </div>
          )}

          <div className="row wrap" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn sm red"
              disabled={busy || !preFlight?.ready}
              onClick={handleConfirmSwitchToLive}
            >
              <CheckCircle2 size={14} />
              <span>أوافق وأفهم مخاطر التداول الحقيقي — تفعيل LIVE</span>
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                setShowLiveConfirmModal(false);
                setSection('exchanges');
              }}
            >
              إعداد / مزامنة المنصة أولاً
            </button>
          </div>
        </div>
      )}

      {/* Safe LIVE -> PAPER Transition Modal when Open Live Positions Exist */}
      {showPaperSwitchModal && (
        <div className="card" style={{ borderColor: 'var(--gold)' }}>
          <h3 style={{ color: 'var(--gold)' }}>
            <AlertTriangle size={16} />
            تحويل آمن من LIVE إلى PAPER مع وجود صفقات حقيقية مفتوحة ({openLivePositions.length})
          </h3>
          <p className="hint" style={{ marginBottom: 8 }}>
            عند التحويل إلى PAPER، سيتوقف النظام فوراً عن فتح أي صفقات حقيقية جديدة ولن يخلط صفقات LIVE بمحفظة Paper. ماذا تفضل بشأن المراكز الحقيقية المفتوحة حالياً؟
          </p>
          <div className="tog">
            <div>
              <b>استمرار مراقبة SL / TP الخلفية للمراكز الحقيقية المفتوحة</b>
              <div className="hint">تظل الصفقات محمية بوقف الخسارة وجني الربح حتى إغلاقها</div>
            </div>
            <div
              className={`sw ${keepOpenManaged ? 'on' : ''}`}
              onClick={() => setKeepOpenManaged((v) => !v)}
            />
          </div>
          <div className="row wrap" style={{ marginTop: 10, gap: 8 }}>
            <button type="button" className="btn sm pri" disabled={busy} onClick={handleConfirmSwitchToPaper}>
              تأكيد التحويل إلى PAPER
            </button>
            <button type="button" className="btn sm" onClick={() => setShowPaperSwitchModal(false)}>
              إلغاء
            </button>
          </div>
        </div>
      )}

      {/* LIVE Emergency Stop Confirmation */}
      {showEmergencyModal && (
        <div className="card" style={{ borderColor: 'var(--red)', background: 'rgba(35,8,15,0.95)' }}>
          <h3 style={{ color: '#ff8ba0' }}>
            <AlertOctagon size={16} />
            تأكيد الإيقاف الطارئ الحقيقي (LIVE EMERGENCY STOP)
          </h3>
          <p className="hint" style={{ marginBottom: 8 }}>
            سيوقف هذا الإجراء التداول الحقيقي فوراً ويلغي أوامر الدخول المعلقة على المنصة.
          </p>
          <div className="tog">
            <div>
              <b>إغلاق جميع المراكز الحقيقية المفتوحة فوراً بأمر سوق</b>
              <div className="hint">اتركه معطلاً للإبقاء على المراكز المفتوحة دون تصفية قسرية</div>
            </div>
            <div
              className={`sw ${closeOpenOnEmergency ? 'on' : ''}`}
              onClick={() => setCloseOpenOnEmergency((v) => !v)}
            />
          </div>
          <div className="row wrap" style={{ marginTop: 10, gap: 8 }}>
            <button type="button" className="btn sm red" disabled={busy} onClick={handleEmergencyStop}>
              تنفيذ LIVE EMERGENCY STOP
            </button>
            <button type="button" className="btn sm" onClick={() => setShowEmergencyModal(false)}>
              تراجع
            </button>
          </div>
        </div>
      )}

      {/* Section: Exchanges */}
      {section === 'exchanges' && (
        <ExchangeConnectionsCard
          connections={connections}
          allowedExchanges={access?.capabilities.allowedExchanges || ['binance', 'mexc']}
          allowLive={Boolean(access?.capabilities.allowLive)}
          activeConnectionId={liveSettings?.activeConnectionId || null}
          onRefreshLive={onRefreshLive}
          onSelectActiveConnection={async (connId) => {
            await handleSaveLiveSettings({ activeConnectionId: connId });
            await handleSync(connId);
          }}
          onToast={onToast}
        />
      )}

      {/* Section: Live Wallet / Positions / Orders */}
      {section === 'overview' && (isLive || snapshot || livePositions.length > 0 || liveOrders.length > 0) && (
        <div className="card" style={{ borderColor: isLive ? 'rgba(255,45,85,0.45)' : 'var(--bd)' }}>
          <div className="row sb wrap" style={{ marginBottom: 8 }}>
            <h3 style={{ margin: 0 }}>
              محفظة التداول الحقيقي (LIVE EXCHANGE WALLET)
            </h3>
            {snapshot && (
              <span className="hint num" style={{ fontSize: 11 }}>
                {snapshot.exchange.toUpperCase()} {snapshot.marketType.toUpperCase()} · آخر مزامنة {fmtDt(snapshot.lastSyncAt)}
              </span>
            )}
          </div>

          {snapshot ? (
            <div className="grid g4" style={{ gap: 8, marginBottom: 10 }}>
              <div className="tile">
                <div className="l">إجمالي رصيد المنصة</div>
                <div className="v cy">{snapshot.totalBalanceUsdt.toFixed(2)}$</div>
              </div>
              <div className="tile">
                <div className="l">الرصيد المتاح للتداول</div>
                <div className="v pos">{snapshot.availableBalanceUsdt.toFixed(2)}$</div>
              </div>
              <div className="tile">
                <div className="l">الهامش المحجوز</div>
                <div className="v">{snapshot.marginUsedUsdt.toFixed(2)}$</div>
              </div>
              <div className="tile">
                <div className="l">الربح/الخسارة غير المحققة</div>
                <div className={`v ${clsPnL(snapshot.unrealizedPnlUsdt)}`}>
                  {snapshot.unrealizedPnlUsdt >= 0 ? '+' : ''}
                  {snapshot.unrealizedPnlUsdt.toFixed(2)}$
                </div>
              </div>
            </div>
          ) : (
            <div className="empty" style={{ padding: 10 }}>
              لم تتم مزامنة رصيد منصة حقيقية بعد — اربط Binance أو MEXC من تبويب «المنصات المربوطة».
            </div>
          )}

          {/* Open Live Positions */}
          {openLivePositions.length > 0 && (
            <>
              <div className="sep" />
              <h3 style={{ fontSize: 12.5, marginBottom: 8 }}>
                المراكز الحقيقية المفتوحة ({openLivePositions.length})
              </h3>
              <div className="grid" style={{ gap: 8 }}>
                {openLivePositions.map((pos) => (
                  <div key={pos.id} className="tile" style={{ padding: 10 }}>
                    <div className="row sb wrap" style={{ gap: 6 }}>
                      <div className="row wrap" style={{ gap: 6 }}>
                        <b className="num">{pos.symbol}</b>
                        <span className={`b ${pos.side === 'LONG' ? 'b-long' : 'b-short'}`}>{pos.side}</span>
                        <span className="b b-watch">×{pos.leverage}</span>
                        <span className="b b-good">{pos.exchange.toUpperCase()}</span>
                        {pos.isTestnet && <span className="b b-pend">TESTNET</span>}
                        {pos.status !== 'OPEN' && (
                          <span
                            className={`b ${
                              pos.status === 'EMERGENCY' || pos.status === 'CLOSE_FAILED'
                                ? 'b-short'
                                : 'b-pend'
                            }`}
                          >
                            {pos.status}
                          </span>
                        )}
                        {pos.protectionStatus === 'UNPROTECTED' || pos.protectionStatus === 'PARTIAL_PROTECTION' ? (
                          <span className="b b-short">
                            {pos.protectionStatus}
                            {pos.protectedQty != null ? ` (${pos.protectedQty}/${pos.remainingQty})` : ''}
                          </span>
                        ) : null}
                      </div>
                      <b className={`num ${clsPnL(pos.unrealizedPnlUsdt)}`}>
                        {pos.unrealizedPnlUsdt >= 0 ? '+' : ''}
                        {pos.unrealizedPnlUsdt.toFixed(2)}$
                      </b>
                    </div>
                    <div className="row wrap hint num" style={{ marginTop: 6, gap: 10, fontSize: 11.5 }}>
                      <span>دخول: {fmtP(pos.entryPrice)}</span>
                      <span>Mark: {fmtP(pos.markPrice)}</span>
                      {pos.stopLoss && <span className="neg">SL: {fmtP(pos.stopLoss)}</span>}
                      {pos.takeProfit && <span className="pos">TP: {fmtP(pos.takeProfit)}</span>}
                      <span>المتبقي: {pos.remainingQty}</span>
                      {pos.reconciliationStatus && pos.reconciliationStatus !== 'SYNCED' && (
                        <span style={{ color: 'var(--gold)' }}>{pos.reconciliationStatus}</span>
                      )}
                    </div>
                    {pos.reconciliationNote && (
                      <div className="hint" style={{ fontSize: 11, color: 'var(--gold)', marginTop: 4 }}>
                        {pos.reconciliationNote}
                      </div>
                    )}
                    <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
                      {pos.status === 'CLOSING' ? (
                        <button type="button" className="btn sm" disabled>
                          جارٍ تأكيد الإغلاق على المنصة…
                        </button>
                      ) : confirmClosePosId === pos.id ? (
                        <>
                          <button
                            type="button"
                            className="btn sm red"
                            disabled={busy}
                            onClick={async () => {
                              const r = await callLiveApi({ action: 'close_live_position', positionId: pos.id });
                              setConfirmClosePosId(null);
                              if (r.ok) onToast(`تم إغلاق المركز الحقيقي ${pos.symbol} بالكامل ✔`, 'info');
                              else onToast(r.json?.error || 'فشل الإغلاق — تحقق من الحالة', 'bad');
                            }}
                          >
                            تأكيد إغلاق على المنصة
                          </button>
                          <button type="button" className="btn sm" onClick={() => setConfirmClosePosId(null)}>
                            إلغاء
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn sm red"
                          onClick={() => setConfirmClosePosId(pos.id)}
                        >
                          {pos.status === 'CLOSE_FAILED' || pos.status === 'PARTIALLY_CLOSED' || pos.status === 'EMERGENCY'
                            ? 'إعادة محاولة الإغلاق على المنصة'
                            : 'إغلاق يدوي على المنصة'}
                        </button>
                      )}
                      <button type="button" className="btn sm" onClick={() => onOpenChart(pos.symbol)}>
                        الشارت
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {/* Recent Live Orders & Closed Positions */}
          {(liveOrders.length > 0 || closedLivePositions.length > 0) && (
            <details style={{ marginTop: 10 }}>
              <summary>سجل أوامر وصفقات التداول الحقيقي ({liveOrders.length} أمر · {closedLivePositions.length} مغلقة)</summary>
              <div className="tblw" style={{ marginTop: 8 }}>
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>الرمز</th>
                      <th>المنصة</th>
                      <th>النوع</th>
                      <th>الكمية</th>
                      <th>الحالة</th>
                      <th>الوقت</th>
                    </tr>
                  </thead>
                  <tbody>
                    {liveOrders.slice(0, 20).map((o) => (
                      <tr key={o.id}>
                        <td className="sym">{o.symbol}</td>
                        <td>{o.exchange.toUpperCase()}</td>
                        <td>{o.side} · {o.orderType} ({o.purpose})</td>
                        <td className="num">{o.executedQty || o.qty}</td>
                        <td>
                          <span className={`b ${o.status === 'FILLED' ? 'b-open' : o.status === 'REJECTED' ? 'b-short' : 'b-watch'}`}>
                            {o.status}
                          </span>
                          {o.errorMessage && (
                            <div className="hint neg" style={{ fontSize: 10.5, whiteSpace: 'normal' }}>
                              {o.errorMessage}
                            </div>
                          )}
                        </td>
                        <td className="num">{fmtDt(o.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </div>
      )}

      {/* Section: Live Risk Settings */}
      {section === 'settings' && liveSettings && (
        <div className="card">
          <h3>إعدادات وحماية التداول الحقيقي (معزولة عن Paper)</h3>
          <div className="grid g3" style={{ gap: 8 }}>
            <div>
              <label className="f">المخاطرة لكل صفقة (%)</label>
              <input
                type="number"
                step="0.1"
                value={eff.riskPct}
                onChange={(e) => setDraft({ ...(draft || {}), riskPct: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">أقصى رافعة حقيقية</label>
              <input
                type="number"
                value={eff.maxLeverage}
                onChange={(e) => setDraft({ ...(draft || {}), maxLeverage: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">أقصى حجم صفقة (USDT)</label>
              <input
                type="number"
                value={eff.maxPositionSizeUsdt}
                onChange={(e) => setDraft({ ...(draft || {}), maxPositionSizeUsdt: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">أقصى صفقات مفتوحة</label>
              <input
                type="number"
                value={eff.maxOpenPositions}
                onChange={(e) => setDraft({ ...(draft || {}), maxOpenPositions: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">حد الخسارة اليومي ($)</label>
              <input
                type="number"
                value={eff.dailyLossLimitUsdt}
                onChange={(e) => setDraft({ ...(draft || {}), dailyLossLimitUsdt: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">أقصى حرارة محفظة (%)</label>
              <input
                type="number"
                step="0.5"
                value={eff.maxPortfolioHeatPct}
                onChange={(e) => setDraft({ ...(draft || {}), maxPortfolioHeatPct: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">أقصى سبريد مسموح (bps)</label>
              <input
                type="number"
                step="0.5"
                value={eff.maxSpreadBps}
                onChange={(e) => setDraft({ ...(draft || {}), maxSpreadBps: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">هامش أمان التصفية (%)</label>
              <input
                type="number"
                value={eff.minLiqSafetyPct}
                onChange={(e) => setDraft({ ...(draft || {}), minLiqSafetyPct: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">فترة التهدئة للعملة (ثانية)</label>
              <input
                type="number"
                value={eff.cooldownSec}
                onChange={(e) => setDraft({ ...(draft || {}), cooldownSec: Number(e.target.value) })}
              />
            </div>
          </div>

          <div className="tog" style={{ marginTop: 8 }}>
            <div>
              <b>استمرار حماية المراكز المفتوحة بعد التحويل إلى PAPER</b>
              <div className="hint">مراقبة SL / TP الخلفية بدون فتح أي صفقة جديدة</div>
            </div>
            <div
              className={`sw ${eff.manageOpenOnLiveOff ? 'on' : ''}`}
              onClick={() =>
                setDraft({ ...(draft || {}), manageOpenOnLiveOff: !eff.manageOpenOnLiveOff })
              }
            />
          </div>

          <button
            type="button"
            className="btn pri"
            disabled={busy}
            style={{ marginTop: 10 }}
            onClick={() => handleSaveLiveSettings()}
          >
            حفظ إعدادات التداول الحقيقي
          </button>
        </div>
      )}
    </div>
  );
}
