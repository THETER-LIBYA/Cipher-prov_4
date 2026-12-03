'use client';

import React, { useState } from 'react';
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  BookOpen,
  Cpu,
  Download,
  History,
  Layers,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  Sliders,
  Wallet,
} from 'lucide-react';
import { isN } from '@/shared/cx-engine/indicators';
import NeonModal from './NeonModal';
import type {
  BotSettings,
  EngineLogEntry,
  EqualAllocationPlan,
  ExchangeConnectionPublic,
  ExecutionMode,
  LiveAccountSnapshot,
  LiveOrderRecord,
  LivePositionRecord,
  LiveTradingSettings,
  PaperPosition,
  PaperWallet,
  SmartTpSensitivity,
  WalletLedgerEntry,
  WorkerStatusRecord,
} from '@/shared/cx-engine/types';
import type { LivePreFlightReport } from '@/backend/server/live-execution-guard';
import type { ResolvedAccessState } from '@/backend/server/subscription-service';
import { downloadCsv, downloadJson } from '@/frontend/client/export';
import {
  calcClientPortfolioHeatUsd,
  clsPnL,
  fmtAgo,
  fmtDt,
  fmtP,
  OUT_MAP,
  shortSym,
} from '@/frontend/client/formatters';
import type { CipherClientEngine } from '@/frontend/client/market-engine';
import LiveTradingPanel from './LiveTradingPanel';

interface WalletAutoTabProps {
  engine: CipherClientEngine;
  wallet: PaperWallet | null;
  trades: PaperPosition[];
  ledger: WalletLedgerEntry[];
  botSettings: BotSettings | null;
  engineStatus: any;
  allocation?: EqualAllocationPlan | null;
  workerState?: WorkerStatusRecord | null;
  engineLogs?: EngineLogEntry[];
  access?: ResolvedAccessState | null;
  liveSettings?: LiveTradingSettings | null;
  connections?: ExchangeConnectionPublic[];
  liveSnapshot?: LiveAccountSnapshot | null;
  livePositions?: LivePositionRecord[];
  liveOrders?: LiveOrderRecord[];
  livePreFlight?: LivePreFlightReport | null;
  onRefresh: () => Promise<void>;
  onRefreshLive?: () => Promise<void>;
  onOpenChart: (sym: string) => void;
  onToast: (msg: string, kind?: 'long' | 'short' | 'bad' | 'info') => void;
  tickVersion: number;
}

function fmtUptime(sec?: number | null): string {
  const s = Math.max(0, Math.floor(Number(sec || 0)));
  if (!s) return '0s';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${r}s`;
  return `${r}s`;
}

export default function WalletAutoTab({
  engine,
  wallet,
  trades,
  ledger,
  botSettings,
  engineStatus,
  allocation,
  workerState,
  engineLogs = [],
  access = null,
  liveSettings = null,
  connections = [],
  liveSnapshot = null,
  livePositions = [],
  liveOrders = [],
  livePreFlight = null,
  onRefresh,
  onRefreshLive,
  onOpenChart,
  onToast,
}: WalletAutoTabProps) {
  const [subTab, setSubTab] = useState<'positions' | 'auto' | 'monitor' | 'history'>('positions');
  const [historyFilter, setHistoryFilter] = useState<'all' | 'win' | 'loss' | 'smart'>('all');
  const [saving, setSaving] = useState(false);
  const [confirmEmergency, setConfirmEmergency] = useState(false);
  const [confirmResetTop, setConfirmResetTop] = useState(false);
  const [confirmResetSettings, setConfirmResetSettings] = useState(false);
  const [confirmCloseId, setConfirmCloseId] = useState<string | null>(null);
  const [closingId, setClosingId] = useState<string | null>(null);
  const [capitalDraft, setCapitalDraft] = useState<string>('');
  const [archiveOnReset, setArchiveOnReset] = useState<boolean>(true);
  const [showPaperInLive, setShowPaperInLive] = useState<boolean>(false);
  const isLiveMode = liveSettings?.tradingMode === 'LIVE';

  const [draft, setDraft] = useState<Partial<BotSettings> | null>(null);
  const effectiveSettings = { ...(botSettings || {}), ...(draft || {}) } as BotSettings;
  const activeExecMode: ExecutionMode = isLiveMode
    ? liveSettings?.autoTradeEnabled && !liveSettings?.liveEmergencyStopped
      ? 'AUTO'
      : 'MANUAL'
    : effectiveSettings.executionMode || (effectiveSettings.autoTradeEnabled ? 'AUTO' : 'MANUAL');

  const openPositions = trades.filter((t) => t.status === 'OPEN' || t.status === 'PENDING');
  const closedPositions = trades.filter(
    (t) => t.status === 'CLOSED' || t.status === 'CANCELLED' || t.status === 'LIQUIDATED'
  );

  // Live unrealized PnL using client live mark/last prices or server mark prices
  let totalUnrealized = 0;
  const markMap: Record<string, number> = {};
  for (const pos of openPositions) {
    const rec = engine.rec(pos.symbol);
    const srvMark = engineStatus?.latestMarkPrices?.[pos.symbol]?.mark;
    const mark =
      (isN(rec.mark) && rec.mark > 0 ? rec.mark : undefined) ??
      (isN(srvMark) && srvMark > 0 ? srvMark : undefined) ??
      (isN(rec.price) && rec.price > 0 ? rec.price : undefined) ??
      pos.markPriceLast ??
      pos.entryPrice;
    markMap[pos.symbol] = mark;
    if (pos.status === 'OPEN') {
      const dir = pos.side === 'LONG' ? 1 : -1;
      totalUnrealized += dir * (mark - pos.entryPrice) * pos.remainingQty;
    }
  }

  const equity = (wallet?.balanceUsdt ?? 10000) + totalUnrealized;
  const availableUsdt = Math.max(0, (wallet?.balanceUsdt ?? 10000) - (wallet?.lockedMarginUsdt ?? 0));

  const saveAutoSettings = async (patch: Partial<BotSettings>, clearEmergency = false) => {
    const togglesAuto = patch.executionMode !== undefined || patch.autoTradeEnabled !== undefined;
    const nextAuto = patch.executionMode ? patch.executionMode === 'AUTO' : Boolean(patch.autoTradeEnabled);
    if (isLiveMode && togglesAuto && nextAuto && liveSettings?.liveEmergencyStopped) {
      onToast('Clear LIVE EMERGENCY STOP before enabling LIVE Auto trading', 'bad');
      return;
    }
    setSaving(true);
    try {
      const reqs: Promise<any>[] = [
        fetch('/api/auto-trade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'update_settings', settings: patch, clearEmergency }),
        }).then((r) => r.json()),
      ];
      if (isLiveMode && togglesAuto) {
        reqs.push(
          fetch('/api/live-trading', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'update_live_settings',
              settings: { autoTradeEnabled: nextAuto },
            }),
          }).then((r) => r.json())
        );
      }
      const [json, liveJson] = await Promise.all(reqs);
      if (!json?.ok || (liveJson && !liveJson.ok)) {
        onToast(liveJson?.error || json?.error || 'Failed to save settings', 'bad');
      } else {
        setDraft(null);
        engine.applyServerBotSettings(json.settings);
        onToast(
          isLiveMode && togglesAuto
            ? nextAuto
              ? 'LIVE Auto Execution enabled ✔'
              : 'LIVE Auto Execution paused (MANUAL) ✔'
            : 'Auto-trade & protection settings saved ✔',
          'info'
        );
        await onRefresh();
        if (isLiveMode && togglesAuto) await onRefreshLive?.();
      }
    } catch {
      onToast('Unable to reach server (you may be offline)', 'bad');
    } finally {
      setSaving(false);
    }
  };

  const handleEmergencyStop = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/auto-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'emergency_stop' }),
      });
      const json = await res.json();
      setConfirmEmergency(false);
      if (json.ok) {
        engine.applyServerBotSettings({ executionMode: 'MANUAL', autoTradeEnabled: false });
        onToast(`Emergency stop activated — closed ${json.closedCount} position(s) ✔`, 'bad');
        await onRefresh();
      } else {
        onToast(json.error || 'Emergency stop failed', 'bad');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleRunCycle = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/auto-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'run_cycle' }),
      });
      const json = await res.json();
      if (json.ok) {
        onToast('Backend engine scan cycle completed ✔', 'info');
        await onRefresh();
      } else {
        onToast(json.error || 'Failed to run backend scan cycle', 'bad');
      }
    } catch {
      onToast('Server connection error while running scan cycle', 'bad');
    } finally {
      setSaving(false);
    }
  };

  const handleClosePos = async (pos: PaperPosition) => {
    setClosingId(pos.id);
    try {
      const exitPrice = markMap[pos.symbol] || pos.markPriceLast || pos.entryPrice;
      const res = await fetch('/api/portfolio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'close_position', positionId: pos.id, exitPrice }),
      });
      const json = await res.json();
      if (json.ok) {
        onToast(`Closed ${pos.symbol} position`, 'info');
        await onRefresh();
      } else {
        onToast(json.error || 'Failed to close position', 'bad');
      }
    } catch {
      onToast('Server connection error while closing position', 'bad');
    } finally {
      setClosingId(null);
    }
  };

  const handleResetWallet = async (archiveHistory = true, customCap?: number) => {
    setSaving(true);
    try {
      const res = await fetch('/api/portfolio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'reset_simulation',
          archiveHistory,
          newInitialCapital: customCap,
        }),
      });
      const json = await res.json();
      setConfirmResetTop(false);
      setConfirmResetSettings(false);
      if (json.ok) {
        engine.applyServerBotSettings(undefined, json.wallet?.balanceUsdt);
        onToast(
          archiveHistory
            ? `Simulation reset & history archived (${(json.wallet?.initialBalanceUsdt ?? 10000).toFixed(0)} USDT) ✔`
            : `Wallet reset to ${(json.wallet?.initialBalanceUsdt ?? 10000).toFixed(0)} USDT ✔`,
          'info'
        );
        await onRefresh();
      } else {
        onToast(json.error || 'Failed to reset wallet', 'bad');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSetInitialCapital = async () => {
    const val = Number(capitalDraft || wallet?.initialBalanceUsdt || 10000);
    if (!Number.isFinite(val) || val < 10 || val > 100_000_000) {
      onToast('Enter valid capital between 10 and 100,000,000 USDT', 'bad');
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/portfolio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'set_initial_capital',
          initialCapitalUsdt: val,
        }),
      });
      const json = await res.json();
      if (json.ok) {
        setCapitalDraft('');
        engine.applyServerBotSettings(undefined, json.wallet?.balanceUsdt);
        onToast(`Wallet balance set to ${(json.wallet?.balanceUsdt ?? val).toFixed(2)} USDT (history preserved) ✔`, 'info');
        await onRefresh();
      } else {
        onToast(json.error || 'Failed to update initial capital', 'bad');
      }
    } finally {
      setSaving(false);
    }
  };

  const maxDailyLoss = botSettings
    ? Math.min(
        botSettings.dailyLossLimitUsdt,
        ((wallet?.initialBalanceUsdt ?? 10000) * botSettings.dailyLossLimitPct) / 100
      )
    : 500;

  const portfolioHeatUsd = calcClientPortfolioHeatUsd(openPositions);
  const portfolioHeatPct = equity > 0 ? (portfolioHeatUsd / equity) * 100 : 0;
  const maxHeatPct = botSettings?.maxPortfolioHeatPct ?? 6;
  const marginUtilPct =
    (wallet?.balanceUsdt ?? 10000) > 0
      ? ((wallet?.lockedMarginUsdt ?? 0) / (wallet?.balanceUsdt ?? 10000)) * 100
      : 0;
  const longOpenCount = openPositions.filter((p) => p.side === 'LONG').length;
  const shortOpenCount = openPositions.filter((p) => p.side === 'SHORT').length;
  const maxSameSide = botSettings?.maxSameSidePositions ?? 3;
  const btcCtx = engine.getBtcContext();

  const exportClosedTradesCsv = () => {
    if (!closedPositions.length) {
      onToast('No closed trades to export', 'bad');
      return;
    }
    const headers = ['ID', 'Symbol', 'Side', 'Leverage', 'OrderType', 'Status', 'Entry', 'Exit', 'Qty', 'Fees', 'Slippage', 'Funding', 'NetPnlUsdt', 'R', 'Outcome', 'OpenedAt', 'ClosedAt'];
    const rows = closedPositions.map((t) => [
      t.id,
      t.symbol,
      t.side,
      t.leverage,
      t.orderType,
      t.status,
      t.entryPrice,
      t.exitPrice ?? '',
      t.qty,
      Number(t.feesUsdt.toFixed(4)),
      Number(t.slippageUsdt.toFixed(4)),
      Number(t.fundingUsdt.toFixed(4)),
      Number(t.netPnlUsdt.toFixed(4)),
      t.rMultiple != null ? Number(t.rMultiple.toFixed(3)) : '',
      t.outcome || '',
      t.openedAt,
      t.closedAt || '',
    ]);
    downloadCsv(`cipherx-paper-trades-${new Date().toISOString().slice(0, 10)}.csv`, headers, rows);
    onToast('Trade history exported as CSV ✔', 'info');
  };

  const exportClosedTradesJson = () => {
    if (!closedPositions.length) {
      onToast('No closed trades to export', 'bad');
      return;
    }
    downloadJson(`cipherx-paper-trades-${new Date().toISOString().slice(0, 10)}.json`, {
      wallet,
      trades: closedPositions,
      ledger: ledger.slice(0, 200),
    });
    onToast('Wallet history exported as JSON ✔', 'info');
  };

  return (
    <div>
      <LiveTradingPanel
        access={access}
        liveSettings={liveSettings}
        connections={connections}
        snapshot={liveSnapshot}
        livePositions={livePositions}
        liveOrders={liveOrders}
        preFlight={livePreFlight}
        onRefreshLive={onRefreshLive || onRefresh}
        onOpenChart={onOpenChart}
        onToast={onToast}
      />

      {isLiveMode && (
        <div className="card cx-card-purple" style={{ padding: '12px 14px' }}>
          <div className="row sb wrap" style={{ gap: 10 }}>
            <div style={{ flex: '1 1 260px' }}>
              <div className="row" style={{ gap: 7 }}>
                <ShieldCheck size={16} color="var(--cyan)" />
                <strong style={{ fontSize: 13 }}>
                  Paper Sandbox Paused · Adaptive Model Trained on Paper Active
                </strong>
              </div>
              <div className="hint" style={{ marginTop: 4 }}>
                LIVE mode owns Wallet & execution. Historical Paper telemetry continues calibrating adaptive entry filters and risk multipliers without mixing balances or placing paper distractions.
              </div>
            </div>
            <button
              type="button"
              className="btn sm"
              onClick={() => setShowPaperInLive((v) => !v)}
            >
              {showPaperInLive ? 'Hide Paper Sandbox' : 'Inspect Paper Sandbox (Paused)'}
            </button>
          </div>
        </div>
      )}

      {(!isLiveMode || showPaperInLive) && (
        <>
      {/* Portfolio Summary Header Card */}
      <div className="card cx-card-green">
        <div className="row sb wrap" style={{ marginBottom: 10 }}>
          <div className="row">
            <Wallet size={18} color="var(--green)" />
            <h3 style={{ margin: 0 }}>Paper Wallet & Protection (Paper Trading)</h3>
          </div>
          <div className="row wrap">
            <span
              className={`b ${
                botSettings?.emergencyStopped
                  ? 'b-short'
                  : botSettings?.autoTradeEnabled
                    ? 'b-open'
                    : 'b-watch'
              }`}
            >
              {botSettings?.emergencyStopped
                ? 'Emergency Stop Active'
                : botSettings?.autoTradeEnabled
                  ? '24/7 Auto-Engine Running'
                  : 'Auto-Trading Paused'}
            </span>
          </div>
        </div>

        <div className="grid g4" style={{ gap: 8 }}>
          <div className="tile">
            <div className="l">Portfolio Equity</div>
            <div className="v cy">{equity.toFixed(2)}$</div>
          </div>
          <div className="tile">
            <div className="l">Realized Balance</div>
            <div className="v">{(wallet?.balanceUsdt ?? 10000).toFixed(2)}$</div>
            <div className="hint num" style={{ fontSize: 10.5, marginTop: 2 }}>
              Avail {availableUsdt.toFixed(0)}$
            </div>
          </div>
          <div className="tile">
            <div className="l">Unrealized PnL</div>
            <div className={`v ${clsPnL(totalUnrealized)}`}>
              {totalUnrealized >= 0 ? '+' : ''}
              {totalUnrealized.toFixed(2)}$
            </div>
          </div>
          <div className="tile">
            <div className="l">Daily Net PnL</div>
            <div className={`v ${clsPnL(wallet?.dailyPnlUsdt)}`}>
              {(wallet?.dailyPnlUsdt ?? 0) >= 0 ? '+' : ''}
              {(wallet?.dailyPnlUsdt ?? 0).toFixed(2)}$
            </div>
          </div>
          <div className="tile">
            <div className="l">Locked Margin</div>
            <div className="v">{(wallet?.lockedMarginUsdt ?? 0).toFixed(2)}$</div>
          </div>
          <div className="tile">
            <div className="l">Cumulative Realized PnL</div>
            <div className={`v ${clsPnL(wallet?.realizedPnlUsdt)}`}>
              {(wallet?.realizedPnlUsdt ?? 0) >= 0 ? '+' : ''}
              {(wallet?.realizedPnlUsdt ?? 0).toFixed(2)}$
            </div>
          </div>
          <div className="tile">
            <div className="l">Fees Paid</div>
            <div className="v neg">-{(wallet?.totalFeesUsdt ?? 0).toFixed(2)}$</div>
          </div>
          <div className="tile">
            <div className="l">Net Funding</div>
            <div className={`v ${clsPnL(wallet?.totalFundingUsdt)}`}>
              {(wallet?.totalFundingUsdt ?? 0) >= 0 ? '+' : ''}
              {(wallet?.totalFundingUsdt ?? 0).toFixed(2)}$
            </div>
          </div>
        </div>

        {/* Portfolio Risk Radar */}
        <div className="sep" />
        <div className="grid g4" style={{ gap: 8 }}>
          <div className="tile">
            <div className="l">Portfolio Heat</div>
            <div className={`v ${portfolioHeatPct >= maxHeatPct * 0.85 ? 'neg' : 'cy'}`} style={{ fontSize: 13.5 }}>
              {portfolioHeatPct.toFixed(1)}% / {maxHeatPct}%{' '}
              <span className="dim">({portfolioHeatUsd.toFixed(0)}$)</span>
            </div>
          </div>
          <div className="tile">
            <div className="l">Margin Utilization</div>
            <div className={`v ${marginUtilPct >= 75 ? 'neg' : ''}`} style={{ fontSize: 13.5 }}>
              {marginUtilPct.toFixed(1)}%
            </div>
          </div>
          <div className="tile">
            <div className="l">Directional Balance (Max ×{maxSameSide})</div>
            <div className="v" style={{ fontSize: 13.5 }}>
              <span className="pos">{longOpenCount}L</span> / <span className="neg">{shortOpenCount}S</span>
            </div>
          </div>
          <div className="tile">
            <div className="l">BTC Macro Guard</div>
            <div className="v" style={{ fontSize: 12 }}>
              {botSettings?.btcFilterEnabled === false
                ? 'Disabled'
                : btcCtx
                  ? btcCtx.detail
                  : 'Active on Server'}
            </div>
          </div>
        </div>

        {/* Execution Mode Toggle (MANUAL vs AUTO) + Controls */}
        <div className="sep" />
        <div className="row sb wrap" style={{ gap: 10, marginBottom: 8 }}>
          <div style={{ flex: 1, minWidth: 230 }}>
            <div className="hint" style={{ marginBottom: 4 }}>
              Execution Mode:{' '}
              <b className={activeExecMode === 'AUTO' ? 'pos' : 'gold'}>
                {activeExecMode === 'AUTO' ? 'AUTO — Automated Trading' : 'MANUAL — Signals Only'}
              </b>
            </div>
            <div className="seg">
              <button
                type="button"
                className={activeExecMode === 'MANUAL' ? 'on' : ''}
                disabled={saving}
                onClick={() =>
                  saveAutoSettings({ executionMode: 'MANUAL', autoTradeEnabled: false })
                }
              >
                MANUAL
              </button>
              <button
                type="button"
                className={activeExecMode === 'AUTO' ? 'on' : ''}
                disabled={saving}
                onClick={() =>
                  saveAutoSettings({ executionMode: 'AUTO', autoTradeEnabled: true }, true)
                }
              >
                AUTO 24/7
              </button>
            </div>
          </div>

          <div className="row wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn sm"
              disabled={saving}
              onClick={handleRunCycle}
            >
              <RefreshCw size={14} />
              <span>Run Scan Cycle</span>
            </button>

            {(isLiveMode ? liveSettings?.autoTradeEnabled : botSettings?.autoTradeEnabled) && (
              <button
                type="button"
                className="btn sm"
                disabled={saving}
                onClick={() =>
                  saveAutoSettings({ executionMode: 'MANUAL', autoTradeEnabled: false })
                }
                title="Stops opening new trades while keeping protection active on open positions"
              >
                <PauseCircle size={14} />
                <span>Pause Auto</span>
              </button>
            )}

            <button
              type="button"
              className="btn sm red"
              disabled={saving}
              onClick={() => setConfirmEmergency(true)}
              title="Stops engine and immediately closes all positions and pending orders"
            >
              <AlertOctagon size={14} />
              <span>Emergency Stop</span>
            </button>
          </div>
        </div>

        <div className="hint" style={{ marginTop: 4 }}>
          {activeExecMode === 'MANUAL'
            ? 'Manual Mode: Generates signals and analytics without auto-opening trades — stops, targets, and smart profit protection remain active on open positions.'
            : 'Auto Mode: Evaluates only fresh valid signals after activation (never pulls stale history), allocates capital equally, and respects daily loss limits.'}
        </div>

        <div className="hint" style={{ marginTop: 6 }}>
          <ShieldCheck size={13} style={{ display: 'inline', marginInlineEnd: 4 }} />
          Stop precedes liquidation by at least {botSettings?.minLiqSafetyPct ?? 25}% safety buffer · Active
          Daily Loss Limit: -{maxDailyLoss.toFixed(2)}$ · Server Heartbeat:{' '}
          {(workerState?.lastHeartbeatAt || engineStatus?.lastHeartbeatAt)
            ? fmtAgo(workerState?.lastHeartbeatAt || engineStatus?.lastHeartbeatAt)
            : 'Connecting'}
        </div>
      </div>

      {/* Equal Capital Allocation & Virtual Capital Control Card */}
      <div className="card cx-card-cyan">
        <div className="row sb wrap" style={{ marginBottom: 8 }}>
          <div className="row">
            <Layers size={16} color="var(--cyan)" />
            <h3 style={{ margin: 0 }}>Equal Capital Allocation & Virtual Capital Manager</h3>
          </div>
          <span className={`b ${allocation?.equalAllocationEnabled !== false ? 'b-open' : 'b-watch'}`}>
            {allocation?.equalAllocationEnabled !== false ? 'Equal Allocation Active' : 'Dynamic Sizing'}
          </span>
        </div>

        {allocation && (
          <div className="grid g4" style={{ gap: 8, marginBottom: 10 }}>
            <div className="tile">
              <div className="l">Sleeve Allocation</div>
              <div className="v cy">{allocation.perPositionSleeveUsdt.toFixed(2)}$</div>
            </div>
            <div className="tile">
              <div className="l">Cash Reserve ({allocation.cashReservePct}%)</div>
              <div className="v gold">{allocation.reservedCashUsdt.toFixed(2)}$</div>
            </div>
            <div className="tile">
              <div className="l">Available Slots / Max</div>
              <div className="v">
                {allocation.availableSleevesCount} / {allocation.maxOpenPositions}
              </div>
            </div>
            <div className="tile">
              <div className="l">Max Risk / Trade ({effectiveSettings.riskPct ?? 1}%)</div>
              <div className="v neg">-{allocation.maxPositionRiskUsd.toFixed(2)}$</div>
            </div>
          </div>
        )}

        <div className="row wrap" style={{ gap: 8, alignItems: 'flex-end' }}>
          <div style={{ flex: 1, minWidth: 190 }}>
            <label className="f" style={{ marginTop: 0 }}>
              Virtual Capital (Current: {(wallet?.initialBalanceUsdt ?? 10000).toFixed(0)} USDT
              {wallet?.simulationRunId ? ` · Run ${wallet.simulationRunId.slice(-6)}` : ''})
            </label>
            <input
              type="number"
              min={10}
              step={100}
              placeholder={String(wallet?.initialBalanceUsdt ?? 10000)}
              value={capitalDraft}
              onChange={(e) => setCapitalDraft(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="btn sm pri"
            disabled={saving}
            onClick={handleSetInitialCapital}
          >
            <PlayCircle size={14} />
            <span>Save Capital (Keep History)</span>
          </button>
          <button
            type="button"
            className="btn sm red"
            disabled={saving}
            onClick={() => setConfirmResetTop(true)}
          >
            <RotateCcw size={13} />
            <span>Reset Simulation</span>
          </button>
        </div>
      </div>

      {/* Sub-navigation */}
      <div className="seg" style={{ marginBottom: 12 }}>
        <button
          type="button"
          className={subTab === 'positions' ? 'on' : ''}
          onClick={() => setSubTab('positions')}
        >
          Open Positions ({openPositions.length})
        </button>
        <button
          type="button"
          className={subTab === 'auto' ? 'on' : ''}
          onClick={() => setSubTab('auto')}
        >
          Auto-Trade & Risk
        </button>
        <button
          type="button"
          className={subTab === 'monitor' ? 'on' : ''}
          onClick={() => setSubTab('monitor')}
        >
          Monitor & Logs ({engineLogs.length})
        </button>
        <button
          type="button"
          className={subTab === 'history' ? 'on' : ''}
          onClick={() => setSubTab('history')}
        >
          Trade History ({closedPositions.length})
        </button>
      </div>

      {/* Positions View */}
      {subTab === 'positions' && (
        <div>
          {openPositions.length === 0 ? (
            <div className="card cx-card-purple empty">
              No open paper positions right now. You can open a paper trade from any signal card or
              enable 24/7 Auto-Trading above.
            </div>
          ) : (
            <div className="cards">
              {openPositions.map((pos) => {
                const tick = pos.meta?.tick || engine.rec(pos.symbol).meta.tick || 0;
                const mark = markMap[pos.symbol] || pos.markPriceLast || pos.entryPrice;
                const long = pos.side === 'LONG';
                const dir = long ? 1 : -1;
                const unreal =
                  pos.status === 'OPEN' ? dir * (mark - pos.entryPrice) * pos.remainingQty : 0;
                const estNet =
                  pos.realizedPnlUsdt + unreal - pos.feesUsdt - pos.slippageUsdt + pos.fundingUsdt;
                const riskDist = Math.abs(pos.entryPrice - pos.stopLoss);
                const curR =
                  pos.status === 'OPEN' && riskDist > 0
                    ? (dir * (mark - pos.entryPrice)) / riskDist
                    : null;
                const remPct = pos.qty > 0 ? Math.round((pos.remainingQty / pos.qty) * 100) : 100;

                return (
                  <div
                    key={pos.id}
                    className={`card sig ${long ? 'long cx-card-green' : 'short cx-card-red'}`}
                  >
                    <div className="head">
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="row wrap">
                          <span className="sym">
                            {shortSym(pos.symbol)}
                            <small className="dim">/USDT</small>
                          </span>
                          <span className={`b ${long ? 'b-long' : 'b-short'}`}>{pos.side}</span>
                          {pos.entryKind === 'EARLY_ENTRY' && (
                            <span className="b b-good">EARLY</span>
                          )}
                          <span className="b b-good">{pos.leverage}x</span>
                          <span className={`b ${pos.status === 'OPEN' ? 'b-open' : 'b-pend'}`}>
                            {pos.status === 'OPEN' ? 'OPEN' : 'Pending Limit'}
                          </span>
                        </div>
                        <div className="hint" style={{ marginTop: 3 }}>
                          <span>{fmtAgo(pos.openedAt)}</span> · <span>Score {pos.score}</span> ·{' '}
                          <span style={{ whiteSpace: 'nowrap' }}>Margin {Number(pos.marginUsdt ?? 0).toFixed(2)}$</span> ·{' '}
                          <span style={{ whiteSpace: 'nowrap' }}>
                            Maint {Number(pos.maintenanceMarginUsdt ?? 0).toFixed(2)}$
                          </span>
                          {Number(pos.meta?.peakFavR || 0) >= 0.8 && (
                            <>
                              {' '}
                              · <span style={{ whiteSpace: 'nowrap' }}>Peak +{Number(pos.meta?.peakFavR).toFixed(2)}R</span>
                            </>
                          )}
                          {pos.meta?.smartTpPartialDone && (
                            <span className="pos" style={{ whiteSpace: 'nowrap' }}>
                              {' '}
                              · Smart Partial TP (+{Number(pos.meta?.smartTpPartialR || 0).toFixed(2)}R)
                            </span>
                          )}
                        </div>
                      </div>
                      <div style={{ textAlign: 'right', flexShrink: 0 }}>
                        <div className={`num ${clsPnL(estNet)}`} style={{ fontSize: 16.5, fontWeight: 700 }}>
                          {estNet >= 0 ? '+' : ''}
                          {Number(estNet ?? 0).toFixed(2)}$
                        </div>
                        <div className="hint num" style={{ fontSize: 10.5 }}>
                          {curR != null && Number.isFinite(curR) && (
                            <span className={clsPnL(curR)} style={{ marginInlineEnd: 6 }}>
                              {curR >= 0 ? '+' : ''}
                              {curR.toFixed(2)}R
                            </span>
                          )}
                          Mark: {fmtP(mark, tick)}
                        </div>
                      </div>
                    </div>

                    <div className="ladder">
                      <div className="lv liq">
                        <span className="n">Liq</span>
                        <span className="p num">{fmtP(pos.liqPrice, tick)}</span>
                        <span className="r">Safety {Number(pos.safetyBufferPct ?? 0).toFixed(0)}%</span>
                      </div>
                      <div className="lv sl">
                        <span className="n">Stop</span>
                        <span className="p num">
                          {fmtP(pos.stopCurrent, tick)}{' '}
                          {pos.meta?.shieldActive
                            ? `(Shield +${pos.meta.shieldLockR}R)`
                            : pos.stopCurrent !== pos.stopLoss
                              ? '(Trailing)'
                              : ''}
                        </span>
                        <span className="r">Before Liq</span>
                      </div>
                      <div className="lv entry">
                        <span className="n">Entry</span>
                        <span className="p num">{fmtP(pos.entryPrice, tick)}</span>
                        <span className="r">Rem {remPct}% ({pos.remainingQty})</span>
                      </div>
                      {(Array.isArray(pos.tps) ? pos.tps : []).map((t, k) => (
                        <div key={k} className={`lv tp ${t?.hit ? 'hit' : ''}`}>
                          <span className="n">TP{k + 1}</span>
                          <span className="p num">{fmtP(t?.p, tick)}</span>
                          <span className="r">
                            {Number(t?.r ?? 0).toFixed(2)}R · {Number(t?.pct ?? 0)}%
                          </span>
                        </div>
                      ))}
                    </div>

                    <div className="kv">
                      <span>Fees + Slippage</span>
                      <span className="num neg">
                        -{(Number(pos.feesUsdt ?? 0) + Number(pos.slippageUsdt ?? 0)).toFixed(2)}$
                      </span>
                    </div>
                    <div className="kv">
                      <span>Accrued Funding</span>
                      <span className={`num ${clsPnL(pos.fundingUsdt ?? 0)}`}>
                        {Number(pos.fundingUsdt ?? 0) >= 0 ? '+' : ''}
                        {Number(pos.fundingUsdt ?? 0).toFixed(4)}$
                      </span>
                    </div>

                    <div className="row wrap" style={{ marginTop: 10 }}>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => onOpenChart(pos.symbol)}
                      >
                        Open Chart
                      </button>
                      <button
                        type="button"
                        className="btn sm red"
                        disabled={closingId === pos.id}
                        onClick={() => setConfirmCloseId(pos.id)}
                      >
                        {pos.status === 'PENDING' ? 'Cancel Pending Order' : 'Close at Mark'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Auto-Trade Settings */}
      {subTab === 'auto' && (
        <div className="card cx-card-cyan">
          <div className="row" style={{ marginBottom: 10 }}>
            <Sliders size={17} color="var(--cyan)" />
            <h3 style={{ margin: 0 }}>Auto-Trading & Capital Protection Settings</h3>
          </div>
          <div className="grid g2">
            <div>
              <label className="f">Risk per Trade (%)</label>
              <input
                type="number"
                step="0.1"
                value={effectiveSettings.riskPct ?? 1}
                onChange={(e) => setDraft((d) => ({ ...d, riskPct: Number(e.target.value) }))}
              />
            </div>
            <div>
              <label className="f">Max Allowed Leverage</label>
              <input
                type="number"
                value={effectiveSettings.maxLeverage ?? 15}
                onChange={(e) => setDraft((d) => ({ ...d, maxLeverage: Number(e.target.value) }))}
              />
            </div>
            <div>
              <label className="f">Max Open Positions</label>
              <input
                type="number"
                value={effectiveSettings.maxOpenPositions ?? 4}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, maxOpenPositions: Number(e.target.value) }))
                }
              />
            </div>
            <div>
              <label className="f">Min Liq Safety Distance (%)</label>
              <input
                type="number"
                value={effectiveSettings.minLiqSafetyPct ?? 25}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, minLiqSafetyPct: Number(e.target.value) }))
                }
              />
            </div>
            <div>
              <label className="f">Daily Loss Limit (USDT)</label>
              <input
                type="number"
                value={effectiveSettings.dailyLossLimitUsdt ?? 500}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, dailyLossLimitUsdt: Number(e.target.value) }))
                }
              />
            </div>
            <div>
              <label className="f">Daily Loss Limit (%)</label>
              <input
                type="number"
                step="0.5"
                value={effectiveSettings.dailyLossLimitPct ?? 5}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, dailyLossLimitPct: Number(e.target.value) }))
                }
              />
            </div>
            <div>
              <label className="f">Max Portfolio Heat (%)</label>
              <input
                type="number"
                step="0.5"
                value={effectiveSettings.maxPortfolioHeatPct ?? 6}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, maxPortfolioHeatPct: Number(e.target.value) }))
                }
              />
            </div>
            <div>
              <label className="f">Max Same-Direction Positions</label>
              <input
                type="number"
                value={effectiveSettings.maxSameSidePositions ?? 3}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, maxSameSidePositions: Number(e.target.value) }))
                }
              />
            </div>
            <div>
              <label className="f">Min 24h Liquidity ($M)</label>
              <input
                type="number"
                step="5"
                value={Math.round((effectiveSettings.minVolumeUsdt ?? 30_000_000) / 1_000_000)}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, minVolumeUsdt: Math.max(0, Number(e.target.value)) * 1_000_000 }))
                }
              />
            </div>
            <div>
              <label className="f">Unallocated Cash Reserve (%)</label>
              <input
                type="number"
                step="1"
                min="0"
                max="50"
                value={effectiveSettings.cashReservePct ?? 10}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, cashReservePct: Number(e.target.value) }))
                }
              />
            </div>
            <div>
              <label className="f">Max Order Book Spread (bps)</label>
              <input
                type="number"
                step="0.5"
                value={effectiveSettings.maxSpreadBps ?? 8}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, maxSpreadBps: Number(e.target.value) }))
                }
              />
            </div>
          </div>

          <div className="tog" style={{ marginTop: 8 }}>
            <span>Equal Capital Allocation Across Available Slots</span>
            <div
              className={`sw ${effectiveSettings.equalAllocationEnabled !== false ? 'on' : ''}`}
              onClick={() =>
                setDraft((d) => ({
                  ...d,
                  equalAllocationEnabled: !(effectiveSettings.equalAllocationEnabled !== false),
                }))
              }
            />
          </div>

          <div className="tog" style={{ marginTop: 8 }}>
            <span>BTC Macro Direction Guard (Restricts counter-trend trades during shocks)</span>
            <div
              className={`sw ${effectiveSettings.btcFilterEnabled !== false ? 'on' : ''}`}
              onClick={() =>
                setDraft((d) => ({
                  ...d,
                  btcFilterEnabled: !(effectiveSettings.btcFilterEnabled !== false),
                }))
              }
            />
          </div>

          <div className="tog" style={{ marginTop: 8 }}>
            <span>Smart Profit Shield (Peak profit lock + 1m/5m liquidity reversal exit)</span>
            <div
              className={`sw ${effectiveSettings.smartProfitShield !== false ? 'on' : ''}`}
              onClick={() =>
                setDraft((d) => ({
                  ...d,
                  smartProfitShield: !(effectiveSettings.smartProfitShield !== false),
                }))
              }
            />
          </div>

          <div className="tog" style={{ marginTop: 8 }}>
            <span>Smart Take-Profit Before Targets (Partial/full close on momentum decay)</span>
            <div
              className={`sw ${effectiveSettings.smartTakeProfitEnabled !== false ? 'on' : ''}`}
              onClick={() =>
                setDraft((d) => ({
                  ...d,
                  smartTakeProfitEnabled: !(effectiveSettings.smartTakeProfitEnabled !== false),
                }))
              }
            />
          </div>

          {effectiveSettings.smartTakeProfitEnabled !== false && (
            <div className="grid g3" style={{ marginTop: 8 }}>
              <div>
                <label className="f">Smart TP Sensitivity</label>
                <select
                  value={effectiveSettings.smartTakeProfitSensitivity || 'balanced'}
                  onChange={(e) =>
                    setDraft((d) => ({
                      ...d,
                      smartTakeProfitSensitivity: e.target.value as SmartTpSensitivity,
                    }))
                  }
                >
                  <option value="conservative">Conservative</option>
                  <option value="balanced">Balanced</option>
                  <option value="aggressive">Fast</option>
                </select>
              </div>
              <div>
                <label className="f">Min Profit to Trigger (R)</label>
                <input
                  type="number"
                  step="0.1"
                  min="0.25"
                  max="3"
                  value={effectiveSettings.smartTakeProfitMinR ?? 0.6}
                  onChange={(e) =>
                    setDraft((d) => ({ ...d, smartTakeProfitMinR: Number(e.target.value) }))
                  }
                />
              </div>
              <div>
                <label className="f">Partial Close Ratio (%)</label>
                <input
                  type="number"
                  step="5"
                  min="20"
                  max="80"
                  value={effectiveSettings.smartTakeProfitPartialPct ?? 50}
                  onChange={(e) =>
                    setDraft((d) => ({ ...d, smartTakeProfitPartialPct: Number(e.target.value) }))
                  }
                />
              </div>
            </div>
          )}

          <label className="f">Minimum Signal Tier for Auto-Execution</label>
          <div className="seg">
            {(['GOOD', 'STRONG'] as const).map((tier) => (
              <button
                key={tier}
                type="button"
                className={effectiveSettings.minTier === tier ? 'on' : ''}
                onClick={() => setDraft((d) => ({ ...d, minTier: tier }))}
              >
                {tier === 'GOOD' ? 'GOOD & Higher' : 'STRONG Only'}
              </button>
            ))}
          </div>

          <label className="f">Allowed Symbols for Auto-Trading (comma-separated)</label>
          <input
            value={(effectiveSettings.allowedSymbols || []).join(',')}
            onChange={(e) =>
              setDraft((d) => ({
                ...d,
                allowedSymbols: e.target.value
                  .toUpperCase()
                  .split(/[\s,]+/)
                  .filter(Boolean)
                  .map((s) => (s.endsWith('USDT') ? s : `${s}USDT`)),
              }))
            }
          />

          {draft && (
            <div className="warn row sb wrap" style={{ marginTop: 12 }}>
              <span>You have unsaved auto-trading changes.</span>
              <button
                type="button"
                className="btn sm"
                onClick={() => setDraft(null)}
              >
                Discard Changes
              </button>
            </div>
          )}

          <div className="row sb wrap" style={{ marginTop: 14 }}>
            <button
              type="button"
              className="btn pri"
              disabled={saving}
              onClick={() => saveAutoSettings(effectiveSettings)}
            >
              {saving ? 'Saving…' : 'Save Auto-Trade Settings'}
            </button>

            <button
              type="button"
              className="btn sm red"
              onClick={() => setConfirmResetSettings(true)}
            >
              <RotateCcw size={13} />
              <span>Reset Paper Wallet</span>
            </button>
          </div>
        </div>
      )}

      {/* Live Backend & Worker Monitoring Panel */}
      {subTab === 'monitor' && (() => {
        const ws = workerState;
        const st = ws?.workerStatus || (engineStatus?.running ? 'RUNNING' : 'STOPPED');
        const execMode = ws?.executionMode || activeExecMode;
        return (
          <div>
            <div className="card cx-card-purple">
              <div className="row sb wrap" style={{ marginBottom: 10 }}>
                <div className="row">
                  <Server size={16} color="var(--purple)" />
                  <h3 style={{ margin: 0 }}>Backend & Continuous Worker Status (Worker Monitor)</h3>
                </div>
                <span className={`b ${st === 'RUNNING' ? 'b-open' : st === 'ERROR' ? 'b-short' : 'b-watch'}`}>
                  {st}
                </span>
              </div>

              <div className="grid g4" style={{ gap: 8 }}>
                <div className="tile">
                  <div className="l">Worker Status</div>
                  <div className={`v ${ws?.workerConnected ? 'pos' : 'gold'}`}>
                    {ws?.workerConnected ? 'Connected' : engineStatus?.running ? 'Embedded' : 'Stopped'}
                  </div>
                </div>
                <div className="tile">
                  <div className="l">Supabase Sync</div>
                  <div className={`v ${ws?.supabaseConnected ? 'pos' : 'gold'}`}>
                    {ws?.supabaseConnected ? 'Connected' : 'Local Fallback'}
                  </div>
                </div>
                <div className="tile">
                  <div className="l">Execution Mode</div>
                  <div className={`v ${execMode === 'AUTO' ? 'pos' : 'gold'}`}>{execMode}</div>
                </div>
                <div className="tile">
                  <div className="l">Uptime</div>
                  <div className="v">{fmtUptime(ws?.uptimeSec)}</div>
                </div>
                <div className="tile">
                  <div className="l">Last Heartbeat</div>
                  <div className="v" style={{ fontSize: 12 }}>
                    {ws?.lastHeartbeatAt ? fmtAgo(ws.lastHeartbeatAt) : '—'}
                  </div>
                </div>
                <div className="tile">
                  <div className="l">Last Market Scan</div>
                  <div className="v" style={{ fontSize: 12 }}>
                    {ws?.lastScanAt ? fmtAgo(ws.lastScanAt) : '—'}
                  </div>
                </div>
                <div className="tile">
                  <div className="l">Last Signal Eval</div>
                  <div className="v" style={{ fontSize: 12 }}>
                    {ws?.lastSignalEvalAt ? fmtAgo(ws.lastSignalEvalAt) : '—'}
                  </div>
                </div>
                <div className="tile">
                  <div className="l">Last Trade Exec</div>
                  <div className="v" style={{ fontSize: 12 }}>
                    {ws?.lastTradeExecAt ? fmtAgo(ws.lastTradeExecAt) : '—'}
                  </div>
                </div>
                <div className="tile">
                  <div className="l">Scanned / Signals</div>
                  <div className="v">
                    {ws?.symbolsScanned ?? 0} / {ws?.activeSignalsCount ?? 0}
                  </div>
                </div>
                <div className="tile">
                  <div className="l">Open / Pending</div>
                  <div className="v">
                    {ws?.openPositionsCount ?? openPositions.length} / {ws?.pendingOrdersCount ?? 0}
                  </div>
                </div>
                <div className="tile">
                  <div className="l">Trades Today / Cycles</div>
                  <div className="v">
                    {ws?.tradesToday ?? 0} / {ws?.cyclesCompleted ?? engineStatus?.scanCycles ?? 0}
                  </div>
                </div>
                <div className="tile">
                  <div className="l">Paper Trading</div>
                  <div className="v" style={{ fontSize: 12 }}>
                    {ws?.paperTradingStatus || 'ACTIVE'}
                  </div>
                </div>
              </div>

              {(ws?.lastError || engineStatus?.lastError) && (
                <div className="warn" style={{ marginTop: 10 }}>
                  Last Recorded Error: {ws?.lastError || engineStatus?.lastError} (Consecutive Errors:{' '}
                  {ws?.consecutiveErrors ?? engineStatus?.consecutiveErrors ?? 0})
                </div>
              )}

              <div className="row wrap" style={{ marginTop: 10 }}>
                <button type="button" className="btn sm pri" disabled={saving} onClick={handleRunCycle}>
                  <Activity size={13} />
                  <span>Scan Now & Refresh Heartbeat</span>
                </button>
                <button type="button" className="btn sm" onClick={onRefresh}>
                  <RefreshCw size={13} />
                  <span>Refresh Logs</span>
                </button>
              </div>
            </div>

            <div className="card cx-card-cyan">
              <div className="row" style={{ marginBottom: 10 }}>
                <Cpu size={16} color="var(--cyan)" />
                <h3 style={{ margin: 0 }}>Backend Engine Decision Logs</h3>
              </div>
              {engineLogs.length === 0 ? (
                <div className="empty" style={{ padding: 14 }}>
                  No engine logs yet — click “Scan Now & Refresh Heartbeat” to record a live cycle.
                </div>
              ) : (
                <>
                  <div className="cx-mobile-list md:hidden">
                    {engineLogs.slice(0, 30).map((log) => (
                      <div key={log.id} className="cx-mobile-row">
                        <div className="row sb" style={{ marginBottom: 4 }}>
                          <div className="row" style={{ gap: 6 }}>
                            <span
                              className={`b ${
                                log.level === 'ERROR'
                                  ? 'b-short'
                                  : log.level === 'WARN'
                                    ? 'b-pend'
                                    : log.level === 'DECISION'
                                      ? 'b-good'
                                      : 'b-open'
                              }`}
                            >
                              {log.level}
                            </span>
                            {log.symbol && <span className="sym">{shortSym(log.symbol)}</span>}
                            <span className="dim num" style={{ fontSize: 11 }}>{log.category}</span>
                          </div>
                          <span className="dim num" style={{ fontSize: 10.5 }}>{fmtDt(log.createdAt)}</span>
                        </div>
                        <div className="hint" style={{ color: 'var(--tx)' }}>{log.message}</div>
                      </div>
                    ))}
                  </div>
                  <div className="tblw hidden md:block">
                    <table className="tbl">
                      <thead>
                        <tr>
                          <th>Time</th>
                          <th>Level</th>
                          <th>Category</th>
                          <th>Symbol</th>
                          <th>Message</th>
                        </tr>
                      </thead>
                      <tbody>
                        {engineLogs.map((log) => (
                          <tr key={log.id}>
                            <td className="dim">{fmtDt(log.createdAt)}</td>
                            <td>
                              <span
                                className={`b ${
                                  log.level === 'ERROR'
                                    ? 'b-short'
                                    : log.level === 'WARN'
                                      ? 'b-pend'
                                      : log.level === 'DECISION'
                                        ? 'b-good'
                                        : 'b-open'
                                }`}
                              >
                                {log.level}
                              </span>
                            </td>
                            <td className="num">{log.category}</td>
                            <td>{log.symbol ? <span className="sym">{shortSym(log.symbol)}</span> : '—'}</td>
                            <td className="out" style={{ minWidth: 220 }}>{log.message}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          </div>
        );
      })()}

      {/* History & Financial Ledger */}
      {subTab === 'history' && (() => {
        const executedClosed = closedPositions.filter((t) => t.status !== 'CANCELLED');
        const winsCount = executedClosed.filter((t) => t.netPnlUsdt > 0).length;
        const winPct = executedClosed.length ? (100 * winsCount) / executedClosed.length : 0;
        const netSum = executedClosed.reduce((s, t) => s + t.netPnlUsdt, 0);
        const rItems = executedClosed.filter((t) => isN(t.rMultiple));
        const avgR = rItems.length
          ? rItems.reduce((s, t) => s + Number(t.rMultiple || 0), 0) / rItems.length
          : 0;

        const filteredClosed = closedPositions.filter((t) => {
          if (historyFilter === 'win') return t.netPnlUsdt > 0;
          if (historyFilter === 'loss') return t.netPnlUsdt < 0;
          if (historyFilter === 'smart')
            return (
              t.outcome === 'SMART_EXIT' ||
              t.outcome === 'SMART_PARTIAL_TP' ||
              t.outcome === 'TRAIL_PROFIT' ||
              Boolean(t.meta?.smartTpPartialDone)
            );
          return true;
        });

        return (
        <div>
          <div className="card cx-card-cyan">
            <div className="row sb wrap" style={{ marginBottom: 10 }}>
              <div className="row">
                <History size={17} color="var(--cyan)" />
                <h3 style={{ margin: 0 }}>Closed Paper Trades</h3>
              </div>
              {closedPositions.length > 0 && (
                <div className="row" style={{ gap: 6 }}>
                  <button type="button" className="btn sm" onClick={exportClosedTradesCsv}>
                    <Download size={12} />
                    <span>Export CSV</span>
                  </button>
                  <button type="button" className="btn sm" onClick={exportClosedTradesJson}>
                    <Download size={12} />
                    <span>Export JSON</span>
                  </button>
                </div>
              )}
            </div>

            {executedClosed.length > 0 && (
              <div className="grid g4" style={{ gap: 8, marginBottom: 10 }}>
                <div className="tile">
                  <div className="l">Executed Trades</div>
                  <div className="v">{executedClosed.length}</div>
                </div>
                <div className="tile">
                  <div className="l">Win Rate</div>
                  <div className={`v ${winPct >= 50 ? 'pos' : ''}`}>{winPct.toFixed(0)}%</div>
                </div>
                <div className="tile">
                  <div className="l">Total Net PnL</div>
                  <div className={`v ${clsPnL(netSum)}`}>
                    {netSum >= 0 ? '+' : ''}
                    {netSum.toFixed(2)}$
                  </div>
                </div>
                <div className="tile">
                  <div className="l">Avg R</div>
                  <div className={`v ${clsPnL(avgR)}`}>
                    {avgR >= 0 ? '+' : ''}
                    {avgR.toFixed(2)}R
                  </div>
                </div>
              </div>
            )}

            {closedPositions.length > 0 && (
              <div className="chips" style={{ marginBottom: 8 }}>
                {(
                  [
                    ['all', `All (${closedPositions.length})`],
                    ['win', 'Winning'],
                    ['loss', 'Losing'],
                    ['smart', 'Shield / Smart TP'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    className={`chip ${historyFilter === k ? 'on' : ''}`}
                    onClick={() => setHistoryFilter(k)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            )}

            {filteredClosed.length === 0 ? (
              <div className="empty" style={{ padding: 14 }}>
                {closedPositions.length === 0 ? 'No closed trades yet.' : 'No trades match this filter.'}
              </div>
            ) : (
              <>
                <div className="cx-mobile-list md:hidden">
                  {filteredClosed.map((t) => (
                    <div
                      key={t.id}
                      className="cx-mobile-row"
                      onClick={() => onOpenChart(t.symbol)}
                      style={{ cursor: 'pointer' }}
                    >
                      <div className="row sb">
                        <div className="row" style={{ gap: 6 }}>
                          <span className="sym">{shortSym(t.symbol)}</span>
                          <span className={`b ${t.side === 'LONG' ? 'b-long' : 'b-short'}`}>
                            {t.side} {t.leverage}x
                          </span>
                        </div>
                        <span className={`num ${clsPnL(t.netPnlUsdt)}`} style={{ fontWeight: 700 }}>
                          {t.netPnlUsdt >= 0 ? '+' : ''}
                          {t.netPnlUsdt.toFixed(2)}$
                        </span>
                      </div>
                      <div className="row sb wrap hint num" style={{ marginTop: 4 }}>
                        <span>
                          {fmtP(t.entryPrice, t.meta?.tick)} → {t.exitPrice != null ? fmtP(t.exitPrice, t.meta?.tick) : '—'}
                        </span>
                        <span className={clsPnL(t.rMultiple)}>
                          {t.rMultiple != null
                            ? `${t.rMultiple >= 0 ? '+' : ''}${t.rMultiple.toFixed(2)}R`
                            : '—'}
                        </span>
                      </div>
                      <div className="row sb wrap hint" style={{ marginTop: 3 }}>
                        <span className="num">{fmtDt(t.closedAt || t.openedAt)}</span>
                        <span className="out">{OUT_MAP[t.outcome || ''] || t.outcome || t.status}</span>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="tblw hidden md:block">
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Symbol</th>
                        <th>Side</th>
                        <th>Entry</th>
                        <th>Exit</th>
                        <th>Funding</th>
                        <th>Fees</th>
                        <th>Net $</th>
                        <th>R</th>
                        <th>Outcome</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredClosed.map((t) => (
                        <tr key={t.id} className="click" onClick={() => onOpenChart(t.symbol)}>
                          <td className="dim">{fmtDt(t.closedAt || t.openedAt)}</td>
                          <td>
                            <span className="sym">{shortSym(t.symbol)}</span>
                          </td>
                          <td>
                            <span className={`b ${t.side === 'LONG' ? 'b-long' : 'b-short'}`}>
                              {t.side} {t.leverage}x
                            </span>
                          </td>
                          <td className="num">{fmtP(t.entryPrice, t.meta?.tick)}</td>
                          <td className="num">
                            {t.exitPrice != null ? fmtP(t.exitPrice, t.meta?.tick) : '—'}
                          </td>
                          <td className={`num ${clsPnL(t.fundingUsdt)}`}>
                            {t.fundingUsdt >= 0 ? '+' : ''}
                            {t.fundingUsdt.toFixed(2)}$
                          </td>
                          <td className="num neg">
                            -{(t.feesUsdt + t.slippageUsdt).toFixed(2)}$
                          </td>
                          <td className={`num ${clsPnL(t.netPnlUsdt)}`}>
                            {t.netPnlUsdt >= 0 ? '+' : ''}
                            {t.netPnlUsdt.toFixed(2)}$
                          </td>
                          <td className={`num ${clsPnL(t.rMultiple)}`}>
                            {t.rMultiple != null
                              ? `${t.rMultiple >= 0 ? '+' : ''}${t.rMultiple.toFixed(2)}R`
                              : '—'}
                          </td>
                          <td className="out">{OUT_MAP[t.outcome || ''] || t.outcome || t.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          <div className="card cx-card-purple">
            <div className="row" style={{ marginBottom: 10 }}>
              <BookOpen size={16} color="var(--purple)" />
              <h3 style={{ margin: 0 }}>Financial Ledger (Idempotent Ledger)</h3>
            </div>
            {ledger.length === 0 ? (
              <div className="empty" style={{ padding: 14 }}>
                No ledger entries recorded yet.
              </div>
            ) : (
              <>
                <div className="cx-mobile-list md:hidden">
                  {ledger.slice(0, 40).map((e) => (
                    <div key={e.id} className="cx-mobile-row">
                      <div className="row sb">
                        <div className="row" style={{ gap: 6 }}>
                          <span className="b b-good num">{e.opType}</span>
                          {e.symbol && <span className="sym">{shortSym(e.symbol)}</span>}
                        </div>
                        <span className={`num ${clsPnL(e.amountUsdt)}`} style={{ fontWeight: 700 }}>
                          {e.amountUsdt >= 0 ? '+' : ''}
                          {e.amountUsdt.toFixed(2)}$
                        </span>
                      </div>
                      <div className="row sb wrap hint num" style={{ marginTop: 4 }}>
                        <span>{fmtDt(e.createdAt)}</span>
                        <span>Balance: {e.balanceAfterUsdt.toFixed(2)}$</span>
                      </div>
                      {e.note && <div className="hint" style={{ marginTop: 3 }}>{e.note}</div>}
                    </div>
                  ))}
                </div>

                <div className="tblw hidden md:block">
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>Time</th>
                        <th>Operation</th>
                        <th>Symbol</th>
                        <th>Amount</th>
                        <th>Balance After</th>
                        <th>Details</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ledger.slice(0, 40).map((e) => (
                        <tr key={e.id}>
                          <td className="dim">{fmtDt(e.createdAt)}</td>
                          <td className="num">{e.opType}</td>
                          <td>{e.symbol ? <span className="sym">{shortSym(e.symbol)}</span> : '—'}</td>
                          <td className={`num ${clsPnL(e.amountUsdt)}`}>
                            {e.amountUsdt >= 0 ? '+' : ''}
                            {e.amountUsdt.toFixed(2)}$
                          </td>
                          <td className="num">{e.balanceAfterUsdt.toFixed(2)}$</td>
                          <td className="hint">{e.note}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
        );
      })()}
        </>
      )}

      {/* Neon Confirmation Modals */}
      <NeonModal
        open={confirmEmergency}
        onClose={() => setConfirmEmergency(false)}
        title="Confirm Emergency Stop"
        subtitle="Urgent action to protect paper portfolio"
        tone="red"
        icon={<AlertOctagon size={19} />}
        footer={
          <>
            <button type="button" className="btn sm" onClick={() => setConfirmEmergency(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn sm red"
              disabled={saving}
              onClick={handleEmergencyStop}
            >
              {saving ? 'Executing…' : 'Confirm Emergency Stop & Close All'}
            </button>
          </>
        }
      >
        <div className="hint" style={{ lineHeight: 1.8 }}>
          Auto-trading will stop immediately, switching execution mode back to MANUAL, and closing
          all open paper positions and pending orders at current mark prices.
        </div>
      </NeonModal>

      <NeonModal
        open={confirmResetTop}
        onClose={() => setConfirmResetTop(false)}
        title="Reset Paper Simulation"
        subtitle="Reset Paper Wallet balance and positions"
        tone="gold"
        icon={<RotateCcw size={19} />}
        footer={
          <>
            <button type="button" className="btn sm" onClick={() => setConfirmResetTop(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn sm red"
              disabled={saving}
              onClick={() =>
                handleResetWallet(
                  archiveOnReset,
                  capitalDraft && Number(capitalDraft) >= 10 ? Number(capitalDraft) : undefined
                )
              }
            >
              {saving ? 'Executing…' : 'Confirm Simulation Reset'}
            </button>
          </>
        }
      >
        <div className="hint" style={{ lineHeight: 1.8, marginBottom: 12 }}>
          Open positions will be cleared and wallet balance reset to{' '}
          <b className="num cy">
            {capitalDraft && Number(capitalDraft) >= 10
              ? Number(capitalDraft).toFixed(0)
              : (wallet?.initialBalanceUsdt ?? 10000).toFixed(0)}{' '}
            USDT
          </b>
          .
        </div>
        <label className="row" style={{ gap: 8, fontSize: 13, cursor: 'pointer' }}>
          <input
            type="checkbox"
            style={{ width: 'auto' }}
            checked={archiveOnReset}
            onChange={(e) => setArchiveOnReset(e.target.checked)}
          />
          <span>Archive previous trade history instead of deleting</span>
        </label>
      </NeonModal>

      <NeonModal
        open={confirmResetSettings}
        onClose={() => setConfirmResetSettings(false)}
        title="Confirm Paper Wallet Reset"
        subtitle="Previous history will be archived and virtual balance restored"
        tone="red"
        icon={<AlertTriangle size={19} />}
        footer={
          <>
            <button
              type="button"
              className="btn sm"
              onClick={() => setConfirmResetSettings(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn sm red"
              disabled={saving}
              onClick={() => handleResetWallet(true)}
            >
              {saving ? 'Executing…' : 'Confirm Reset & Archive'}
            </button>
          </>
        }
      >
        <div className="hint" style={{ lineHeight: 1.8 }}>
          Any active paper positions will be closed and the current simulation round will be
          archived before starting fresh with virtual capital.
        </div>
      </NeonModal>

      {(() => {
        const target = confirmCloseId
          ? openPositions.find((p) => p.id === confirmCloseId) || null
          : null;
        return (
          <NeonModal
            open={Boolean(target)}
            onClose={() => setConfirmCloseId(null)}
            title={
              target?.status === 'PENDING'
                ? `Cancel Pending Order — ${target ? shortSym(target.symbol) : ''}`
                : `Close Paper Position — ${target ? shortSym(target.symbol) : ''}`
            }
            subtitle="Immediate paper execution at current Mark price"
            tone="red"
            icon={<AlertTriangle size={18} />}
            footer={
              <>
                <button type="button" className="btn sm" onClick={() => setConfirmCloseId(null)}>
                  Back
                </button>
                <button
                  type="button"
                  className="btn sm red"
                  disabled={!target || closingId === target.id}
                  onClick={async () => {
                    if (!target) return;
                    await handleClosePos(target);
                    setConfirmCloseId(null);
                  }}
                >
                  {target && closingId === target.id
                    ? 'Executing…'
                    : target?.status === 'PENDING'
                      ? 'Confirm Cancel Order'
                      : 'Confirm Close at Mark'}
                </button>
              </>
            }
          >
            {target && (
              <div className="hint" style={{ lineHeight: 1.8 }}>
                {target.status === 'PENDING' ? 'Pending order' : 'Open position'}{' '}
                <b className="num">{target.symbol}</b> ({target.side} {target.leverage}x) will be{' '}
                {target.status === 'PENDING' ? 'cancelled' : 'closed'} at current mark price{' '}
                <b className="num cy">{fmtP(markMap[target.symbol] || target.entryPrice, target.meta?.tick)}</b>.
              </div>
            )}
          </NeonModal>
        );
      })()}
    </div>
  );
}
