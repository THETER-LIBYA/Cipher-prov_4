'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellRing,
  Bot,
  CheckCircle2,
  Copy,
  Cpu,
  Database,
  Download,
  Filter,
  Radio,
  RefreshCw,
  RotateCcw,
  Shield,
  Sliders,
  Smartphone,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import { MODES, resolveModeConfig } from '@/shared/cx-engine/analyzer';
import { DEFAULT_CLASSIC_WEIGHTS, normalizeClassicWeights } from '@/shared/cx-engine/analytics';
import { DEFAULT_EARLY_WEIGHTS, normalizeEarlyWeights } from '@/shared/cx-engine/early-entry';
import type { ResolvedAccessState } from '@/backend/server/subscription-service';
import type {
  BotSettings,
  ExchangeConnectionPublic,
  ExecutionMode,
  LiveAccountSnapshot,
  LiveTradingSettings,
  PaperWallet,
  SmartTpSensitivity,
  TradingMode,
  TradingModeKey,
} from '@/shared/cx-engine/types';
import { fmtCountdown, fmtDt } from '@/frontend/client/formatters';
import {
  DEFAULT_CLIENT_SETTINGS,
  type CipherClientEngine,
  type ClientSettings,
} from '@/frontend/client/market-engine';
import { subscribeWebPush, unsubscribeWebPush, usePWAInstall } from '@/frontend/client/use-pwa';
import NeonModal from './NeonModal';

interface SettingsTabProps {
  engine: CipherClientEngine;
  wallet?: PaperWallet | null;
  botSettings?: BotSettings | null;
  access?: ResolvedAccessState | null;
  tradingMode?: TradingMode;
  liveSettings?: LiveTradingSettings | null;
  liveSnapshot?: LiveAccountSnapshot | null;
  activeConnection?: ExchangeConnectionPublic | null;
  onOpenWallet?: () => void;
  pushSubscribed: boolean;
  onPushChange: (v: boolean) => void;
  lastOfflineAt: string | null;
  onToast: (msg: string, kind?: 'long' | 'short' | 'bad' | 'info') => void;
  onModeChanged: () => void;
  onSettingsSynced?: () => void;
}

type SectionKey = 'ALL' | 'A' | 'B' | 'C' | 'D' | 'E' | 'F';

function NumInput({
  value,
  min,
  max,
  decimals,
  onCommit,
}: {
  value: number;
  min?: number;
  max?: number;
  decimals?: number;
  onCommit: (val: number) => void;
}) {
  const fmt = (v: number) => {
    const n = Number(v);
    const safe = Number.isFinite(n) ? n : 0;
    return decimals != null ? safe.toFixed(decimals) : String(safe);
  };
  const [text, setText] = useState<string>(() => fmt(value));
  const [editing, setEditing] = useState(false);

  const displayed = editing ? text : fmt(value);

  return (
    <input
      inputMode="decimal"
      value={displayed}
      onFocus={() => {
        setText(fmt(value));
        setEditing(true);
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        if (raw === '' || raw.endsWith('.') || raw === '-') return;
        const n = Number(raw);
        if (!Number.isNaN(n) && Number.isFinite(n)) {
          const clamped = min != null && n < min ? min : max != null && n > max ? max : n;
          if (clamped === n) onCommit(n);
        }
      }}
      onBlur={() => {
        setEditing(false);
        const n = Number(text);
        if (text.trim() === '' || Number.isNaN(n) || !Number.isFinite(n)) {
          setText(fmt(value));
          return;
        }
        const clamped = min != null && n < min ? min : max != null && n > max ? max : n;
        setText(fmt(clamped));
        onCommit(clamped);
      }}
    />
  );
}

export default function SettingsTab({
  engine,
  wallet,
  botSettings,
  access = null,
  tradingMode = 'PAPER',
  liveSettings = null,
  liveSnapshot = null,
  activeConnection = null,
  onOpenWallet,
  pushSubscribed,
  onPushChange,
  lastOfflineAt,
  onToast,
  onModeChanged,
  onSettingsSynced,
}: SettingsTabProps) {
  const [s, setS] = useState<ClientSettings>(() => engine.getSettings());
  const [activeSection, setActiveSection] = useState<SectionKey>('ALL');
  const [confirmMode, setConfirmMode] = useState<TradingModeKey | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [pendingSensitiveRisk, setPendingSensitiveRisk] = useState<{
    patch: Partial<ClientSettings>;
    reason: string;
  } | null>(null);
  const [supaInfo, setSupaInfo] = useState<{ status: any; vapid?: any; schemaSql: string } | null>(null);
  const [checkingSupa, setCheckingSupa] = useState(false);
  const [syncBadge, setSyncBadge] = useState<'saved' | 'syncing' | 'unsaved' | 'offline'>('saved');
  const [nowMs, setNowMs] = useState(0);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { isInstalled, promptInstall } = usePWAInstall();

  const fetchSupaStatus = useCallback(async () => {
    setCheckingSupa(true);
    try {
      const r = await fetch('/api/supabase/status', { cache: 'no-store' });
      const j = await r.json();
      if (j.ok) setSupaInfo({ status: j.status, vapid: j.vapid, schemaSql: j.schemaSql });
    } catch {
      // ignore offline
    } finally {
      setCheckingSupa(false);
    }
  }, []);

  useEffect(() => {
    const unsub = engine.bus.on('settings', (next: ClientSettings) => setS({ ...next }));
    const id = setInterval(() => setNowMs(Date.now()), 2000);
    const t0 = setTimeout(() => {
      fetchSupaStatus();
    }, 0);
    return () => {
      unsub();
      clearInterval(id);
      clearTimeout(t0);
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    };
  }, [engine, fetchSupaStatus]);

  const buildServerPatch = (
    updated: ClientSettings,
    includeExecutionMode = false
  ): Record<string, any> => {
    const payload: Record<string, any> = {
      mode: updated.mode,
      earlyTriggerTf: updated.earlyTriggerTf,
      riskPct: updated.riskPct,
      maxLeverage: updated.maxLev,
      maxOpenPositions: updated.maxOpenPositions,
      equalAllocationEnabled: updated.equalAllocationEnabled,
      cashReservePct: updated.cashReservePct,
      maxPortfolioHeatPct: updated.maxPortfolioHeatPct,
      maxSameSidePositions: updated.maxSameSidePositions,
      dailyLossLimitUsdt: updated.dailyLossLimitUsdt,
      dailyLossLimitPct: updated.dailyLossLimitPct,
      btcFilterEnabled: updated.btcFilterEnabled,
      watchScore: updated.watchScore,
      minScore: updated.minScore,
      strongScore: updated.strongScore,
      minTier: updated.minTier,
      takerFee: updated.takerFee,
      makerFee: updated.makerFee,
      slippage: updated.slip,
      minLiqSafetyPct: updated.minLiqSafetyPct,
      minVolumeUsdt: updated.minVolM * 1_000_000,
      maxSpreadBps: updated.maxSpreadBps,
      tpPcts: updated.tpPcts,
      limitExpireBars: updated.limitExpireBars,
      cancelChasedAtr: updated.cancelChasedAtr,
      allowReentry: updated.allowReentry,
      reentryCooldownBars: updated.reentryCooldownBars,
      trailingStopEnabled: updated.trailingStopEnabled,
      filterFlags: updated.filterFlags,
      notifyPrefs: updated.notifyPrefs,
      earlyWeights: updated.earlyWeights,
      classicWeights: updated.classicWeights,
      smartProfitShield: updated.smartProfitShield,
      smartTakeProfitEnabled: updated.smartTakeProfitEnabled,
      smartTakeProfitSensitivity: updated.smartTakeProfitSensitivity,
      smartTakeProfitMinR: updated.smartTakeProfitMinR,
      smartTakeProfitPartialPct: updated.smartTakeProfitPartialPct,
    };
    if (includeExecutionMode) {
      payload.executionMode = updated.executionMode;
      payload.autoTradeEnabled = updated.executionMode === 'AUTO';
    }
    return payload;
  };

  const buildLiveSyncPatch = useCallback(
    (patch: Partial<ClientSettings>): Record<string, any> => {
      const lp: Record<string, any> = {};
      if (patch.executionMode !== undefined) lp.autoTradeEnabled = patch.executionMode === 'AUTO';
      if (patch.riskPct !== undefined) lp.riskPct = Math.max(0.1, Math.min(5, patch.riskPct));
      if (patch.maxLev !== undefined) lp.maxLeverage = Math.max(1, Math.min(25, Math.round(patch.maxLev)));
      if (patch.maxOpenPositions !== undefined)
        lp.maxOpenPositions = Math.max(1, Math.min(10, Math.round(patch.maxOpenPositions)));
      if (patch.maxPortfolioHeatPct !== undefined)
        lp.maxPortfolioHeatPct = Math.max(0.5, Math.min(15, patch.maxPortfolioHeatPct));
      if (patch.maxSameSidePositions !== undefined)
        lp.maxSameSidePositions = Math.max(1, Math.min(6, Math.round(patch.maxSameSidePositions)));
      if (patch.minLiqSafetyPct !== undefined)
        lp.minLiqSafetyPct = Math.max(15, Math.min(70, patch.minLiqSafetyPct));
      if (patch.minVolM !== undefined) lp.minVolumeUsdt = Math.max(0, patch.minVolM * 1_000_000);
      if (patch.maxSpreadBps !== undefined) lp.maxSpreadBps = Math.max(1, Math.min(30, patch.maxSpreadBps));
      return lp;
    },
    []
  );

  const syncAllToLiveGuard = useCallback(
    async (src: ClientSettings) => {
      const settingsPayload = {
        riskPct: Math.max(0.1, Math.min(5, src.riskPct)),
        maxLeverage: Math.max(1, Math.min(25, Math.round(src.maxLev))),
        maxOpenPositions: Math.max(1, Math.min(10, Math.round(src.maxOpenPositions))),
        maxPortfolioHeatPct: Math.max(0.5, Math.min(15, src.maxPortfolioHeatPct)),
        maxSameSidePositions: Math.max(1, Math.min(6, Math.round(src.maxSameSidePositions))),
        minLiqSafetyPct: Math.max(15, Math.min(70, src.minLiqSafetyPct)),
        minVolumeUsdt: Math.max(0, src.minVolM * 1_000_000),
        maxSpreadBps: Math.max(1, Math.min(30, src.maxSpreadBps)),
      };
      const res = await fetch('/api/live-trading', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'update_live_settings', settings: settingsPayload }),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.ok) {
        onToast('Synced Capital & Filter limits to LIVE Guard ✔', 'info');
        onSettingsSynced?.();
      } else {
        onToast(json?.error || 'Failed to sync LIVE Guard limits', 'bad');
      }
    },
    [onSettingsSynced, onToast]
  );

  const pushToServerNow = useCallback(
    (updated: ClientSettings, includeExecutionMode = false, livePatch?: Record<string, any>) => {
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
      setSyncBadge('syncing');
      syncTimerRef.current = setTimeout(() => {
        const reqs: Promise<any>[] = [
          fetch('/api/auto-trade', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'update_settings',
              settings: buildServerPatch(updated, includeExecutionMode),
              clearEmergency: includeExecutionMode && updated.executionMode === 'AUTO',
            }),
          }).then((r) => r.json()),
        ];
        if (tradingMode === 'LIVE' && livePatch && Object.keys(livePatch).length > 0) {
          reqs.push(
            fetch('/api/live-trading', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'update_live_settings',
                settings: livePatch,
              }),
            }).then((r) => r.json())
          );
        }
        Promise.all(reqs)
          .then(([j, lj]) => {
            if (j?.ok && (!lj || lj.ok)) {
              setSyncBadge('saved');
              onSettingsSynced?.();
            } else {
              setSyncBadge('unsaved');
            }
          })
          .catch(() => setSyncBadge('offline'));
      }, 450);
    },
    [onSettingsSynced, tradingMode]
  );

  const commitUpdate = (patch: Partial<ClientSettings>, bypassRiskGuard = false) => {
    if (!bypassRiskGuard) {
      const nextRisk = patch.riskPct ?? s.riskPct;
      const nextLev = patch.maxLev ?? s.maxLev;
      const nextSafety = patch.minLiqSafetyPct ?? s.minLiqSafetyPct;
      const warnings: string[] = [];
      if (patch.riskPct !== undefined && nextRisk > 2 && nextRisk !== s.riskPct) {
        warnings.push(`Risk per trade increased to ${nextRisk}% (above recommended 2%)`);
      }
      if (patch.maxLev !== undefined && nextLev > 20 && nextLev !== s.maxLev) {
        warnings.push(`Max leverage increased to ${nextLev}x (higher liquidation sensitivity)`);
      }
      if (patch.minLiqSafetyPct !== undefined && nextSafety < 20 && nextSafety !== s.minLiqSafetyPct) {
        warnings.push(`Liquidation safety margin dropped to ${nextSafety}%`);
      }
      if (warnings.length > 0) {
        setPendingSensitiveRisk({ patch, reason: warnings.join(' · ') });
        setSyncBadge('unsaved');
        return;
      }
    }

    const includeExecutionMode = patch.executionMode !== undefined;
    const livePatch = tradingMode === 'LIVE' ? buildLiveSyncPatch(patch) : undefined;
    engine.setSettings(patch);
    const updated = { ...engine.getSettings() };
    setS(updated);
    pushToServerNow(updated, includeExecutionMode, livePatch);
  };

  const commitScores = () => {
    const updated = { ...engine.normalizeScores() };
    setS(updated);
    pushToServerNow(updated, false);
  };

  const resetSection = (section: Exclude<SectionKey, 'ALL'>) => {
    const D = DEFAULT_CLIENT_SETTINGS;
    let patch: Partial<ClientSettings> = {};
    if (section === 'A') {
      patch = {
        mode: D.mode,
        earlyTriggerTf: D.earlyTriggerTf,
        minTier: D.minTier,
        minScore: D.minScore,
        strongScore: D.strongScore,
        watchScore: D.watchScore,
        autoScan: D.autoScan,
        earlyWeights: { ...DEFAULT_EARLY_WEIGHTS },
        classicWeights: { ...DEFAULT_CLASSIC_WEIGHTS },
      };
    } else if (section === 'B') {
      patch = {
        riskPct: D.riskPct,
        maxLev: D.maxLev,
        maxOpenPositions: D.maxOpenPositions,
        equalAllocationEnabled: D.equalAllocationEnabled,
        cashReservePct: D.cashReservePct,
        maxPortfolioHeatPct: D.maxPortfolioHeatPct,
        maxSameSidePositions: D.maxSameSidePositions,
        dailyLossLimitUsdt: D.dailyLossLimitUsdt,
        dailyLossLimitPct: D.dailyLossLimitPct,
        minLiqSafetyPct: D.minLiqSafetyPct,
      };
    } else if (section === 'C') {
      patch = {
        tpPcts: [...D.tpPcts],
        trailingStopEnabled: D.trailingStopEnabled,
        limitExpireBars: D.limitExpireBars,
        cancelChasedAtr: D.cancelChasedAtr,
        allowReentry: D.allowReentry,
        reentryCooldownBars: D.reentryCooldownBars,
        smartProfitShield: D.smartProfitShield,
        smartTakeProfitEnabled: D.smartTakeProfitEnabled,
        smartTakeProfitMinR: D.smartTakeProfitMinR,
        smartTakeProfitPartialPct: D.smartTakeProfitPartialPct,
        smartTakeProfitSensitivity: D.smartTakeProfitSensitivity,
        takerFee: D.takerFee,
        makerFee: D.makerFee,
        slip: D.slip,
      };
    } else if (section === 'D') {
      patch = {
        universe: D.universe,
        minVolM: D.minVolM,
        maxSpreadBps: D.maxSpreadBps,
        liquidityRadarGate: D.liquidityRadarGate,
        btcFilterEnabled: D.btcFilterEnabled,
        filterFlags: { ...D.filterFlags },
        favorites: [...D.favorites],
      };
    } else if (section === 'E') {
      patch = {
        executionMode: 'MANUAL',
      };
    } else if (section === 'F') {
      patch = {
        soundOn: D.soundOn,
        vibrateOn: D.vibrateOn,
        notifyOn: D.notifyOn,
        wakeLock: D.wakeLock,
        notifyPrefs: { ...D.notifyPrefs },
      };
    }
    commitUpdate(patch, true);
    onToast(`Restored defaults for section (${section}) ✔`, 'info');
  };

  const tfs = resolveModeConfig(s.mode, s.earlyTriggerTf);
  const a = engine.apiState;
  const f = engine.wsStatus();
  const sc = engine.scanState;

  const toggleSwitch = (k: keyof ClientSettings, label: string) => (
    <div className="tog" key={k}>
      <span>{label}</span>
      <div
        className={`sw ${s[k] ? 'on' : ''}`}
        onClick={() => {
          const val = !s[k];
          commitUpdate({ [k]: val } as Partial<ClientSettings>);
          if (k === 'wakeLock') engine.updateWakeLock();
        }}
      />
    </div>
  );

  const showSection = (sec: Exclude<SectionKey, 'ALL'>) =>
    activeSection === 'ALL' || activeSection === sec;

  const sectionTabs: { key: SectionKey; label: string }[] = [
    { key: 'ALL', label: 'All' },
    { key: 'A', label: 'A Trading' },
    { key: 'B', label: 'B Capital' },
    { key: 'C', label: 'C Execution' },
    { key: 'D', label: 'D Filters' },
    { key: 'E', label: 'E Engine' },
    { key: 'F', label: 'F Alerts' },
  ];

  const syncTpPct = (idx: 0 | 1 | 2, val: number) => {
    const next: [number, number, number] = [...(s.tpPcts || [40, 35, 25])] as [number, number, number];
    next[idx] = Math.max(5, Math.min(90, Math.round(val)));
    commitUpdate({ tpPcts: next });
  };

  const tpTotal = (s.tpPcts?.[0] ?? 40) + (s.tpPcts?.[1] ?? 35) + (s.tpPcts?.[2] ?? 25);

  return (
    <div>
      {/* Control Center Header + Sync State + Section Filter */}
      <div className="card cx-card-cyan">
        <div className="row sb wrap" style={{ marginBottom: 10 }}>
          <div className="row">
            <Sliders size={17} color="var(--cyan)" />
            <h3 style={{ margin: 0 }}>Quant Control Center & Settings</h3>
          </div>
          <span
            className={`b ${
              syncBadge === 'saved'
                ? 'b-open'
                : syncBadge === 'syncing'
                  ? 'b-good'
                  : syncBadge === 'unsaved'
                    ? 'b-short'
                    : 'b-pend'
            }`}
          >
            {syncBadge === 'saved'
              ? 'Saved & Synced ✔'
              : syncBadge === 'syncing'
                ? 'Syncing…'
                : syncBadge === 'unsaved'
                  ? 'Pending Confirm'
                  : 'Saved Locally'}
          </span>
        </div>

        <div className="chips">
          {sectionTabs.map((t) => (
            <button
              key={t.key}
              type="button"
              className={`chip ${activeSection === t.key ? 'on' : ''}`}
              onClick={() => setActiveSection(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>

        {access && (
          <div
            className={`card ${tradingMode === 'LIVE' ? 'cx-card-red' : 'cx-card-green'}`}
            style={{
              marginTop: 12,
              marginBottom: 0,
              padding: '10px 12px',
            }}
          >
            <div className="row sb wrap" style={{ gap: 8 }}>
              <div className="row" style={{ gap: 6 }}>
                <Shield size={15} color={tradingMode === 'LIVE' ? 'var(--red)' : 'var(--green)'} />
                <strong>Subscription & Active Mode</strong>
              </div>
              <div className="row" style={{ gap: 6 }}>
                <span className={`b ${tradingMode === 'LIVE' ? 'b-short' : 'b-open'}`}>
                  {tradingMode}
                </span>
                {access.plan && <span className="b b-good">{access.plan.name || access.plan.nameAr}</span>}
                {access.daysRemaining != null && (
                  <span className="b b-pend">{access.daysRemaining}d left</span>
                )}
              </div>
            </div>
            <div className="row sb wrap" style={{ marginTop: 8, gap: 8 }}>
              <span className="hint" style={{ margin: 0 }}>
                Permissions: Paper {access.capabilities?.allowPaper ? '✔' : '✕'} · Live{' '}
                {access.capabilities?.allowLive ? '✔' : '✕'} · Auto{' '}
                {access.capabilities?.allowAutoTrade ? '✔' : '✕'} · Exchanges:{' '}
                {(Array.isArray(access.capabilities?.allowedExchanges)
                  ? access.capabilities.allowedExchanges
                  : ['binance', 'mexc']
                )
                  .join(', ')
                  .toUpperCase()}
              </span>
              {onOpenWallet && (
                <button type="button" className="btn sm pri" onClick={onOpenWallet}>
                  <Wallet size={13} />
                  <span>Manage Binance / MEXC & Live Trading</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* SECTION A: Trading Settings + Strategy Mode */}
      {showSection('A') && (
        <>
          <div className="card cx-card-cyan">
            <div className="row sb wrap" style={{ marginBottom: 10 }}>
              <div className="row">
                <TrendingUp size={16} color="var(--cyan)" />
                <h3 style={{ margin: 0 }}>A. Trading Mode & Timeframes</h3>
              </div>
              <button type="button" className="btn sm" onClick={() => resetSection('A')}>
                <RotateCcw size={12} />
                <span>Reset A</span>
              </button>
            </div>

            <div className="seg">
              {(Object.entries(MODES) as [TradingModeKey, { label: string }][]).map(([k, m]) => (
                <button
                  key={k}
                  type="button"
                  className={s.mode === k ? 'on' : ''}
                  onClick={() => {
                    if (k === s.mode) return;
                    setConfirmMode(k);
                  }}
                >
                  {m.label}
                </button>
              ))}
            </div>

            {s.mode === 'early' && (
              <div className="tile" style={{ marginTop: 10 }}>
                <div className="row sb wrap" style={{ marginBottom: 6 }}>
                  <b className="cy" style={{ fontSize: 12.5 }}>
                    ⚡ EARLY ENTRY Trigger Timeframe
                  </b>
                  <span className="hint">Detects breakout from compression before price expansion</span>
                </div>
                <div className="seg">
                  {(['5m', '15m', '1h'] as const).map((tf) => (
                    <button
                      key={tf}
                      type="button"
                      className={s.earlyTriggerTf === tf ? 'on' : ''}
                      onClick={() => {
                        if (s.earlyTriggerTf === tf) return;
                        commitUpdate({ earlyTriggerTf: tf });
                        onModeChanged();
                        engine.reboot();
                      }}
                    >
                      {tf}
                    </button>
                  ))}
                </div>

                <details>
                  <summary>Customize Early-Entry Criteria Weights (6 Components — Sum ≈ 100)</summary>
                  <div className="grid g3" style={{ gap: 8, marginTop: 8 }}>
                    <div>
                      <label className="f">Zone Quality (0-25)</label>
                      <NumInput
                        value={s.earlyWeights?.zoneQuality ?? DEFAULT_EARLY_WEIGHTS.zoneQuality}
                        min={5}
                        max={35}
                        onCommit={(v) =>
                          commitUpdate({
                            earlyWeights: normalizeEarlyWeights({
                              ...s.earlyWeights,
                              zoneQuality: v,
                            }),
                          })
                        }
                      />
                    </div>
                    <div>
                      <label className="f">Structure Shift CHoCH/BOS</label>
                      <NumInput
                        value={s.earlyWeights?.structureShift ?? DEFAULT_EARLY_WEIGHTS.structureShift}
                        min={5}
                        max={35}
                        onCommit={(v) =>
                          commitUpdate({
                            earlyWeights: normalizeEarlyWeights({
                              ...s.earlyWeights,
                              structureShift: v,
                            }),
                          })
                        }
                      />
                    </div>
                    <div>
                      <label className="f">Momentum & Volume RVOL/Delta</label>
                      <NumInput
                        value={s.earlyWeights?.momentumVolume ?? DEFAULT_EARLY_WEIGHTS.momentumVolume}
                        min={5}
                        max={35}
                        onCommit={(v) =>
                          commitUpdate({
                            earlyWeights: normalizeEarlyWeights({
                              ...s.earlyWeights,
                              momentumVolume: v,
                            }),
                          })
                        }
                      />
                    </div>
                    <div>
                      <label className="f">Liquidity & Absorption</label>
                      <NumInput
                        value={s.earlyWeights?.liquidityConfirm ?? DEFAULT_EARLY_WEIGHTS.liquidityConfirm}
                        min={5}
                        max={30}
                        onCommit={(v) =>
                          commitUpdate({
                            earlyWeights: normalizeEarlyWeights({
                              ...s.earlyWeights,
                              liquidityConfirm: v,
                            }),
                          })
                        }
                      />
                    </div>
                    <div>
                      <label className="f">HTF Alignment (MTF)</label>
                      <NumInput
                        value={s.earlyWeights?.mtfAlignment ?? DEFAULT_EARLY_WEIGHTS.mtfAlignment}
                        min={5}
                        max={30}
                        onCommit={(v) =>
                          commitUpdate({
                            earlyWeights: normalizeEarlyWeights({
                              ...s.earlyWeights,
                              mtfAlignment: v,
                            }),
                          })
                        }
                      />
                    </div>
                    <div>
                      <label className="f">Stop & R:R Quality</label>
                      <NumInput
                        value={s.earlyWeights?.stopRrQuality ?? DEFAULT_EARLY_WEIGHTS.stopRrQuality}
                        min={3}
                        max={25}
                        onCommit={(v) =>
                          commitUpdate({
                            earlyWeights: normalizeEarlyWeights({
                              ...s.earlyWeights,
                              stopRrQuality: v,
                            }),
                          })
                        }
                      />
                    </div>
                  </div>
                </details>
              </div>
            )}

            <details style={{ marginTop: 10 }}>
              <summary>Customize Classic 9-Factor Weights (HTF / Trend / Setup / Mom / SMC / Loc / Flow / Deriv / Book)</summary>
              <div className="grid g3" style={{ gap: 8, marginTop: 8 }}>
                {(
                  [
                    ['htf', 'HTF Bias'],
                    ['trend', 'Trend Structure'],
                    ['setup', 'Setup Alignment'],
                    ['mom', 'Momentum / RSI'],
                    ['smc', 'SMC Zones'],
                    ['loc', 'Key Levels / Loc'],
                    ['flow', 'Order Flow'],
                    ['deriv', 'Derivatives / OI'],
                    ['book', 'Order Book'],
                  ] as const
                ).map(([ck, clabel]) => (
                  <div key={ck}>
                    <label className="f">{clabel}</label>
                    <NumInput
                      value={s.classicWeights?.[ck] ?? DEFAULT_CLASSIC_WEIGHTS[ck]}
                      min={1}
                      max={40}
                      onCommit={(v) =>
                        commitUpdate({
                          classicWeights: normalizeClassicWeights({
                            ...(s.classicWeights || DEFAULT_CLASSIC_WEIGHTS),
                            [ck]: v,
                          }),
                        })
                      }
                    />
                  </div>
                ))}
              </div>
            </details>

            <div className="hint" style={{ marginTop: 8 }}>
              Trigger {tfs.trigger} · Setup {tfs.setup} · Trend {tfs.trend}
              {tfs.htf ? ` · HTF ${tfs.htf}` : ''} —{' '}
              {s.mode === 'early'
                ? 'Captures early move inception (compression + CHoCH + liquidity + FVG) with strict Anti-FOMO filtering.'
                : s.mode === 'scalp'
                  ? 'Shorter trades, higher frequency, higher noise'
                  : s.mode === 'swing'
                    ? 'Longer trades, fewer signals, wider stops'
                    : 'Balanced quality and frequency (Recommended)'}
            </div>

            <div className="sep" />
            <label className="f">Minimum Signal & Alert Tier</label>
            <div className="seg">
              <button
                type="button"
                className={s.minTier === 'GOOD' ? 'on' : ''}
                onClick={() => commitUpdate({ minTier: 'GOOD' })}
              >
                GOOD & Higher
              </button>
              <button
                type="button"
                className={s.minTier === 'STRONG' ? 'on' : ''}
                onClick={() => commitUpdate({ minTier: 'STRONG' })}
              >
                STRONG Only
              </button>
            </div>
            <div className="grid g3">
              <div>
                <label className="f">GOOD Score</label>
                <NumInput
                  value={s.minScore}
                  min={50}
                  max={95}
                  onCommit={(v) => {
                    commitUpdate({ minScore: Math.round(v) });
                    commitScores();
                  }}
                />
              </div>
              <div>
                <label className="f">STRONG Score</label>
                <NumInput
                  value={s.strongScore}
                  min={60}
                  max={98}
                  onCommit={(v) => {
                    commitUpdate({ strongScore: Math.round(v) });
                    commitScores();
                  }}
                />
              </div>
              <div>
                <label className="f">Watchlist Score</label>
                <NumInput
                  value={s.watchScore}
                  min={45}
                  max={90}
                  onCommit={(v) => {
                    commitUpdate({ watchScore: Math.round(v) });
                    commitScores();
                  }}
                />
              </div>
            </div>
            {toggleSwitch('autoScan', 'Auto-emit signals on every candle close')}
          </div>
        </>
      )}

      {/* SECTION B: Capital & Risk Management */}
      {showSection('B') && (
        <div className="card cx-card-green">
          <div className="row sb wrap" style={{ marginBottom: 10 }}>
            <div className="row">
              <Wallet size={16} color="var(--green)" />
              <h3 style={{ margin: 0 }}>B. Capital & Equal Allocation Management</h3>
            </div>
            <button type="button" className="btn sm" onClick={() => resetSection('B')}>
              <RotateCcw size={12} />
              <span>Reset B</span>
            </button>
          </div>

          {tradingMode === 'LIVE' && (
            <div className="card cx-card-red" style={{ marginBottom: 10, padding: '10px 12px' }}>
              <div className="row sb wrap" style={{ gap: 8 }}>
                <div style={{ flex: 1, minWidth: 220 }}>
                  <div className="hint" style={{ color: '#ffc0cb', margin: 0 }}>
                    <b>LIVE Mode Active ({activeConnection ? `${activeConnection.exchange.toUpperCase()} ${activeConnection.marketType}` : 'Exchange'}):</b> Live trades enforce your Exchange Balance & LIVE Guard Limits first.
                  </div>
                  {liveSettings && (
                    <div className="hint num" style={{ color: '#ffd8df', fontSize: 11, marginTop: 4 }}>
                      Active LIVE Guard: Risk <b>{liveSettings.riskPct}%</b> · MaxLev <b>{liveSettings.maxLeverage}x</b> · MaxPos <b>{liveSettings.maxOpenPositions}</b> · AssetCap <b>{liveSettings.maxAssetExposurePct}%</b> · MinVol <b>${(Number(liveSettings.minVolumeUsdt ?? 0) / 1e6).toFixed(0)}M</b> · MaxSpread <b>{liveSettings.maxSpreadBps}bps</b> · Symbols:{' '}
                      <b>{Array.isArray(liveSettings.allowedSymbols) && liveSettings.allowedSymbols.length ? liveSettings.allowedSymbols.join(',') : 'All Universe'}</b>
                    </div>
                  )}
                </div>
                <div className="row wrap" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="btn sm pri"
                    onClick={() => syncAllToLiveGuard(s)}
                  >
                    Sync B &amp; D to LIVE
                  </button>
                  {onOpenWallet && (
                    <button type="button" className="btn sm red" onClick={onOpenWallet}>
                      Edit LIVE Limits
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          <div className="grid g2">
            <div>
              <label className="f">
                {tradingMode === 'LIVE' ? 'Reference Equity (LIVE Exchange USDT)' : 'Calculator Reference Equity (USDT)'}
              </label>
              <div className="row" style={{ gap: 6 }}>
                <NumInput
                  value={s.equity}
                  min={1}
                  max={10000000}
                  onCommit={(v) => commitUpdate({ equity: v })}
                />
                {tradingMode === 'LIVE' && liveSnapshot && Number(liveSnapshot.totalBalanceUsdt ?? 0) > 0 ? (
                  <button
                    type="button"
                    className="btn sm red"
                    style={{ whiteSpace: 'nowrap' }}
                    onClick={() => {
                      commitUpdate({ equity: Number(Number(liveSnapshot.totalBalanceUsdt ?? 0).toFixed(2)) });
                      onToast('Synced with LIVE exchange balance ✔', 'info');
                    }}
                  >
                    Sync LIVE ({Number(liveSnapshot.totalBalanceUsdt ?? 0).toFixed(2)}$)
                  </button>
                ) : wallet ? (
                  <button
                    type="button"
                    className="btn sm"
                    style={{ whiteSpace: 'nowrap' }}
                    onClick={() => {
                      commitUpdate({ equity: Number(Number(wallet.balanceUsdt ?? 0).toFixed(2)) });
                      onToast('Synced with paper wallet balance ✔', 'info');
                    }}
                  >
                    Sync ({Number(wallet.balanceUsdt ?? 0).toFixed(0)}$)
                  </button>
                ) : null}
              </div>
            </div>
            <div>
              <label className="f">Risk per Trade % (Strict Precedence)</label>
              <NumInput
                value={s.riskPct}
                min={0.1}
                max={10}
                onCommit={(v) => commitUpdate({ riskPct: v })}
              />
            </div>
            <div>
              <label className="f">Unallocated Cash Reserve %</label>
              <NumInput
                value={s.cashReservePct}
                min={0}
                max={50}
                onCommit={(v) => commitUpdate({ cashReservePct: v })}
              />
            </div>
            <div>
              <label className="f">Max Leverage</label>
              <NumInput
                value={s.maxLev}
                min={1}
                max={50}
                onCommit={(v) => commitUpdate({ maxLev: Math.round(v) })}
              />
            </div>
          </div>

          {toggleSwitch(
            'equalAllocationEnabled',
            'Equal Capital Allocation Across Positions (Sleeves)'
          )}

          <label className="f">Max Concurrent Open Positions (Presets or Custom)</label>
          <div className="row wrap" style={{ gap: 6 }}>
            <div className="chips" style={{ flex: 1 }}>
              {[1, 3, 5, 8, 10].map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`chip ${s.maxOpenPositions === n ? 'on' : ''}`}
                  onClick={() => commitUpdate({ maxOpenPositions: n })}
                >
                  {n} {n === 1 ? 'pos' : 'pos'}
                </button>
              ))}
            </div>
            <div style={{ width: 92 }}>
              <NumInput
                value={s.maxOpenPositions}
                min={1}
                max={15}
                onCommit={(v) => commitUpdate({ maxOpenPositions: Math.round(v) })}
              />
            </div>
          </div>

          <details>
            <summary>Daily Risk Limits & Liquidation Safety (Risk Guard)</summary>
            <div className="grid g2" style={{ marginTop: 8 }}>
              <div>
                <label className="f">Max Portfolio Heat %</label>
                <NumInput
                  value={s.maxPortfolioHeatPct}
                  min={1}
                  max={30}
                  onCommit={(v) => commitUpdate({ maxPortfolioHeatPct: v })}
                />
              </div>
              <div>
                <label className="f">Max Same-Direction Positions</label>
                <NumInput
                  value={s.maxSameSidePositions}
                  min={1}
                  max={10}
                  onCommit={(v) => commitUpdate({ maxSameSidePositions: Math.round(v) })}
                />
              </div>
              <div>
                <label className="f">Daily Loss Limit (USDT)</label>
                <NumInput
                  value={s.dailyLossLimitUsdt}
                  min={10}
                  max={1000000}
                  onCommit={(v) => commitUpdate({ dailyLossLimitUsdt: v })}
                />
              </div>
              <div>
                <label className="f">Daily Loss Limit %</label>
                <NumInput
                  value={s.dailyLossLimitPct}
                  min={0.5}
                  max={50}
                  onCommit={(v) => commitUpdate({ dailyLossLimitPct: v })}
                />
              </div>
              <div>
                <label className="f">Min Liquidation Safety Buffer %</label>
                <NumInput
                  value={s.minLiqSafetyPct}
                  min={10}
                  max={70}
                  onCommit={(v) => commitUpdate({ minLiqSafetyPct: v })}
                />
              </div>
            </div>
          </details>

          <div className="hint" style={{ marginTop: 8 }}>
            Strict Risk Precedence: Sleeve allocation caps margin while Risk % caps maximum loss —
            wider stops automatically reduce position size rather than raising leverage.
          </div>
        </div>
      )}

      {/* SECTION C: Trade Management */}
      {showSection('C') && (
        <div className="card cx-card-gold">
          <div className="row sb wrap" style={{ marginBottom: 10 }}>
            <div className="row">
              <Shield size={16} color="var(--gold)" />
              <h3 style={{ margin: 0 }}>C. Trade Execution, Targets & Smart Protection</h3>
            </div>
            <button type="button" className="btn sm" onClick={() => resetSection('C')}>
              <RotateCcw size={12} />
              <span>Reset C</span>
            </button>
          </div>

          <div className="grid g3">
            <div>
              <label className="f">TP1 Close %</label>
              <NumInput
                value={s.tpPcts?.[0] ?? 40}
                min={5}
                max={90}
                onCommit={(v) => syncTpPct(0, v)}
              />
            </div>
            <div>
              <label className="f">TP2 Close %</label>
              <NumInput
                value={s.tpPcts?.[1] ?? 35}
                min={5}
                max={90}
                onCommit={(v) => syncTpPct(1, v)}
              />
            </div>
            <div>
              <label className="f">TP3 Close % (Sum {tpTotal}%)</label>
              <NumInput
                value={s.tpPcts?.[2] ?? 25}
                min={5}
                max={90}
                onCommit={(v) => syncTpPct(2, v)}
              />
            </div>
          </div>
          {tpTotal !== 100 && (
            <div className="hint gold">Note: TP1/TP2/TP3 ratios auto-normalize to 100% upon save.</div>
          )}

          {toggleSwitch('trailingStopEnabled', 'Trailing Stop & Break-Even After TP1')}
          {toggleSwitch(
            'smartProfitShield',
            'Smart Profit Shield (Peak profit lock + liquidity reversal exit)'
          )}
          {toggleSwitch(
            'smartTakeProfitEnabled',
            'Smart Take-Profit (Monitor 1m/5m momentum decay & candle reversals)'
          )}

          {s.smartTakeProfitEnabled && (
            <>
              <label className="f">Early Reversal Detection Sensitivity</label>
              <div className="seg">
                {(
                  [
                    ['conservative', 'Conservative'],
                    ['balanced', 'Balanced (Recommended)'],
                    ['aggressive', 'Fast (Sensitive)'],
                  ] as [SmartTpSensitivity, string][]
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className={s.smartTakeProfitSensitivity === k ? 'on' : ''}
                    onClick={() => commitUpdate({ smartTakeProfitSensitivity: k })}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="grid g2">
                <div>
                  <label className="f">Min Profit Before Targets (R)</label>
                  <NumInput
                    value={s.smartTakeProfitMinR}
                    min={0.25}
                    max={3}
                    onCommit={(v) => commitUpdate({ smartTakeProfitMinR: v })}
                  />
                </div>
                <div>
                  <label className="f">Partial Close Ratio on Early Reversal %</label>
                  <NumInput
                    value={s.smartTakeProfitPartialPct}
                    min={20}
                    max={80}
                    onCommit={(v) => commitUpdate({ smartTakeProfitPartialPct: Math.round(v) })}
                  />
                </div>
              </div>
            </>
          )}

          <details>
            <summary>Order Expiry, Re-entry & Fees</summary>
            <div className="grid g3" style={{ marginTop: 8 }}>
              <div>
                <label className="f">Limit Expiry (Bars)</label>
                <NumInput
                  value={s.limitExpireBars}
                  min={2}
                  max={48}
                  onCommit={(v) => commitUpdate({ limitExpireBars: Math.round(v) })}
                />
              </div>
              <div>
                <label className="f">Cancel Chased (×ATR)</label>
                <NumInput
                  value={s.cancelChasedAtr}
                  min={1.2}
                  max={5}
                  onCommit={(v) => commitUpdate({ cancelChasedAtr: v })}
                />
              </div>
              <div>
                <label className="f">Re-entry Cooldown (Bars)</label>
                <NumInput
                  value={s.reentryCooldownBars}
                  min={1}
                  max={30}
                  onCommit={(v) => commitUpdate({ reentryCooldownBars: Math.round(v) })}
                />
              </div>
              <div>
                <label className="f">Taker Fee %</label>
                <NumInput
                  value={s.takerFee * 100}
                  decimals={3}
                  min={0}
                  max={0.5}
                  onCommit={(v) => commitUpdate({ takerFee: v / 100 })}
                />
              </div>
              <div>
                <label className="f">Maker Fee %</label>
                <NumInput
                  value={s.makerFee * 100}
                  decimals={3}
                  min={0}
                  max={0.5}
                  onCommit={(v) => commitUpdate({ makerFee: v / 100 })}
                />
              </div>
              <div>
                <label className="f">Slippage % (Default)</label>
                <NumInput
                  value={s.slip * 100}
                  decimals={3}
                  min={0}
                  max={1}
                  onCommit={(v) => commitUpdate({ slip: v / 100 })}
                />
              </div>
            </div>
            {toggleSwitch('allowReentry', 'Allow re-entry on same symbol after cooldown')}
          </details>
        </div>
      )}

      {/* SECTION D: Market Filters */}
      {showSection('D') && (
        <div className="card cx-card-purple">
          <div className="row sb wrap" style={{ marginBottom: 10 }}>
            <div className="row">
              <Filter size={16} color="var(--purple)" />
              <h3 style={{ margin: 0 }}>D. Market, Liquidity & Structure Filters</h3>
            </div>
            <button type="button" className="btn sm" onClick={() => resetSection('D')}>
              <RotateCcw size={12} />
              <span>Reset D</span>
            </button>
          </div>

          <div className="grid g3">
            <div>
              <label className="f">Universe Size</label>
              <NumInput
                value={s.universe}
                min={6}
                max={60}
                onCommit={(v) => commitUpdate({ universe: Math.round(v) })}
              />
            </div>
            <div>
              <label className="f">Min 24h Volume ($M)</label>
              <NumInput
                value={s.minVolM}
                min={1}
                max={1000}
                onCommit={(v) => commitUpdate({ minVolM: v })}
              />
            </div>
            <div>
              <label className="f">Max Allowed Spread (bps)</label>
              <NumInput
                value={s.maxSpreadBps}
                min={1}
                max={50}
                onCommit={(v) => commitUpdate({ maxSpreadBps: v })}
              />
            </div>
          </div>

          {toggleSwitch('liquidityRadarGate', 'Require Liquidity Radar (1m/5m) confirmation for signals')}
          {toggleSwitch('btcFilterEnabled', 'BTC Macro Guard (Block entries against violent BTC shocks)')}

          <details>
            <summary>Detailed Technical Structure Filters (FVG / OB / CHoCH / Momentum)</summary>
            <div style={{ marginTop: 6 }}>
              {(
                [
                  ['useFvg', 'Fair Value Gap Filter (FVG)'],
                  ['useOb', 'Supply & Demand Order Blocks Filter (OB)'],
                  ['useChochBos', 'Structure Shift Filter (CHoCH / BOS)'],
                  ['useMomentum', 'Momentum & Volume Surge Filter (RVOL)'],
                  ['useOrderFlow', 'Live Order Flow Delta Filter'],
                  ['btcShockBlock', 'Block trading during sudden BTC shocks'],
                ] as const
              ).map(([fk, flabel]) => (
                <div className="tog" key={fk}>
                  <span>{flabel}</span>
                  <div
                    className={`sw ${s.filterFlags?.[fk] !== false ? 'on' : ''}`}
                    onClick={() =>
                      commitUpdate({
                        filterFlags: {
                          ...s.filterFlags,
                          [fk]: !(s.filterFlags?.[fk] !== false),
                        },
                      })
                    }
                  />
                </div>
              ))}
            </div>
          </details>

          <label className="f">Pinned Favorites (comma-separated)</label>
          <input
            style={{ direction: 'ltr' }}
            value={Array.isArray(s.favorites) ? s.favorites.join(',') : ''}
            onChange={(e) =>
              commitUpdate({
                favorites: e.target.value
                  .toUpperCase()
                  .split(/[\s,]+/)
                  .filter(Boolean)
                  .map((x) => (x.endsWith('USDT') ? x : `${x}USDT`)),
              })
            }
          />
          <div style={{ marginTop: 10 }}>
            <button
              type="button"
              className="btn"
              onClick={() => {
                onModeChanged();
                engine.reboot();
              }}
            >
              Apply & Rescan
            </button>
          </div>
        </div>
      )}

      {/* SECTION E: Automated Engine & Backend Persistence */}
      {showSection('E') && (
        <>
          <div className="card cx-card-cyan">
            <div className="row sb wrap" style={{ marginBottom: 10 }}>
              <div className="row">
                <Bot size={16} color="var(--cyan)" />
                <h3 style={{ margin: 0 }}>E. Automated Engine & 24/7 Continuous Runner</h3>
              </div>
              <button type="button" className="btn sm" onClick={() => resetSection('E')}>
                <RotateCcw size={12} />
                <span>Reset E</span>
              </button>
            </div>

            <label className="f">
              {tradingMode === 'LIVE' ? 'LIVE Execution Mode (Real Account)' : 'Default Execution Mode'}
            </label>
            <div className="seg">
              {(
                [
                  ['MANUAL', 'Manual — Signals Only (MANUAL)'],
                  ['AUTO', 'Auto — Automated Execution (AUTO)'],
                ] as [ExecutionMode, string][]
              ).map(([modeKey, lbl]) => {
                const activeExecMode =
                  tradingMode === 'LIVE'
                    ? liveSettings?.autoTradeEnabled && !liveSettings?.liveEmergencyStopped
                      ? 'AUTO'
                      : 'MANUAL'
                    : botSettings?.executionMode || s.executionMode;
                return (
                  <button
                    key={modeKey}
                    type="button"
                    className={activeExecMode === modeKey ? 'on' : ''}
                    onClick={() => {
                      if (
                        tradingMode === 'LIVE' &&
                        modeKey === 'AUTO' &&
                        liveSettings?.liveEmergencyStopped
                      ) {
                        onToast('Clear LIVE EMERGENCY STOP in Wallet before enabling LIVE Auto', 'bad');
                        return;
                      }
                      commitUpdate({ executionMode: modeKey });
                    }}
                  >
                    {lbl}
                  </button>
                );
              })}
            </div>
            <div className="hint" style={{ marginTop: 8 }}>
              Supports an independent background worker (<span className="mono">bun run worker</span>) running
              24/7 outside the browser, persisting heartbeats, logs, and portfolio state to Supabase.
            </div>
          </div>

          <div className={`card ${supaInfo?.status?.connected ? 'cx-card-green' : 'cx-card-gold'}`}>
            <div className="row" style={{ marginBottom: 10 }}>
              <Database size={16} color={supaInfo?.status?.connected ? 'var(--green)' : 'var(--gold)'} />
              <h3 style={{ margin: 0 }}>Supabase Database & Backend Storage</h3>
            </div>
            <div className="kv">
              <span>Current Status</span>
              <span className={`num ${supaInfo?.status?.connected ? 'pos' : 'gold'}`}>
                {supaInfo?.status?.connected
                  ? 'Connected to Supabase (Service Role)'
                  : supaInfo?.status?.missingServiceKey
                    ? 'Service Role Key Missing'
                    : supaInfo?.status?.configured
                      ? 'Supabase Tables Pending Setup'
                      : 'Local Persistent Storage (.data) Fallback Active'}
              </span>
            </div>
            <div className="kv">
              <span>Web Push VAPID Keys</span>
              <span
                className={`num ${
                  supaInfo?.vapid?.keyPairMismatch
                    ? 'bad'
                    : supaInfo?.vapid?.persistentEnv
                      ? 'pos'
                      : 'gold'
                }`}
              >
                {supaInfo?.vapid?.keyPairMismatch
                  ? 'Keypair Mismatch (Check Public/Private Env Keys)'
                  : supaInfo?.vapid?.persistentEnv
                    ? 'Configured in Environment ✔'
                    : 'Temporary Local Keys (Add to Env Before Launch)'}
              </span>
            </div>
            {supaInfo?.status?.message && (
              <div className="hint" style={{ marginTop: 6 }}>
                {supaInfo.status.message}
              </div>
            )}
            {supaInfo?.status?.tables && Object.keys(supaInfo.status.tables).length > 0 && (
              <div className="row wrap" style={{ marginTop: 8 }}>
                {Object.entries(supaInfo.status.tables).map(([tbl, st]: [string, any]) => (
                  <span key={tbl} className={`b ${st.exists ? 'b-open' : 'b-pend'}`}>
                    {tbl}: {st.exists ? 'Ready' : 'Missing'}
                  </span>
                ))}
              </div>
            )}
            <div className="row wrap" style={{ marginTop: 10 }}>
              {supaInfo?.schemaSql && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(supaInfo.schemaSql);
                      onToast('Copied updated supabase/schema.sql ✔', 'info');
                    } catch {
                      onToast('Copy failed', 'bad');
                    }
                  }}
                >
                  <Copy size={13} />
                  <span>Copy Updated Supabase SQL</span>
                </button>
              )}
              <button
                type="button"
                className="btn sm"
                disabled={checkingSupa}
                onClick={fetchSupaStatus}
              >
                <RefreshCw size={13} />
                <span>{checkingSupa ? 'Checking…' : 'Refresh Readiness Check'}</span>
              </button>
            </div>
          </div>
        </>
      )}

      {/* SECTION F: Notifications & Telegram */}
      {showSection('F') && (
        <>
          <div className="card cx-card-purple">
            <div className="row sb wrap" style={{ marginBottom: 10 }}>
              <div className="row">
                <Bell size={16} color="var(--purple)" />
                <h3 style={{ margin: 0 }}>F. Notifications, Web Push & Telegram</h3>
              </div>
              <button type="button" className="btn sm" onClick={() => resetSection('F')}>
                <RotateCcw size={12} />
                <span>Reset F</span>
              </button>
            </div>

            {toggleSwitch('soundOn', 'Alert Sound')}
            {toggleSwitch('vibrateOn', 'Haptic Vibration')}
            {toggleSwitch('notifyOn', 'Browser Notifications')}
            {toggleSwitch('wakeLock', 'Keep Screen Awake During Live Scan')}

            <details>
              <summary>Notification Event Filters (Open / Close / Risk / Error)</summary>
              <div style={{ marginTop: 6 }}>
                {(
                  [
                    ['onOpen', 'Notify on new trade entry'],
                    ['onClose', 'Notify on trade close or TP / SL hit'],
                    ['onRisk', 'Notify on risk limits & liquidation proximity'],
                    ['onError', 'Notify on backend engine errors'],
                  ] as const
                ).map(([nk, nlabel]) => (
                  <div className="tog" key={nk}>
                    <span>{nlabel}</span>
                    <div
                      className={`sw ${s.notifyPrefs?.[nk] !== false ? 'on' : ''}`}
                      onClick={() =>
                        commitUpdate({
                          notifyPrefs: {
                            ...s.notifyPrefs,
                            [nk]: !(s.notifyPrefs?.[nk] !== false),
                          },
                        })
                      }
                    />
                  </div>
                ))}
              </div>
            </details>

            <div style={{ marginTop: 10 }} className="row wrap">
              <button
                type="button"
                className={`btn sm ${pushSubscribed ? 'red' : 'pri'}`}
                onClick={async () => {
                  if (pushSubscribed) {
                    await unsubscribeWebPush();
                    onPushChange(false);
                    onToast('Push notifications disabled', 'info');
                  } else {
                    const res = await subscribeWebPush();
                    if (res.ok) {
                      onPushChange(true);
                      onToast('Background Web Push enabled ✔', 'info');
                    } else {
                      onToast(res.error || 'Failed to enable Web Push', 'bad');
                    }
                  }
                }}
              >
                <BellRing size={14} />
                <span>
                  {pushSubscribed ? 'Disable Background Push' : 'Enable Background Web Push'}
                </span>
              </button>
              <button type="button" className="btn sm" onClick={() => engine.beep('strong')}>
                Test Sound
              </button>
            </div>
          </div>

          <div className="card cx-card-cyan">
            <div className="row" style={{ marginBottom: 10 }}>
              <Radio size={16} color="var(--cyan)" />
              <h3 style={{ margin: 0 }}>Telegram Alerts</h3>
            </div>
            {toggleSwitch('tgOn', 'Send Signals & Events to Telegram')}
            <label className="f">Bot Token (from @BotFather)</label>
            <input
              type="password"
              autoComplete="off"
              value={s.tgToken}
              onChange={(e) => commitUpdate({ tgToken: e.target.value.trim() })}
            />
            <label className="f">Chat ID</label>
            <input
              value={s.tgChat}
              onChange={(e) => commitUpdate({ tgChat: e.target.value.trim() })}
            />
            <div style={{ marginTop: 10 }} className="row wrap">
              <button
                type="button"
                className="btn sm"
                onClick={async () => {
                  commitUpdate({ tgOn: true });
                  const r = await engine.telegram('✅ CIPHER X PRO — Test message. Connection active.');
                  onToast(r.ok ? 'Test message delivered ✔' : `Failed: ${r.err || ''}`, r.ok ? 'info' : 'bad');
                }}
              >
                Send Test Message
              </button>
            </div>
          </div>
        </>
      )}

      {/* PWA, Advanced, Diagnostics & Risk Warning (always accessible at bottom when ALL or E/F) */}
      {(activeSection === 'ALL' || activeSection === 'E' || activeSection === 'F') && (
        <>
          <div className="card cx-card-cyan">
            <div className="row" style={{ marginBottom: 10 }}>
              <Smartphone size={16} color="var(--cyan)" />
              <h3 style={{ margin: 0 }}>Installed App (PWA) & Offline Support</h3>
            </div>
            <div className="kv">
              <span>Install Status</span>
              <span>
                {isInstalled ? (
                  <span className="pos">
                    <CheckCircle2 size={13} style={{ display: 'inline' }} /> Installed as Standalone App
                  </span>
                ) : (
                  'Running in Browser (Installable)'
                )}
              </span>
            </div>
            <div className="kv">
              <span>Last Offline Snapshot</span>
              <span className="num">{lastOfflineAt ? fmtDt(lastOfflineAt) : 'Saving…'}</span>
            </div>
            {!isInstalled && (
              <div style={{ marginTop: 10 }}>
                <button type="button" className="btn sm pri" onClick={promptInstall}>
                  <Download size={14} />
                  <span>Install CIPHER X PRO on Device</span>
                </button>
              </div>
            )}
          </div>

          <div className="card cx-card-purple">
            <div className="row" style={{ marginBottom: 10 }}>
              <Cpu size={16} color="var(--purple)" />
              <h3 style={{ margin: 0 }}>Advanced & Connection Diagnostics</h3>
            </div>
            <label className="f">REST Base</label>
            <input
              style={{ direction: 'ltr' }}
              value={s.apiBase}
              onChange={(e) => commitUpdate({ apiBase: e.target.value.trim() })}
            />
            <label className="f">WebSocket Base</label>
            <input
              style={{ direction: 'ltr' }}
              value={s.wsBase}
              onChange={(e) => commitUpdate({ wsBase: e.target.value.trim() })}
            />
            <div className="row wrap" style={{ marginTop: 10, marginBottom: 12 }}>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  onModeChanged();
                  engine.reboot();
                }}
              >
                Save & Reconnect
              </button>
              <button type="button" className="btn sm red" onClick={() => setConfirmReset(true)}>
                <RotateCcw size={13} />
                <span>Reset All Defaults</span>
              </button>
            </div>

            <div className="kv">
              <span>REST OK / Failed</span>
              <span className="num">
                {a.ok} / {a.fail}
              </span>
            </div>
            <div className="kv">
              <span>API Weight Used (1m)</span>
              <span className="num">{Math.round(a.used)} / 2400</span>
            </div>
            <div className="kv">
              <span>Last Error</span>
              <span className="num">{a.lastErr || '—'}</span>
            </div>
            <div className="kv">
              <span>Rate-Limit Cooldown</span>
              <span className="num">
                {nowMs > 0 && nowMs < a.banUntil ? fmtCountdown(a.banUntil - nowMs) : 'None'}
              </span>
            </div>
            <div className="kv">
              <span>WebSocket /market & /public</span>
              <span className="num">
                {f.market} / {f.public}
              </span>
            </div>
            <div className="kv">
              <span>Scan Cycles / Errors</span>
              <span className="num">
                {sc.cycles} / {sc.errors}
              </span>
            </div>
            <div className="kv">
              <span>Server Clock Offset</span>
              <span className="num">{Math.round(a.offset)} ms</span>
            </div>
            <div className="kv">
              <span>Stored Signals</span>
              <span className="num">{engine.getSignals().length}</span>
            </div>
          </div>

          <div className="card cx-card-gold">
            <div className="row" style={{ marginBottom: 8 }}>
              <AlertTriangle size={16} color="var(--gold)" />
              <h3 style={{ margin: 0 }}>Risk Disclosure</h3>
            </div>
            <div className="hint" style={{ lineHeight: 1.9 }}>
              The default execution mode is Paper Trading for risk-free simulation. Enabling LIVE
              trading with connected Binance or MEXC API keys submits real orders on your account.
              Leveraged futures carry substantial risk; validate strategies on Performance and Paper
              Wallet before trading live capital.
            </div>
          </div>
        </>
      )}

      {/* Neon Modals */}
      <NeonModal
        open={Boolean(confirmMode)}
        onClose={() => setConfirmMode(null)}
        title="Switch Trading Mode & Timeframes"
        subtitle={confirmMode ? MODES[confirmMode].label : ''}
        tone="cyan"
        icon={<TrendingUp size={18} />}
        footer={
          <>
            <button type="button" className="btn sm" onClick={() => setConfirmMode(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn sm pri"
              onClick={() => {
                if (!confirmMode) return;
                const target = confirmMode;
                setConfirmMode(null);
                commitUpdate({ mode: target });
                onModeChanged();
                engine.reboot();
              }}
            >
              Continue & Reload
            </button>
          </>
        }
      >
        <div className="hint" style={{ lineHeight: 1.8 }}>
          Switching trading mode to{' '}
          <b className="cy">{confirmMode ? MODES[confirmMode].label : ''}</b> will reload candles
          and recompute analytics across the updated timeframes.
        </div>
      </NeonModal>

      <NeonModal
        open={Boolean(pendingSensitiveRisk)}
        onClose={() => {
          setPendingSensitiveRisk(null);
          setS({ ...engine.getSettings() });
          setSyncBadge('saved');
        }}
        title="Sensitive Risk Override"
        subtitle="Confirmation required before saving elevated risk limits"
        tone="gold"
        icon={<AlertTriangle size={18} />}
        footer={
          <>
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                setPendingSensitiveRisk(null);
                setS({ ...engine.getSettings() });
                setSyncBadge('saved');
              }}
            >
              Revert
            </button>
            <button
              type="button"
              className="btn sm red"
              onClick={() => {
                if (!pendingSensitiveRisk) return;
                const target = pendingSensitiveRisk.patch;
                setPendingSensitiveRisk(null);
                commitUpdate(target, true);
                onToast('Risk override confirmed & saved ✔', 'info');
              }}
            >
              Confirm & Save Override
            </button>
          </>
        }
      >
        <div className="warn" style={{ marginTop: 0, lineHeight: 1.8 }}>
          {pendingSensitiveRisk?.reason}
        </div>
      </NeonModal>

      <NeonModal
        open={confirmReset}
        onClose={() => setConfirmReset(false)}
        title="Confirm Full Settings Reset"
        subtitle="All trading parameters and filters will return to defaults"
        tone="red"
        icon={<RotateCcw size={18} />}
        footer={
          <>
            <button type="button" className="btn sm" onClick={() => setConfirmReset(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn sm red"
              onClick={() => {
                engine.resetSettings();
                const next = { ...engine.getSettings() };
                setS(next);
                pushToServerNow(next, true);
                setConfirmReset(false);
                onToast('All settings restored to defaults ✔', 'info');
              }}
            >
              Confirm Full Reset
            </button>
          </>
        }
      >
        <div className="hint" style={{ lineHeight: 1.8 }}>
          Are you sure you want to reset all parameters to defaults and sync with the server? Your
          closed trade history will not be affected.
        </div>
      </NeonModal>
    </div>
  );
}
