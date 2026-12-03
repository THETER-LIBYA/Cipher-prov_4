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
import NeonModal from './NeonModal';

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
      return { ok: false, json: { error: 'Unable to reach live trading server' } };
    } finally {
      setBusy(false);
    }
  };

  const handleSync = async (connId?: string) => {
    const r = await callLiveApi({ action: 'sync_account', connectionId: connId });
    if (r.ok) onToast('Synced live exchange balance & positions ✔', 'info');
    else onToast(r.json?.error || 'Sync failed', 'bad');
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
      onToast('LIVE Trading Mode enabled — all orders now route to your connected exchange!', 'long');
    } else {
      onToast(r.json?.error || 'Pre-flight requirements incomplete for LIVE mode', 'bad');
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
      onToast(r.json?.message || 'Safely switched to PAPER Sandbox mode ✔', 'info');
    } else {
      onToast(r.json?.error || 'Unable to switch to PAPER mode', 'bad');
    }
  };

  const handleEmergencyStop = async () => {
    const r = await callLiveApi({
      action: 'emergency_stop',
      closeOpenPositions: closeOpenOnEmergency,
      reason: 'Manual LIVE EMERGENCY STOP triggered',
    });
    setShowEmergencyModal(false);
    if (r.ok) {
      onToast(
        `LIVE EMERGENCY STOP: New entries blocked, ${r.json.cancelledOrdersCount || 0} pending orders cancelled`,
        'bad'
      );
    } else {
      onToast(r.json?.error || 'Emergency stop failed', 'bad');
    }
  };

  const handleSaveLiveSettings = async (patch?: Partial<LiveTradingSettings>) => {
    const payload = patch || draft || {};
    const r = await callLiveApi({ action: 'update_live_settings', settings: payload });
    if (r.ok) {
      setDraft(null);
      onToast('Live risk settings saved ✔', 'info');
    } else {
      onToast(r.json?.error || 'Failed to save Live settings', 'bad');
    }
  };

  return (
    <div style={{ marginBottom: 14 }}>
      {/* Dual Mode Switcher Card (Strictly Separated PAPER / LIVE) */}
      <div className={`card ${isLive ? 'cx-card-red' : 'cx-card-green'}`}>
        <div className="row sb wrap" style={{ marginBottom: 10 }}>
          <div className="row">
            <ShieldCheck size={18} color={isLive ? 'var(--red)' : 'var(--cyan)'} />
            <h3 style={{ margin: 0, color: isLive ? '#ff8ba0' : 'var(--cyan)' }}>
              TRADING MODE — PAPER / LIVE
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
            PAPER TRADING (Isolated Sandbox)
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
            LIVE TRADING (Real — Binance / MEXC)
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
            <span>LIVE Wallet & Positions ({openLivePositions.length})</span>
          </button>
          <button
            type="button"
            className={`btn sm ${section === 'exchanges' ? 'pri' : ''}`}
            onClick={() => setSection('exchanges')}
          >
            <span>Connected Exchanges ({connections.length})</span>
          </button>
          <button
            type="button"
            className={`btn sm ${section === 'settings' ? 'pri' : ''}`}
            onClick={() => setSection('settings')}
          >
            <span>LIVE Risk Limits</span>
          </button>
          {activeConn && (
            <button
              type="button"
              className="btn sm"
              disabled={busy}
              onClick={() => handleSync(activeConn.id)}
            >
              <RefreshCw size={13} />
              <span>Sync Exchange Account</span>
            </button>
          )}
        </div>

        {isLive && (
          <div className="warn" style={{ marginTop: 10, borderColor: 'rgba(255,45,85,0.5)', color: '#ffb0bf' }}>
            <div className="row sb wrap" style={{ gap: 8 }}>
              <div>
                <strong>LIVE Mode Active ({activeConn?.label || 'Unassigned'}):</strong> Any auto or manual signal trade executes with real funds {activeConn?.isTestnet ? '(Testnet)' : '(Real Funds)'} and stays strictly isolated from Paper simulation.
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
                  <span>{liveSettings?.autoTradeEnabled ? 'Pause Live Auto' : 'Enable Live Auto'}</span>
                </button>
                {liveSettings?.liveEmergencyStopped ? (
                  <button
                    type="button"
                    className="btn sm green"
                    disabled={busy}
                    onClick={() => callLiveApi({ action: 'clear_emergency' })}
                  >
                    Clear Live Emergency Stop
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
      <NeonModal
        open={showLiveConfirmModal}
        onClose={() => setShowLiveConfirmModal(false)}
        title="Mandatory 12-Point Pre-Flight Check Before LIVE Mode"
        subtitle="Switching to LIVE connects signals and execution directly to your exchange account"
        icon={<ShieldAlert size={19} />}
        tone="red"
        maxWidth={680}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setShowLiveConfirmModal(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn pri"
              onClick={() => {
                setShowLiveConfirmModal(false);
                setSection('exchanges');
              }}
            >
              Configure / Sync Exchange First
            </button>
            <button
              type="button"
              className="btn red"
              disabled={busy || !preFlight?.ready}
              onClick={handleConfirmSwitchToLive}
            >
              <CheckCircle2 size={15} />
              <span>I Understand LIVE Risk — Enable LIVE</span>
            </button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="grid g2" style={{ gap: 8 }}>
            {(preFlight?.checks || []).map((chk) => (
              <div
                key={chk.key}
                className="tile"
                style={{
                  borderColor: chk.ok
                    ? chk.severity === 'warning'
                      ? 'var(--gold)'
                      : 'rgba(0,255,136,0.45)'
                    : 'rgba(255,45,85,0.55)',
                }}
              >
                <div className="row sb" style={{ gap: 6 }}>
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
            <div className="card cx-card-gold" style={{ marginBottom: 0, padding: 12, color: '#ffe885', fontSize: 12 }}>
              <b>Switch Blocked:</b> Complete all missing prerequisites (valid exchange API connection, balance sync, or LIVE plan capability) under Connected Exchanges.
            </div>
          )}
        </div>
      </NeonModal>

      {/* Safe LIVE -> PAPER Transition Modal when Open Live Positions Exist */}
      <NeonModal
        open={showPaperSwitchModal}
        onClose={() => setShowPaperSwitchModal(false)}
        title={`Safe Switch from LIVE to PAPER (${openLivePositions.length} open position${openLivePositions.length === 1 ? '' : 's'})`}
        subtitle="New live entries pause immediately while keeping live data strictly isolated"
        icon={<AlertTriangle size={19} />}
        tone="gold"
        maxWidth={500}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setShowPaperSwitchModal(false)}>
              Cancel
            </button>
            <button type="button" className="btn green" disabled={busy} onClick={handleConfirmSwitchToPaper}>
              Confirm Switch to PAPER
            </button>
          </>
        }
      >
        <div className="tog" style={{ borderBottom: 0 }}>
          <div>
            <b>Keep backend SL/TP protection running for open LIVE positions</b>
            <div className="hint">Existing live trades remain protected until closed</div>
          </div>
          <div
            className={`sw ${keepOpenManaged ? 'on' : ''}`}
            onClick={() => setKeepOpenManaged((v) => !v)}
          />
        </div>
      </NeonModal>

      {/* LIVE Emergency Stop Confirmation */}
      <NeonModal
        open={showEmergencyModal}
        onClose={() => setShowEmergencyModal(false)}
        title="Confirm LIVE EMERGENCY STOP"
        subtitle="Halts all live entries immediately and cancels pending exchange orders"
        icon={<AlertOctagon size={19} />}
        tone="red"
        maxWidth={480}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setShowEmergencyModal(false)}>
              Back
            </button>
            <button type="button" className="btn red" disabled={busy} onClick={handleEmergencyStop}>
              <AlertOctagon size={15} />
              <span>Execute LIVE EMERGENCY STOP</span>
            </button>
          </>
        }
      >
        <div className="tog" style={{ borderBottom: 0 }}>
          <div>
            <b>Market-close all open LIVE positions immediately</b>
            <div className="hint">Leave off to keep existing positions protected without forced liquidation</div>
          </div>
          <div
            className={`sw ${closeOpenOnEmergency ? 'on' : ''}`}
            onClick={() => setCloseOpenOnEmergency((v) => !v)}
          />
        </div>
      </NeonModal>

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
        <div className={`card ${isLive ? 'cx-card-red' : 'cx-card-cyan'}`}>
          <div className="row sb wrap" style={{ marginBottom: 8 }}>
            <h3 style={{ margin: 0 }}>
              <Wallet size={16} color={isLive ? 'var(--red)' : 'var(--cyan)'} />
              <span>LIVE EXCHANGE WALLET</span>
            </h3>
            {snapshot && (
              <span className="hint num" style={{ fontSize: 11 }}>
                {snapshot.exchange.toUpperCase()} {snapshot.marketType.toUpperCase()} · Synced {fmtDt(snapshot.lastSyncAt)}
              </span>
            )}
          </div>

          {snapshot ? (
            <>
              <div className="grid g4" style={{ gap: 8, marginBottom: 10 }}>
                <div className="tile">
                  <div className="l">Total Equity (incl. uPnL)</div>
                  <div className="v cy">${Number(snapshot.totalBalanceUsdt ?? 0).toFixed(2)}</div>
                </div>
                <div className="tile">
                  <div className="l">Available Balance</div>
                  <div className="v pos">${Number(snapshot.availableBalanceUsdt ?? 0).toFixed(2)}</div>
                </div>
                <div className="tile">
                  <div className="l">Margin / Deployed</div>
                  <div className="v">${Number(snapshot.marginUsedUsdt ?? 0).toFixed(2)}</div>
                </div>
                <div className="tile">
                  <div className="l">Unrealized PnL</div>
                  <div className={`v ${clsPnL(snapshot.unrealizedPnlUsdt ?? 0)}`}>
                    {Number(snapshot.unrealizedPnlUsdt ?? 0) >= 0 ? '+' : ''}
                    ${Number(snapshot.unrealizedPnlUsdt ?? 0).toFixed(2)}
                  </div>
                </div>
              </div>
              {(() => {
                const liveNet = closedLivePositions.reduce((s, p) => s + Number(p.realizedPnlUsdt || 0), 0);
                const liveWins = closedLivePositions.filter((p) => Number(p.realizedPnlUsdt || 0) > 0).length;
                const liveWr = closedLivePositions.length ? (100 * liveWins) / closedLivePositions.length : 0;
                return (
                  <div className="row wrap hint num" style={{ gap: 10, fontSize: 11.5, marginBottom: 4 }}>
                    <span>
                      Market Spec:{' '}
                      <b className="cy">
                        {snapshot.exchange.toUpperCase()} {snapshot.marketType.toUpperCase()}
                      </b>{' '}
                      {snapshot.marketType === 'spot' ? '(Spot 1x Long-Only)' : '(Tiered Leverage Brackets)'}
                    </span>
                    <span>
                      Closed Live Trades: <b>{closedLivePositions.length}</b> ({liveWr.toFixed(0)}% Win)
                    </span>
                    <span>
                      Realized Live PnL:{' '}
                      <b className={clsPnL(liveNet)}>
                        {liveNet >= 0 ? '+' : ''}${liveNet.toFixed(2)}
                      </b>
                    </span>
                  </div>
                );
              })()}
            </>
          ) : (
            <div className="empty" style={{ padding: 10 }}>
              No live exchange balance synced yet — connect Binance or MEXC under Connected Exchanges.
            </div>
          )}

          {/* Open Live Positions */}
          {openLivePositions.length > 0 && (
            <>
              <div className="sep" />
              <h3 style={{ fontSize: 12.5, marginBottom: 8 }}>
                Open LIVE Positions ({openLivePositions.length})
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
                      <b className={`num ${clsPnL(pos.unrealizedPnlUsdt ?? 0)}`}>
                        {Number(pos.unrealizedPnlUsdt ?? 0) >= 0 ? '+' : ''}
                        ${Number(pos.unrealizedPnlUsdt ?? 0).toFixed(2)}
                      </b>
                    </div>
                    <div className="row wrap hint num" style={{ marginTop: 6, gap: 10, fontSize: 11.5 }}>
                      <span>Entry: {fmtP(pos.entryPrice)}</span>
                      <span>Mark: {fmtP(pos.markPrice)}</span>
                      {pos.stopLoss && <span className="neg">SL: {fmtP(pos.stopLoss)}</span>}
                      {pos.takeProfit && <span className="pos">TP: {fmtP(pos.takeProfit)}</span>}
                      <span>Remaining: {pos.remainingQty}</span>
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
                          Confirming Close on Exchange…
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
                              if (r.ok) onToast(`Closed live position ${pos.symbol} ✔`, 'info');
                              else onToast(r.json?.error || 'Close failed — check status', 'bad');
                            }}
                          >
                            Confirm Exchange Close
                          </button>
                          <button type="button" className="btn sm" onClick={() => setConfirmClosePosId(null)}>
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn sm red"
                          onClick={() => setConfirmClosePosId(pos.id)}
                        >
                          {pos.status === 'CLOSE_FAILED' || pos.status === 'PARTIALLY_CLOSED' || pos.status === 'EMERGENCY'
                            ? 'Retry Exchange Close'
                            : 'Manual Close on Exchange'}
                        </button>
                      )}
                      <button type="button" className="btn sm" onClick={() => onOpenChart(pos.symbol)}>
                        Chart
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
              <summary>Live Orders & Closed Positions ({liveOrders.length} orders · {closedLivePositions.length} closed)</summary>
              <div className="tblw" style={{ marginTop: 8 }}>
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>Symbol</th>
                      <th>Exchange</th>
                      <th>Type</th>
                      <th>Qty</th>
                      <th>Status</th>
                      <th>Time</th>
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
        <div className="card cx-card-gold">
          <h3>
            <ShieldAlert size={16} color="var(--gold)" />
            <span>LIVE Risk & Protection Settings (Isolated from Paper)</span>
          </h3>
          <div className="grid g3" style={{ gap: 8 }}>
            <div>
              <label className="f">Risk Per Trade (%)</label>
              <input
                type="number"
                step="0.1"
                value={eff.riskPct}
                onChange={(e) => setDraft({ ...(draft || {}), riskPct: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">Max Live Leverage</label>
              <input
                type="number"
                value={eff.maxLeverage}
                onChange={(e) => setDraft({ ...(draft || {}), maxLeverage: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">Max Position Size (USDT)</label>
              <input
                type="number"
                value={eff.maxPositionSizeUsdt}
                onChange={(e) => setDraft({ ...(draft || {}), maxPositionSizeUsdt: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">Max Open Positions</label>
              <input
                type="number"
                value={eff.maxOpenPositions}
                onChange={(e) => setDraft({ ...(draft || {}), maxOpenPositions: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">Daily Loss Limit ($)</label>
              <input
                type="number"
                value={eff.dailyLossLimitUsdt}
                onChange={(e) => setDraft({ ...(draft || {}), dailyLossLimitUsdt: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">Max Portfolio Heat (%)</label>
              <input
                type="number"
                step="0.5"
                value={eff.maxPortfolioHeatPct}
                onChange={(e) => setDraft({ ...(draft || {}), maxPortfolioHeatPct: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">Max Allowed Spread (bps)</label>
              <input
                type="number"
                step="0.5"
                value={eff.maxSpreadBps}
                onChange={(e) => setDraft({ ...(draft || {}), maxSpreadBps: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">Liquidation Safety Buffer (%)</label>
              <input
                type="number"
                value={eff.minLiqSafetyPct}
                onChange={(e) => setDraft({ ...(draft || {}), minLiqSafetyPct: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">Symbol Cooldown (seconds)</label>
              <input
                type="number"
                value={eff.cooldownSec}
                onChange={(e) => setDraft({ ...(draft || {}), cooldownSec: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="f">Max Asset Exposure (% Margin)</label>
              <input
                type="number"
                min={5}
                max={100}
                value={eff.maxAssetExposurePct}
                onChange={(e) =>
                  setDraft({ ...(draft || {}), maxAssetExposurePct: Number(e.target.value) })
                }
              />
            </div>
            <div>
              <label className="f">Min 24h Volume ($M)</label>
              <input
                type="number"
                min={0}
                value={Math.round((eff.minVolumeUsdt || 0) / 1e6)}
                onChange={(e) =>
                  setDraft({
                    ...(draft || {}),
                    minVolumeUsdt: Math.max(0, Number(e.target.value)) * 1_000_000,
                  })
                }
              />
            </div>
          </div>

          <div style={{ marginTop: 10 }}>
            <label className="f">
              Allowed LIVE Symbols (comma-separated — leave empty to allow all scanned universe pairs)
            </label>
            <input
              style={{ direction: 'ltr' }}
              placeholder="Empty = all universe pairs (e.g. BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT,XRPUSDT)"
              value={(eff.allowedSymbols || []).join(',')}
              onChange={(e) =>
                setDraft({
                  ...(draft || {}),
                  allowedSymbols: e.target.value
                    .toUpperCase()
                    .split(/[\s,]+/)
                    .map((x) => x.trim())
                    .filter(Boolean)
                    .map((x) => (x.endsWith('USDT') ? x : `${x}USDT`)),
                })
              }
            />
            <div className="row wrap" style={{ gap: 6, marginTop: 6 }}>
              <button
                type="button"
                className="btn sm"
                onClick={() => setDraft({ ...(draft || {}), allowedSymbols: [] })}
              >
                Allow All Scanned Universe (Empty)
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() =>
                  setDraft({
                    ...(draft || {}),
                    allowedSymbols: [
                      'SOLUSDT',
                      'BNBUSDT',
                      'XRPUSDT',
                      'DOGEUSDT',
                      'ADAUSDT',
                      'SUIUSDT',
                      'LINKUSDT',
                      'AVAXUSDT',
                    ],
                  })
                }
              >
                Low-MinNotional ($5) Top Pairs
              </button>
            </div>
          </div>

          {snapshot && Number(snapshot.totalBalanceUsdt ?? 0) > 0 && Number(snapshot.totalBalanceUsdt ?? 0) < 25 && (
            <div
              className="card cx-card-gold"
              style={{ marginTop: 10, marginBottom: 4, padding: '8px 10px', fontSize: 11.5 }}
            >
              <b>Small Account Guidance (${Number(snapshot.totalBalanceUsdt ?? 0).toFixed(2)} USDT):</b> Binance
              Futures enforces ~$95 min notional on BTCUSDT and $20 on ETHUSDT, vs <b>$5</b> on liquid
              altcoins (SOL/BNB/XRP/DOGE/ADA/SUI/LINK). Keep Allowed Symbols empty (or select $5 pairs)
              and ensure Risk % × Equity / SL% exceeds $5 (e.g., 1.5%–2% risk on tight 5m scalp stops).
            </div>
          )}

          <div className="tog" style={{ marginTop: 8 }}>
            <div>
              <b>Keep monitoring open positions after switching back to PAPER</b>
              <div className="hint">Backend SL/TP guard remains active without opening any new live trades</div>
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
            Save LIVE Trading Settings
          </button>
        </div>
      )}
    </div>
  );
}
