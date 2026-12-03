'use client';

import React, { useEffect, useState } from 'react';
import {
  Activity,
  Bot,
  CheckCircle2,
  Clock,
  Coins,
  Crosshair,
  Download,
  FileSpreadsheet,
  History,
  Lightbulb,
  Play,
  PlayCircle,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Star,
  Target,
  Timer,
  Trophy,
  Wallet,
  Zap,
} from 'lucide-react';
import NeonModal from './NeonModal';
import { MODES } from '@/shared/cx-engine/analyzer';
import { isN, TF_MS } from '@/shared/cx-engine/indicators';
import { sizePosition } from '@/shared/cx-engine/planner';
import { unrealizedR } from '@/shared/cx-engine/backtest';
import {
  isLivePositionActive,
  type BotSettings,
  type ExchangeConnectionPublic,
  type LiveAccountSnapshot,
  type LivePositionRecord,
  type LiveTradingSettings,
  type PaperPosition,
  type PaperWallet,
  type TradingMode,
  type WorkerStatusRecord,
} from '@/shared/cx-engine/types';
import { downloadCsv, downloadJson } from '@/frontend/client/export';
import {
  clsPnL,
  fmtAgo,
  fmtCountdown,
  fmtP,
  OUT_MAP,
  REG_MAP,
  scoreColor,
  shortSym,
} from '@/frontend/client/formatters';
import type { CipherClientEngine, TrackedSignal } from '@/frontend/client/market-engine';
import LiquidityRadar from '@/frontend/components/LiquidityRadar';

interface SignalsTabProps {
  engine: CipherClientEngine;
  wallet: PaperWallet | null;
  botSettings?: BotSettings | null;
  openPositions?: PaperPosition[];
  tradingMode?: TradingMode;
  liveSnapshot?: LiveAccountSnapshot | null;
  livePositions?: LivePositionRecord[];
  liveSettings?: LiveTradingSettings | null;
  activeConnection?: ExchangeConnectionPublic | null;
  restCls?: string;
  wsCls?: string;
  workerState?: WorkerStatusRecord | null;
  autoToggleBusy?: boolean;
  onToggleAutoMode?: () => Promise<void>;
  onOpenChart: (sym: string) => void;
  onOpenMarket?: () => void;
  onOpenSettings?: () => void;
  onOpenWallet?: () => void;
  onExecutePaper: (sym: string, evaluation?: any) => Promise<void>;
  onExecuteLive?: (sym: string, evaluation?: any) => Promise<void>;
  onToast: (msg: string, kind?: 'long' | 'short' | 'bad' | 'info') => void;
  tickVersion: number;
}

function buildSparklineGeometry(closes: number[], width = 220, height = 44) {
  if (closes.length < 2) return null;
  const min = Math.min(...closes);
  const max = Math.max(...closes);
  const span = max - min || 1;
  const pts = closes.map((v, i) => {
    const x = (i / (closes.length - 1)) * width;
    const y = height - 4 - ((v - min) / span) * (height - 10);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const line = pts.join(' ');
  const area = `0,${height} ${line} ${width},${height}`;
  return { line, area };
}

export default function SignalsTab({
  engine,
  wallet,
  botSettings,
  openPositions = [],
  tradingMode = 'PAPER',
  liveSnapshot,
  livePositions = [],
  liveSettings = null,
  activeConnection = null,
  restCls = '',
  wsCls = '',
  workerState = null,
  autoToggleBusy = false,
  onToggleAutoMode,
  onOpenChart,
  onOpenMarket,
  onOpenSettings,
  onOpenWallet,
  onExecutePaper,
  onExecuteLive,
  onToast,
  tickVersion,
}: SignalsTabProps) {
  const [filter, setFilter] = useState<'all' | 'long' | 'short' | 'early'>('all');
  const [tierFilter, setTierFilter] = useState<'all' | 'STRONG' | 'GOOD'>('all');
  const [onlyLiquidityConfirmed, setOnlyLiquidityConfirmed] = useState(false);
  const [confirmCloseId, setConfirmCloseId] = useState<string | null>(null);
  const [confirmLiveSigId, setConfirmLiveSigId] = useState<string | null>(null);
  const [executingId, setExecutingId] = useState<string | null>(null);
  const [countdownTxt, setCountdownTxt] = useState('0:00:00');
  const [nowMs, setNowMs] = useState(0);

  const cfg = engine.getSettings();
  const tfs = engine.tfs();
  const S = engine.storeState;
  const scan = engine.scanState;
  const isAuto = botSettings?.executionMode === 'AUTO' && !botSettings?.emergencyStopped;

  useEffect(() => {
    const update = () => {
      const msTr = TF_MS[tfs.trigger] || 900e3;
      const nextAt = (Math.floor(engine.now() / msTr) + 1) * msTr;
      setCountdownTxt(fmtCountdown(nextAt - engine.now()));
      setNowMs(Date.now());
    };
    const t0 = setTimeout(update, 0);
    const id = setInterval(update, 1000);
    return () => {
      clearTimeout(t0);
      clearInterval(id);
    };
  }, [engine, tfs.trigger]);

  let live = engine.getLiveSignals();
  if (filter === 'long' || filter === 'short') {
    live = live.filter((s) => (filter === 'long') === s.dir > 0);
  } else if (filter === 'early') {
    live = live.filter(
      (s) =>
        (s.earlyEntry || s.evalSnapshot?.earlyEntry)?.entryKind === 'EARLY_ENTRY' ||
        s.strategyMode === 'early' ||
        s.mode === 'early'
    );
  }
  if (tierFilter !== 'all') {
    live = live.filter((s) => s.tier === tierFilter);
  }
  const hasGoodLiquidity = (sym: string, evalOrderFlow?: any) => {
    const flow = engine.rec(sym).report?.orderFlow || evalOrderFlow;
    if (!flow) return true;
    return flow.liquidity?.liquidityPass !== false && flow.verdict !== 'COUNTER_FLOW';
  };
  if (onlyLiquidityConfirmed) {
    live = live.filter((s) => hasGoodLiquidity(s.sym, s.evalSnapshot?.orderFlow));
  }
  const nLive = engine.getLiveSignals().length;
  const done = engine
    .getSignals()
    .filter((s) => s.status !== 'OPEN' && s.status !== 'PENDING')
    .slice(-10)
    .reverse();

  const cands = S.universe
    .map((sym) => engine.rec(sym))
    .filter(
      (r) =>
        r.report &&
        r.report.dir &&
        r.report.tier !== 'NONE' &&
        !engine.getLiveSignals().some((s) => s.sym === r.sym) &&
        (!onlyLiquidityConfirmed || hasGoodLiquidity(r.sym))
    )
    .sort((a, b) => {
      const aOk = a.report?.plan?.ok ? 1 : 0;
      const bOk = b.report?.plan?.ok ? 1 : 0;
      if (aOk !== bOk) return bOk - aOk;
      return (b.report?.score || 0) - (a.report?.score || 0);
    })
    .slice(0, 8);
  const best = cands.find((r) => r.report?.plan?.ok) || cands[0];

  const copyText = async (txt: string) => {
    try {
      await navigator.clipboard.writeText(txt);
      onToast('Copied to clipboard ✔', 'info');
    } catch {
      onToast('Unable to copy to clipboard', 'bad');
    }
  };

  const btcCtx = engine.getBtcContext();
  const btcRec = engine.rec('BTCUSDT');
  const btcSeries =
    (btcRec.candles?.['4h']?.length ? btcRec.candles['4h'] : btcRec.candles?.[tfs.trigger]) || [];
  const btcCloses = btcSeries.slice(-26).map((c) => c.c).filter((n) => Number.isFinite(n));
  const btcFirst = btcCloses[0] ?? 0;
  const btcLast = btcCloses[btcCloses.length - 1] ?? btcRec.price ?? 0;
  const btc4hPct =
    btcCtx?.chg4h != null
      ? btcCtx.chg4h
      : btcFirst > 0 && btcLast > 0
        ? ((btcLast - btcFirst) / btcFirst) * 100
        : btcRec.chg || 0;
  const btcScorePct = Math.round(btcRec.report?.score ?? Math.min(99, Math.max(15, Math.abs(btc4hPct) * 18 + 24)));
  const btcSpark = buildSparklineGeometry(btcCloses);
  const btcUp = (btcCtx?.dir ?? (btc4hPct >= 0 ? 1 : -1)) >= 0;

  const allSignals = engine.getSignals();

  const exportSignalsCsv = () => {
    if (!allSignals.length) {
      onToast('No signals available to export yet', 'bad');
      return;
    }
    const headers = ['ID', 'Symbol', 'Side', 'Tier', 'Score', 'Type', 'Status', 'Entry', 'Stop', 'Exit', 'R', 'Outcome', 'Regime', 'Time'];
    const rows = allSignals.map((s) => [
      s.id,
      s.sym,
      s.dir > 0 ? 'LONG' : 'SHORT',
      s.tier,
      s.score,
      s.type,
      s.status,
      s.entry,
      s.stopCur,
      s.exitPrice ?? '',
      s.R != null ? Number(s.R.toFixed(3)) : '',
      s.outcome || '',
      s.regime,
      new Date(s.t0).toISOString(),
    ]);
    downloadCsv(`cipherx-signals-${new Date().toISOString().slice(0, 10)}.csv`, headers, rows);
    onToast('Exported signals CSV ✔', 'info');
  };

  const exportSignalsJson = () => {
    if (!allSignals.length) {
      onToast('No signals available to export yet', 'bad');
      return;
    }
    downloadJson(`cipherx-signals-${new Date().toISOString().slice(0, 10)}.json`, allSignals);
    onToast('Exported signals JSON ✔', 'info');
  };

  const toggleLiquidityGate = () => {
    const nextGate = !cfg.liquidityRadarGate;
    engine.setSettings({ liquidityRadarGate: nextGate });
    fetch('/api/auto-trade', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'update_settings',
        settings: { liquidityRadarGate: nextGate },
      }),
    }).catch(() => undefined);
    onToast(
      nextGate
        ? 'Liquidity Radar precision gate enforced on signal emission ✔'
        : 'Liquidity precision gate set to advisory mode',
      'info'
    );
  };

  const toggleMinTier = () => {
    const nextTier = cfg.minTier === 'STRONG' ? 'GOOD' : 'STRONG';
    engine.setSettings({ minTier: nextTier });
    fetch('/api/auto-trade', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'update_settings',
        settings: { minTier: nextTier },
      }),
    }).catch(() => undefined);
    onToast(`Minimum signal threshold set to ${nextTier === 'STRONG' ? 'STRONG only' : 'GOOD+'} ✔`, 'info');
  };

  const renderSignalCard = (s: TrackedSignal) => {
    const r = engine.rec(s.sym);
    const price = r.price;
    const L = s.dir > 0;
    const P = (p: number) => fmtP(p, s.tick);
    const meta = r.meta || {};
    const open = s.status === 'OPEN';
    const ur = open ? unrealizedR(s, price) : null;
    const activePaper = tradingMode === 'PAPER' ? openPositions.find((p) => p.symbol === s.sym) : undefined;
    const activeLive =
      tradingMode === 'LIVE'
        ? livePositions.find((p) => p.symbol === s.sym && isLivePositionActive(p.status))
        : undefined;
    const activeMarketType =
      tradingMode === 'LIVE'
        ? (activeConnection?.marketType || meta.marketType || 'futures')
        : (meta.marketType || 'futures');
    const liveFlow = r.report?.orderFlow || s.evalSnapshot?.orderFlow;
    const ee = s.earlyEntry || s.evalSnapshot?.earlyEntry || null;
    const isEarlyEntry = ee?.entryKind === 'EARLY_ENTRY';
    const eeStatusLabel =
      ee?.entryStatus === 'EARLY'
        ? 'Early Entry'
        : ee?.entryStatus === 'WAIT_RETEST'
          ? 'Wait Retest'
          : ee?.entryStatus === 'CANCELLED'
            ? 'Cancelled (Chased)'
            : 'Confirmed';

    const sigTfs = s.tfs || tfs;
    const sigTps = Array.isArray(s.tps) ? s.tps : [];
    const sigRr = Array.isArray(s.rr) ? s.rr : [0, 0, 0];
    const sigChecks = Array.isArray(s.checks) ? s.checks : [];
    const sigReasons = Array.isArray(s.reasons) ? s.reasons : [];
    const sigAgainst = Array.isArray(s.against) ? s.against : [];
    const sigGates = Array.isArray(s.gates) ? s.gates : [];
    const sigWarnings = Array.isArray(s.warnings) ? s.warnings : [];

    const rows: { k: string; n: string; p: number; extra?: string; r?: number; pct?: number; hit?: boolean }[] = [
      { k: 'sl', n: 'Stop', p: s.stopCur, extra: s.stopCur !== s.stop ? '(Trailing)' : '' },
      { k: 'entry', n: 'Entry', p: s.entry },
    ];
    sigTps.forEach((t, k) => {
      if (t && isN(t.p)) {
        rows.push({ k: 'tp', hit: Boolean(t.hit), n: `TP${k + 1}`, p: t.p, r: sigRr[k], pct: t.pct });
      }
    });
    if (isN(price)) rows.push({ k: 'now', n: 'Now', p: price });
    rows.sort((a, b) => b.p - a.p);

    const effEquity =
      tradingMode === 'LIVE' &&
      liveSnapshot &&
      isN(liveSnapshot.totalBalanceUsdt) &&
      liveSnapshot.totalBalanceUsdt > 0
        ? liveSnapshot.totalBalanceUsdt
        : (wallet?.balanceUsdt ?? cfg.equity);
    const effRiskPct =
      tradingMode === 'LIVE' && liveSettings?.riskPct ? liveSettings.riskPct : cfg.riskPct;
    const effMaxLev =
      tradingMode === 'LIVE' && liveSettings?.maxLeverage ? liveSettings.maxLeverage : cfg.maxLev;
    const sz = sizePosition({
      entry: s.entry,
      stop: s.stop,
      equity: effEquity,
      riskPct: effRiskPct,
      maxLev: effMaxLev,
      mmr: cfg.mmr,
      takerFee: meta.takerFee ?? cfg.takerFee,
      minSafetyPct:
        tradingMode === 'LIVE' && liveSettings?.minLiqSafetyPct
          ? liveSettings.minLiqSafetyPct
          : cfg.minLiqSafetyPct,
      step: meta.step,
      minQty: meta.minQty,
      minNotional: meta.minNotional,
      long: L,
      marketType: activeMarketType,
      symbolMaxLev: meta.maxLeverage,
      leverageBrackets: meta.leverageBrackets,
    });

    return (
      <div
        key={s.id}
        className={`card sig ${L ? 'long cx-card-green' : 'short cx-card-red'}`}
      >
        <div className="head">
          <div
            className="ring"
            style={{ ['--v' as any]: s.score, ['--c' as any]: scoreColor(s.score) }}
          >
            <b>{s.score}</b>
          </div>
          <div style={{ flex: 1 }}>
            <div className="row wrap">
              <span className="sym">
                {shortSym(s.sym)}
                <small className="dim">/USDT</small>
              </span>
              <span className={`b ${L ? 'b-long' : 'b-short'}`}>
                {isEarlyEntry ? `EARLY ${L ? 'LONG' : 'SHORT'}` : L ? 'LONG' : 'SHORT'}
              </span>
              <span
                className={`b b-${
                  s.tier === 'STRONG' ? 'strong' : s.tier === 'GOOD' ? 'good' : 'watch'
                }`}
              >
                {s.tier}
              </span>
              {ee && (
                <span
                  className={`b ${
                    ee.entryStatus === 'EARLY'
                      ? 'b-good'
                      : ee.entryStatus === 'WAIT_RETEST'
                        ? 'b-pend'
                        : ee.entryStatus === 'CANCELLED'
                          ? 'b-short'
                          : 'b-open'
                  }`}
                >
                  {eeStatusLabel}
                </span>
              )}
            </div>
            <div className="hint">
              {fmtAgo(s.t0)} · {sigTfs.trigger}/{sigTfs.setup}/{sigTfs.trend} · {s.aligned} aligned factors ·{' '}
              {REG_MAP[s.regime] || s.regime}
            </div>
          </div>
          <div style={{ textAlign: 'right' }}>
            <span className={`b ${open ? 'b-open' : 'b-pend'}`}>
              {open ? 'OPEN' : 'PENDING'}
            </span>
            {open && isN(ur) && (
              <>
                <div className={`num ${clsPnL(ur)}`} style={{ fontSize: 15, marginTop: 4 }}>
                  {ur! >= 0 ? '+' : ''}
                  {ur!.toFixed(2)}R
                </div>
                <div className="hint" style={{ fontSize: 10.5 }}>
                  Gross {ur! + s.feeR >= 0 ? '+' : ''}
                  {(ur! + s.feeR).toFixed(2)}R
                </div>
              </>
            )}
          </div>
        </div>

        <div className="ladder">
          {rows.map((x, idx) => {
            const rrTxt =
              x.k === 'now'
                ? (open || s.status === 'PENDING') && s.risk > 0
                  ? `${((s.dir * (x.p - s.entry)) / s.risk).toFixed(2)}R`
                  : ''
                : x.k === 'entry'
                  ? ''
                  : x.r
                    ? `${x.r.toFixed(2)}R · ${x.pct}%`
                    : x.k === 'sl'
                      ? '-1R'
                      : '';
            return (
              <div key={idx} className={`lv ${x.k} ${x.hit ? 'hit' : ''}`}>
                <span className="n">{x.n}</span>
                <span className="p num">
                  {P(x.p)} {x.extra || ''}
                </span>
                {x.k === 'entry' && (
                  <span className={`b ${s.type === 'MARKET' ? 'b-open' : 'b-pend'}`}>
                    {s.type === 'MARKET' ? 'Market Now' : 'Limit'}
                  </span>
                )}
                <span className="r">{rrTxt}</span>
              </div>
            );
          })}
        </div>

        {s.status === 'PENDING' && isN(price) && s.entry > 0 && (
          <div className="hint">
            Current price {P(price)} · {((100 * Math.abs(price - s.entry)) / s.entry).toFixed(2)}% from
            entry · expires in {nowMs > 0 ? fmtCountdown(s.expireAt - nowMs) : '—'}
          </div>
        )}

        <div className="hint">
          Stop behind <b>{s.stopRef || 'Swing'}</b> · {Number(s.riskATR ?? 0).toFixed(2)}×ATR
          {s.zone && isN(s.zone.lo) && isN(s.zone.hi) && (
            <>
              {' '}
              · Value zone {P(s.zone.lo)} – {P(s.zone.hi)}
              {Array.isArray(s.zone.labels) && s.zone.labels.length > 0
                ? ` (${s.zone.labels.slice(0, 3).join(' + ')})`
                : ''}
            </>
          )}
          {liveFlow && (
            <>
              {' '}
              · Liquidity Flow:{' '}
              <span
                className={
                  liveFlow.verdict === 'CONFIRMED' || liveFlow.verdict === 'ABSORPTION'
                    ? 'pos'
                    : liveFlow.verdict === 'COUNTER_FLOW' || liveFlow.verdict === 'ILLIQUID'
                      ? 'neg'
                      : ''
                }
              >
                {liveFlow.verdict === 'CONFIRMED'
                  ? 'Confirmed'
                  : liveFlow.verdict === 'ABSORPTION'
                    ? 'Absorption'
                    : liveFlow.verdict === 'COUNTER_FLOW'
                      ? 'Counter-Flow'
                      : liveFlow.verdict === 'ILLIQUID'
                        ? 'Thin Liquidity'
                        : 'Balanced'}
              </span>
            </>
          )}
          {s.meta?.smartTpPartialDone && (
            <span className="pos"> · Smart Partial TP (+{Number(s.meta.smartTpPartialR || 0).toFixed(2)}R)</span>
          )}
        </div>

        {ee && (
          <div className="tile" style={{ marginTop: 8, padding: '8px 10px' }}>
            <div className="row sb wrap" style={{ gap: 6 }}>
              <span className="hint" style={{ color: 'var(--cyan)', fontWeight: 700 }}>
                {isEarlyEntry ? 'Early Capture Trigger:' : 'Entry Timing Quality:'} {ee.earlyReason || ''}
              </span>
              <span className="num hint">
                Moved {Number(ee.distanceMovedPct ?? 0).toFixed(2)}% · Remaining {Number(ee.remainingRR1 ?? 0).toFixed(2)}R
              </span>
            </div>
            {((Array.isArray(ee.confirmFactors) && ee.confirmFactors.length > 0) ||
              (Array.isArray(ee.missingConfirmations) && ee.missingConfirmations.length > 0)) && (
              <div className="row wrap" style={{ gap: 4, marginTop: 6 }}>
                {(Array.isArray(ee.confirmFactors) ? ee.confirmFactors : []).slice(0, 4).map((f, idx) => (
                  <span key={`cf-${idx}`} className="b b-open" style={{ fontSize: 10 }}>
                    ✔ {f}
                  </span>
                ))}
                {(Array.isArray(ee.missingConfirmations) ? ee.missingConfirmations : []).slice(0, 3).map((m, idx) => (
                  <span key={`mc-${idx}`} className="b b-watch" style={{ fontSize: 10 }}>
                    {m}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        <details>
          <summary>
            {s.type === 'MARKET'
              ? 'Why is the current price the entry price?'
              : 'Why wait for this limit entry instead of market?'}
          </summary>
          <div>
            {sigChecks.map((c, idx) => (
              <div key={idx} className="chk">
                <i className={c.ok === true ? 'ok' : c.ok === false ? 'no' : 'nt'}>
                  {c.ok === true ? '✔' : c.ok === false ? '✘' : '•'}
                </i>
                <div>
                  <span className="t">{c.label}</span>
                  <span className="d">{c.detail}</span>
                </div>
              </div>
            ))}
          </div>
        </details>

        <details>
          <summary>Signal Reasons ({sigReasons.length})</summary>
          <div>
            {sigReasons.map((x: any, idx) => {
              const isStr = typeof x === 'string';
              const rLabel = isStr ? 'Signal Factor' : String(x?.label || 'Signal Factor');
              const rDetail = isStr ? x : String(x?.detail || '');
              const rRaw = isStr ? 1 : Number(x?.raw ?? 0);
              const safeRaw = Number.isFinite(rRaw) ? rRaw : 0;
              return (
                <div key={idx} className="part">
                  <div className="ph">
                    <b>{rLabel}</b>
                    <span className={`num ${safeRaw > 0 ? 'pos' : 'neg'}`}>
                      {safeRaw >= 0 ? '+' : ''}
                      {safeRaw.toFixed(2)}
                    </span>
                  </div>
                  <div className="pd">{rDetail}</div>
                </div>
              );
            })}
            {sigAgainst.map((x: any, idx) => {
              const isStr = typeof x === 'string';
              const aLabel = isStr ? 'Opposing Factor' : String(x?.label || 'Opposing Factor');
              const aDetail = isStr ? x : String(x?.detail || '');
              return (
                <div key={`ag-${idx}`} className="part">
                  <div className="ph">
                    <b className="neg">Opposing Factor: {aLabel}</b>
                  </div>
                  <div className="pd">{aDetail}</div>
                </div>
              );
            })}
            {sigGates.map((g, idx) => (
              <div key={`gt-${idx}`} className="warn">
                {g}
              </div>
            ))}
            {sigWarnings.map((w, idx) => (
              <div key={`wn-${idx}`} className="warn">
                ⚠ {w}
              </div>
            ))}
          </div>
        </details>

        <details>
          <summary>
            Position Sizing & Leverage (Equity ${Number(effEquity ?? 0).toFixed(0)} · Risk {cfg.riskPct}%)
          </summary>
          {sz.ok ? (
            <div>
              <div className="grid g2" style={{ gap: 6, marginTop: 6 }}>
                <div className="tile">
                  <div className="l">Quantity</div>
                  <div className="v">{sz.qty}</div>
                </div>
                <div className="tile">
                  <div className="l">Suggested Leverage</div>
                  <div className="v">{sz.lev}x</div>
                </div>
                <div className="tile">
                  <div className="l">Notional Value</div>
                  <div className="v">${Number(sz.notional ?? 0).toFixed(1)}</div>
                </div>
                <div className="tile">
                  <div className="l">Margin Required</div>
                  <div className="v">${Number(sz.margin ?? 0).toFixed(1)}</div>
                </div>
                <div className="tile">
                  <div className="l">Effective Risk</div>
                  <div className="v neg">
                    ${Number(sz.effRiskUsd ?? 0).toFixed(2)} ({Number(sz.effRiskPct ?? 0).toFixed(2)}%)
                  </div>
                </div>
                <div className="tile">
                  <div className="l">Liquidation Price ({Number(sz.safetyBufferPct ?? 0).toFixed(0)}% buffer)</div>
                  <div className="v">{P(sz.liq)}</div>
                </div>
              </div>
              <div className="hint" style={{ marginTop: 6 }}>
                Max safe leverage for this stop: {sz.safeMax}x (Stop always triggers safely ahead of liquidation).{' '}
                {sz.note}
              </div>
            </div>
          ) : (
            <div className="warn">{sz.note || 'Unable to compute sizing'}</div>
          )}
        </details>

        <div className="row wrap" style={{ marginTop: 12 }}>
          {tradingMode === 'LIVE' ? (
            activeLive ? (
              <button type="button" className="btn sm pri" onClick={() => onOpenWallet?.()}>
                <Wallet size={13} />
                <span>LIVE Position Open ({activeLive.leverage}x)</span>
              </button>
            ) : activeMarketType === 'spot' && !L ? (
              <span className="b b-short" title="Spot markets support LONG positions only">
                Spot 1x Long-Only
              </span>
            ) : onExecuteLive ? (
              <button
                type="button"
                className="btn sm red"
                disabled={executingId === s.id}
                onClick={() => setConfirmLiveSigId(s.id)}
              >
                <PlayCircle size={13} />
                <span>Execute LIVE</span>
              </button>
            ) : null
          ) : activePaper ? (
            <button type="button" className="btn sm pri" onClick={() => onOpenWallet?.()}>
              <Wallet size={13} />
              <span>
                {activePaper.status === 'OPEN' ? 'Open in Wallet' : 'Pending in Wallet'}
              </span>
            </button>
          ) : (
            <button
              type="button"
              className="btn sm green"
              disabled={executingId === s.id}
              onClick={async () => {
                setExecutingId(s.id);
                try {
                  await onExecutePaper(s.sym, s.evalSnapshot);
                } finally {
                  setExecutingId(null);
                }
              }}
            >
              <PlayCircle size={13} />
              <span>{executingId === s.id ? 'Executing…' : 'Paper Execute'}</span>
            </button>
          )}
          <button type="button" className="btn sm" onClick={() => onOpenChart(s.sym)}>
            Open Chart
          </button>
          <button type="button" className="btn sm" onClick={() => copyText(engine.signalText(s))}>
            Copy Plan
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() =>
              engine
                .telegram(engine.signalText(s))
                .then((res) =>
                  onToast(
                    res.ok ? 'Sent to Telegram ✔' : `Telegram failed: ${res.err || ''}`,
                    res.ok ? 'info' : 'bad'
                  )
                )
            }
          >
            Send Telegram
          </button>
          {confirmCloseId === s.id ? (
            <div className="row" style={{ gap: 4 }}>
              <button
                type="button"
                className="btn sm red"
                onClick={() => {
                  engine.manualCloseSignal(s);
                  setConfirmCloseId(null);
                }}
              >
                Confirm Close
              </button>
              <button type="button" className="btn sm" onClick={() => setConfirmCloseId(null)}>
                Cancel
              </button>
            </div>
          ) : (
            <button type="button" className="btn sm red" onClick={() => setConfirmCloseId(s.id)}>
              {open ? 'Manual Close' : 'Cancel'}
            </button>
          )}
        </div>
      </div>
    );
  };

  const engineRunning =
    scan.phase === 'ready' || scan.busy || workerState?.workerStatus === 'RUNNING';
  const openLivePositionsCount = livePositions.filter((p) => isLivePositionActive(p.status)).length;

  return (
    <div>
      {tradingMode === 'LIVE' && (
        <div className="card cx-card-red" style={{ padding: '10px 14px', marginBottom: 10 }}>
          <div className="row sb wrap" style={{ gap: 8 }}>
            <div className="row wrap" style={{ gap: 8 }}>
              <span className="b b-short">LIVE FOCUS</span>
              <b className="num" style={{ color: '#fff' }}>
                Avail ${Number(liveSnapshot?.availableBalanceUsdt ?? 0).toFixed(2)}
              </b>
              <span className="num hint" style={{ fontSize: 11.5 }}>
                Equity ${Number(liveSnapshot?.totalBalanceUsdt ?? 0).toFixed(2)}
              </span>
              <span className="num hint" style={{ fontSize: 11.5 }}>
                Margin ${Number(liveSnapshot?.marginUsedUsdt ?? 0).toFixed(2)}
              </span>
              <span
                className={`num ${clsPnL(liveSnapshot?.unrealizedPnlUsdt ?? 0)}`}
                style={{ fontSize: 11.5, fontWeight: 700 }}
              >
                {(liveSnapshot?.unrealizedPnlUsdt ?? 0) >= 0 ? '+' : ''}
                ${Number(liveSnapshot?.unrealizedPnlUsdt ?? 0).toFixed(2)} uPnL
              </span>
              {activeConnection && (
                <span className="b b-open">
                  {activeConnection.exchange.toUpperCase()} · {activeConnection.marketType.toUpperCase()}
                  {activeConnection.isTestnet ? ' TESTNET' : ''}
                </span>
              )}
            </div>
            <div className="row wrap hint num" style={{ gap: 10, fontSize: 11.5 }}>
              <span>Open Live: {openLivePositionsCount}</span>
              <span>Risk: {liveSettings?.riskPct ?? cfg.riskPct}%</span>
              <span>Max Lev: {activeConnection?.marketType === 'spot' ? '1x (Spot)' : `${liveSettings?.maxLeverage ?? cfg.maxLev}x`}</span>
            </div>
          </div>
        </div>
      )}

      {/* 1. 4 Neon Mini-Cards Strip */}
      <div className="cx-mini-strip">
        <button
          type="button"
          className="cx-mini-card"
          onClick={() => onOpenSettings?.()}
          title="Settings & Timeframes"
        >
          <span className="cx-mini-icon">
            <Zap size={18} color="#ffb300" />
          </span>
          <span className="cx-mini-body">
            <div className="cx-mini-top">
              {cfg.mode === 'early' ? 'Early' : MODES[cfg.mode]?.label || cfg.mode}
            </div>
            <div className="cx-mini-sub num">{tfs.trigger}</div>
          </span>
        </button>

        <button
          type="button"
          className="cx-mini-card"
          onClick={() => onToggleAutoMode?.()}
          title="Toggle Auto / Manual Execution"
        >
          <span className="cx-mini-icon">
            <Bot size={18} color="#00e5ff" />
          </span>
          <span className="cx-mini-body">
            <div className="cx-mini-top">{isAuto ? 'Auto' : 'Manual'}</div>
            <div
              className="cx-mini-sub num"
              style={{ color: tradingMode === 'LIVE' ? '#ff5e7a' : '#00ff88' }}
            >
              {tradingMode}
            </div>
          </span>
        </button>

        <button
          type="button"
          className="cx-mini-card"
          onClick={() => onOpenMarket?.()}
          title="View all scanned market pairs"
        >
          <span className="cx-mini-icon">
            <Coins size={18} color="#ffd700" />
          </span>
          <span className="cx-mini-body">
            <div className="cx-mini-top num">{S.universe.length}</div>
            <div className="cx-mini-sub" style={{ color: '#e2efff' }}>
              Pairs
            </div>
          </span>
        </button>

        <div className="cx-mini-card">
          <span className="cx-mini-icon">
            <Server size={18} color="#00e5ff" />
          </span>
          <span className="cx-mini-body">
            <div className="cx-mini-top num" style={{ fontSize: 11 }}>
              REST
            </div>
            <div className="cx-mini-sub num" style={{ fontSize: 11, color: '#e2efff' }}>
              WS
            </div>
          </span>
          <span className={`dot ${wsCls || restCls || 'warn'}`} />
        </div>
      </div>

      {/* 2. Hero Bento: 2x2 KPI Grid + Live Neon Green Radar */}
      <div className="cx-hero-bento">
        <div className="cx-kpi-bento">
          <div className="cx-kpi-box cx-card-cyan">
            <div className="cx-kpi-head">
              <Target size={16} color="#00e5ff" />
              <span>Scanned Pairs</span>
            </div>
            <div className="cx-kpi-val" style={{ color: '#ffffff' }}>
              {S.universe.length}
            </div>
          </div>

          <div className="cx-kpi-box cx-card-cyan">
            <div className="cx-kpi-head">
              <Activity size={16} color="#00ff88" />
              <span>Active Signals</span>
            </div>
            <div className="cx-kpi-val" style={{ color: '#00ff88' }}>
              {nLive}
            </div>
          </div>

          <div
            className="cx-kpi-box cx-card-gold"
            onClick={() => best && onOpenChart(best.sym)}
            style={{ cursor: best ? 'pointer' : 'default' }}
          >
            <div className="cx-kpi-head">
              <Trophy size={16} color="#ffd700" />
              <span style={{ color: '#ffd700' }}>Top Candidate</span>
            </div>
            <div className="cx-kpi-val" style={{ fontSize: 'clamp(18px, 4vw, 24px)' }}>
              {best ? (
                <>
                  <span style={{ color: '#ffffff' }}>{shortSym(best.sym)}</span>{' '}
                  <span style={{ color: '#00ff88' }}>{best.report!.score}</span>
                </>
              ) : (
                <span className="dim">—</span>
              )}
            </div>
          </div>

          <div className="cx-kpi-box cx-card-cyan">
            <div className="cx-kpi-head">
              <Timer size={16} color="#00e5ff" />
              <span>Next Scan In</span>
            </div>
            <div
              className="cx-kpi-val"
              style={{ color: '#00e5ff', fontSize: 'clamp(17px, 4vw, 24px)' }}
            >
              {countdownTxt}
            </div>
          </div>
        </div>

        <div className="cx-radar-panel">
          <div className="cx-radar" aria-label="Live Scan Radar">
            <div className="cx-radar-ring" style={{ inset: '14%' }} />
            <div className="cx-radar-ring" style={{ inset: '30%' }} />
            <div className="cx-radar-ring" style={{ inset: '46%' }} />
            <div className="cx-radar-sweep" />
            <div className="cx-radar-core" />
          </div>
          <div className="cx-radar-status">
            <span className={`dot ${engineRunning ? 'ok' : 'warn'}`} />
            <span>
              {scan.busy ? 'Scanning…' : engineRunning ? 'Engine Online' : 'Standby'}
            </span>
          </div>
        </div>
      </div>

      {/* 3. BTC Trend Sparkline Card */}
      <div
        className="cx-btc-card cx-card-cyan"
        onClick={() => onOpenChart('BTCUSDT')}
        style={{ cursor: 'pointer' }}
        title="Click to open BTCUSDT analysis"
      >
        <div className="cx-btc-badge">₿</div>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14, color: '#f3f8ff', whiteSpace: 'nowrap' }}>
            BTC {btcUp ? 'Bullish' : 'Bearish'}{' '}
            <span className="num">({btcScorePct}%)</span>
          </div>
          <div className="row" style={{ gap: 8, marginTop: 2 }}>
            <span className="hint num">4h</span>
            <span className={`num ${btc4hPct >= 0 ? 'pos' : 'neg'}`} style={{ fontWeight: 700 }}>
              {btc4hPct >= 0 ? '+' : ''}
              {btc4hPct.toFixed(2)}%
            </span>
          </div>
        </div>
        <div style={{ width: '100%', height: 44, overflow: 'hidden' }}>
          {btcSpark ? (
            <svg viewBox="0 0 220 44" preserveAspectRatio="none" style={{ width: '100%', height: '100%' }}>
              <defs>
                <linearGradient id="cx-btc-grad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={btc4hPct >= 0 ? '#00ff88' : '#ff2d55'} stopOpacity="0.45" />
                  <stop offset="100%" stopColor={btc4hPct >= 0 ? '#00ff88' : '#ff2d55'} stopOpacity="0" />
                </linearGradient>
              </defs>
              <polygon points={btcSpark.area} fill="url(#cx-btc-grad)" />
              <polyline
                points={btcSpark.line}
                fill="none"
                stroke={btc4hPct >= 0 ? '#00ff88' : '#ff2d55'}
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          ) : (
            <div className="hint" style={{ textAlign: 'left', paddingTop: 12 }}>
              Loading BTC data…
            </div>
          )}
        </div>
      </div>

      {/* 4. 3 Status Gate Tiles */}
      <div className="cx-gates-row">
        <button
          type="button"
          className="cx-gate-tile"
          onClick={toggleLiquidityGate}
          title="Toggle Liquidity Precision Gate"
        >
          <ShieldCheck size={18} color={cfg.liquidityRadarGate ? '#00ff88' : '#8aa8cc'} />
          <span style={{ flex: 1 }}>
            <div style={{ fontSize: 11, color: '#dce9fa' }}>Precision Gate</div>
            <div
              style={{
                fontSize: 12.5,
                fontWeight: 700,
                color: cfg.liquidityRadarGate ? '#00ff88' : '#ff8c00',
              }}
            >
              {cfg.liquidityRadarGate ? 'Enforced' : 'Advisory'}
            </div>
          </span>
        </button>

        <button
          type="button"
          className="cx-gate-tile"
          onClick={toggleMinTier}
          title="Toggle Minimum Tier"
        >
          <Star size={18} color="#ffd700" />
          <span style={{ flex: 1 }}>
            <div style={{ fontSize: 11, color: '#dce9fa' }}>Min Tier</div>
            <div className="num" style={{ fontSize: 12.5, fontWeight: 700, color: '#ffd700' }}>
              {cfg.minTier === 'STRONG' ? 'STRONG' : 'GOOD+'}
            </div>
          </span>
        </button>

        <button
          type="button"
          className="cx-gate-tile"
          onClick={() => onOpenSettings?.()}
          title="Trigger Timeframe"
        >
          <Clock size={18} color="#00e5ff" />
          <span style={{ flex: 1 }}>
            <div style={{ fontSize: 11, color: '#dce9fa' }}>Timeframe</div>
            <div className="num" style={{ fontSize: 12.5, fontWeight: 700, color: '#f4f9ff' }}>
              {tfs.trigger}
            </div>
          </span>
        </button>
      </div>

      {/* 5. Dual Neon CTA Action Row */}
      <div className="cx-cta-row">
        <div className="cx-btn-green">
          <button
            type="button"
            disabled={scan.busy || scan.phase !== 'ready'}
            onClick={() => engine.cycle()}
            style={{ flex: 1, textAlign: 'left', display: 'flex', alignItems: 'center', gap: 8 }}
          >
            <RefreshCw size={16} />
            <span>
              <div style={{ fontSize: 13.5, fontWeight: 700 }}>
                {scan.busy ? 'Scanning…' : 'Scan Now'}
              </div>
              <div className="num" style={{ fontSize: 10.5, opacity: 0.9 }}>
                {allSignals.length} logged signals
              </div>
            </span>
          </button>
          <div className="row" style={{ gap: 4 }}>
            <button
              type="button"
              onClick={exportSignalsCsv}
              className="btn sm"
              style={{
                padding: '4px 7px',
                fontSize: 10.5,
                background: 'rgba(2, 18, 12, 0.55)',
                borderColor: 'rgba(255,255,255,0.28)',
                color: '#fff',
              }}
              title="Export CSV"
            >
              <FileSpreadsheet size={12} />
              <span>CSV</span>
            </button>
            <button
              type="button"
              onClick={exportSignalsJson}
              className="btn sm"
              style={{
                padding: '4px 7px',
                fontSize: 10.5,
                background: 'rgba(2, 18, 12, 0.55)',
                borderColor: 'rgba(255,255,255,0.28)',
                color: '#fff',
              }}
              title="Export JSON"
            >
              <Download size={12} />
              <span>JSON</span>
            </button>
          </div>
        </div>

        <button
          type="button"
          className="cx-btn-blue"
          disabled={autoToggleBusy}
          onClick={() => onToggleAutoMode?.()}
        >
          <span style={{ textAlign: 'left' }}>
            <div style={{ fontSize: 12, opacity: 0.92 }}>Execution</div>
            <div style={{ fontSize: 13.5, fontWeight: 800 }}>
              {isAuto ? 'AUTO Bot' : 'MANUAL'}
            </div>
          </span>
          <Play size={18} fill={isAuto ? '#00ff88' : '#ffd700'} color={isAuto ? '#00ff88' : '#ffd700'} />
        </button>
      </div>

      {/* Filter Bar (shown cleanly when active signals exist or filter applied) */}
      {(nLive > 0 || filter !== 'all' || tierFilter !== 'all') && (
        <div className="row sb wrap" style={{ marginBottom: 10 }}>
          <div className="chips">
            {(
              [
                ['all', 'All'],
                ['long', 'LONG'],
                ['short', 'SHORT'],
                ['early', 'EARLY'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`chip ${filter === k ? 'on' : ''}`}
                onClick={() => setFilter(k)}
              >
                {lbl}
              </button>
            ))}
            {(['STRONG', 'GOOD'] as const).map((t) => (
              <button
                key={t}
                type="button"
                className={`chip ${tierFilter === t ? 'on' : ''}`}
                onClick={() => setTierFilter((prev) => (prev === t ? 'all' : t))}
              >
                {t}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 6. Active Signals OR Purple-Violet Empty State Card */}
      {live.length ? (
        <div className="cards">{live.map(renderSignalCard)}</div>
      ) : nLive > 0 ? (
        <div className="cx-empty-purple">
          <Crosshair size={46} color="#00e5ff" style={{ margin: '0 auto' }} />
          <div style={{ textAlign: 'center' }}>
            <b style={{ fontSize: 15, color: '#ffffff' }}>
              No signals match the current filter ({nLive} active signal{nLive === 1 ? '' : 's'} hidden)
            </b>
            <div style={{ marginTop: 10 }}>
              <button
                type="button"
                className="btn sm pri"
                onClick={() => {
                  setFilter('all');
                  setTierFilter('all');
                  setOnlyLiquidityConfirmed(false);
                }}
              >
                Show All Signals
              </button>
            </div>
          </div>
          <div />
        </div>
      ) : (
        <div className="cx-empty-purple">
          <div
            style={{
              width: 62,
              height: 62,
              borderRadius: '50%',
              border: '1.5px solid rgba(0, 229, 255, 0.45)',
              background: 'radial-gradient(circle, rgba(0,229,255,0.22), transparent 70%)',
              display: 'grid',
              placeItems: 'center',
              margin: '0 auto',
            }}
          >
            <Crosshair size={34} color="#00e5ff" />
          </div>

          <div style={{ textAlign: 'center' }}>
            <div style={{ fontSize: 17, fontWeight: 800, color: '#ffffff', marginBottom: 4 }}>
              No Active Signals Right Now
            </div>
            <div className="hint" style={{ color: '#c6d6f0' }}>
              The engine scans {S.universe.length} perpetual contracts on every {tfs.trigger} candle close and emits setups only when Score ≥ {cfg.minScore} with 4+ aligned factors.
            </div>
          </div>

          <svg
            width="76"
            height="48"
            viewBox="0 0 76 48"
            fill="none"
            aria-hidden="true"
            style={{ margin: '0 auto' }}
          >
            <rect x="8" y="30" width="8" height="14" rx="2" fill="#4f46e5" opacity="0.65" />
            <rect x="22" y="24" width="8" height="20" rx="2" fill="#7c3aed" opacity="0.75" />
            <rect x="36" y="18" width="8" height="26" rx="2" fill="#9333ea" opacity="0.85" />
            <rect x="50" y="12" width="8" height="32" rx="2" fill="#bf3bff" opacity="0.95" />
            <path
              d="M6 34L26 22L44 25L68 6M68 6H58M68 6V16"
              stroke="#c084fc"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      )}

      {/* 7. Order Flow Liquidity Radar */}
      <LiquidityRadar
        engine={engine}
        variant="scanner"
        onOpenChart={onOpenChart}
        filterOnlyConfirmed={onlyLiquidityConfirmed}
        onToggleFilterConfirmed={setOnlyLiquidityConfirmed}
        onToast={onToast}
        tickVersion={tickVersion}
      />

      {/* 8. Bottom 2-Column Grid: Closed Signals + Engine Notes */}
      <div className="cx-bottom-split">
        <div className="card cx-card-cyan" style={{ marginBottom: 0 }}>
          <h3>
            <History size={16} color="#00e5ff" />
            <span>Recent Closed Signals</span>
          </h3>
          {done.length > 0 ? (
            <div className="tblw">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Symbol</th>
                    <th>Entry</th>
                    <th>Exit</th>
                    <th>Result</th>
                    <th>Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {done.map((s) => (
                    <tr key={s.id} className="click" onClick={() => onOpenChart(s.sym)}>
                      <td>
                        <span className="sym">{shortSym(s.sym)}</span>
                      </td>
                      <td className="num">{fmtP(s.entry, s.tick)}</td>
                      <td className="num">
                        {isN(s.exitPrice) ? fmtP(s.exitPrice, s.tick) : '—'}
                      </td>
                      <td className={`num ${clsPnL(s.R)}`}>
                        {isN(s.R) ? `${s.R! >= 0 ? '+' : ''}${s.R!.toFixed(2)}R` : '—'}
                      </td>
                      <td className="out">{OUT_MAP[s.outcome || ''] || s.outcome || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty" style={{ padding: 18 }}>
              No closed signals recorded yet.
            </div>
          )}
        </div>

        <div className="card cx-card-purple" style={{ marginBottom: 0 }}>
          <h3>
            <Lightbulb size={16} color="#ffd700" />
            <span>Engine Rules</span>
          </h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12.5 }}>
            <div className="row" style={{ gap: 8 }}>
              <CheckCircle2 size={15} color="#00ff88" style={{ flexShrink: 0 }} />
              <span style={{ color: nLive === 0 ? '#00ff88' : '#eef6ff', fontWeight: 700 }}>
                {nLive === 0 ? 'No active signals right now' : `${nLive} active signal${nLive === 1 ? '' : 's'} tracked`}
              </span>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <CheckCircle2 size={15} color="#00ff88" style={{ flexShrink: 0 }} />
              <span>
                Scanning {S.universe.length} contracts on each {tfs.trigger} candle close
              </span>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <CheckCircle2 size={15} color="#00ff88" style={{ flexShrink: 0 }} />
              <span>Required quality score ≥ {cfg.minScore}</span>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <CheckCircle2 size={15} color="#00ff88" style={{ flexShrink: 0 }} />
              <span>Minimum 4 aligned confluence factors</span>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <CheckCircle2 size={15} color="#00ff88" style={{ flexShrink: 0 }} />
              <span>Justified entry zone + R/R ≥ 1.0</span>
            </div>
          </div>
        </div>
      </div>

      {/* Watchlist Candidates */}
      <div className="card cx-card-cyan">
        <h3>
          <Target size={16} color="#00e5ff" />
          <span>Watchlist Candidates</span>
          <span className="sub">Score ≥ {cfg.watchScore} · Forming setups</span>
        </h3>
        {cands.length ? (
          <div className="candl">
            {cands.map((r) => {
              const R = r.report!;
              const P = R.plan;
              const why =
                P && P.ok
                  ? `${P.zone && isN(P.zone.lo) && isN(P.zone.hi) ? `Zone ${fmtP(P.zone.lo, r.meta.tick)}–${fmtP(P.zone.hi, r.meta.tick)} · ` : ''}${
                      P.type === 'LIMIT'
                        ? `Limit @ ${fmtP(P.entry, r.meta.tick)}`
                        : 'Market Entry'
                    }${R.tier === 'WATCH' ? ' · Below signal threshold' : ''}`
                  : P
                    ? P.why || 'No plan'
                    : 'No plan';
              return (
                <div key={r.sym} className="cand" onClick={() => onOpenChart(r.sym)}>
                  <div className="row">
                    <span className="sym">{shortSym(r.sym)}</span>
                    <span className={`b ${R.dir > 0 ? 'b-long' : 'b-short'}`}>
                      {R.dir > 0 ? 'LONG' : 'SHORT'}
                    </span>
                    <span
                      className={`b b-${
                        R.tier === 'STRONG' ? 'strong' : R.tier === 'GOOD' ? 'good' : 'watch'
                      }`}
                    >
                      {R.tier}
                    </span>
                    {R.orderFlow && R.orderFlow.verdict !== 'NEUTRAL' && (
                      <span
                        className={`b ${
                          R.orderFlow.verdict === 'CONFIRMED' || R.orderFlow.verdict === 'ABSORPTION'
                            ? 'b-open'
                            : R.orderFlow.verdict === 'COUNTER_FLOW'
                              ? 'b-short'
                              : 'b-pend'
                        }`}
                      >
                        {R.orderFlow.verdict === 'CONFIRMED'
                          ? 'Flow Confirmed'
                          : R.orderFlow.verdict === 'ABSORPTION'
                            ? 'Absorption'
                            : R.orderFlow.verdict === 'COUNTER_FLOW'
                              ? 'Counter-Flow'
                              : 'Thin Liquidity'}
                      </span>
                    )}
                    <span
                      className="num"
                      style={{
                        marginInlineStart: 'auto',
                        fontSize: 15,
                        color: scoreColor(R.score),
                      }}
                    >
                      {R.score}
                    </span>
                  </div>
                  <div className="hint cwhy">{why}</div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="empty" style={{ padding: 12 }}>
            No candidates right now — market lacks sufficient confluence.
          </div>
        )}
      </div>

      <div className="hint" style={{ textAlign: 'center', margin: '8px 0' }}>
        Analytical signals and isolated PAPER sandbox without real funds — in LIVE mode orders execute directly on your connected exchange; review the Performance tab before trading live.
      </div>

      {/* LIVE Signal Execution Confirmation Modal */}
      {(() => {
        const targetSig = confirmLiveSigId ? live.find((x) => x.id === confirmLiveSigId) || null : null;
        return (
          <NeonModal
            open={Boolean(targetSig)}
            onClose={() => setConfirmLiveSigId(null)}
            title="Confirm LIVE Exchange Order"
            subtitle={targetSig ? `${shortSym(targetSig.sym)} · ${targetSig.dir > 0 ? 'LONG' : 'SHORT'}` : ''}
            icon={<ShieldAlert size={19} />}
            tone="red"
            maxWidth={440}
            footer={
              targetSig && (
                <>
                  <button type="button" className="btn" onClick={() => setConfirmLiveSigId(null)}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn red"
                    disabled={executingId === targetSig.id}
                    onClick={async () => {
                      setExecutingId(targetSig.id);
                      try {
                        await onExecuteLive?.(targetSig.sym, targetSig.evalSnapshot);
                        setConfirmLiveSigId(null);
                      } finally {
                        setExecutingId(null);
                      }
                    }}
                  >
                    <PlayCircle size={15} />
                    <span>{executingId === targetSig.id ? 'Submitting to Exchange…' : 'Confirm LIVE Execution'}</span>
                  </button>
                </>
              )
            }
          >
            {targetSig && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div className="card cx-card-red" style={{ marginBottom: 0, padding: 12 }}>
                  <div className="hint" style={{ color: '#ffd5de' }}>
                    A real order will be submitted to your connected exchange account with a protected stop loss at{' '}
                    <strong className="num">{fmtP(targetSig.stopCur || targetSig.stop, targetSig.tick)}</strong>.
                  </div>
                </div>
                <div className="grid g2" style={{ gap: 8 }}>
                  <div className="tile">
                    <div className="l">Entry</div>
                    <div className="v num">{fmtP(targetSig.entry, targetSig.tick)}</div>
                  </div>
                  <div className="tile">
                    <div className="l">Score</div>
                    <div className="v num">{targetSig.score} ({targetSig.tier})</div>
                  </div>
                </div>
              </div>
            )}
          </NeonModal>
        );
      })()}
    </div>
  );
}
