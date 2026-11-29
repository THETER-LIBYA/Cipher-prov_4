'use client';

import React, { useState } from 'react';
import {
  Activity,
  ArrowDownUp,
  CheckCircle2,
  Droplets,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
} from 'lucide-react';
import { computeOrderFlowSnapshot } from '@/shared/cx-engine/orderflow';
import type { MicroBarFlow, OrderFlowSnapshot } from '@/shared/cx-engine/types';
import { clsPnL, fmtAgo, fmtClock, fmtUsd, scoreColor, shortSym } from '@/frontend/client/formatters';
import type { CipherClientEngine } from '@/frontend/client/market-engine';

interface LiquidityRadarProps {
  engine: CipherClientEngine;
  variant: 'detail' | 'scanner';
  sym?: string;
  onOpenChart?: (sym: string) => void;
  filterOnlyConfirmed?: boolean;
  onToggleFilterConfirmed?: (next: boolean) => void;
  onToast?: (msg: string, kind?: 'long' | 'short' | 'bad' | 'info') => void;
  tickVersion?: number;
}

const VERDICT_META: Record<
  OrderFlowSnapshot['verdict'],
  { label: string; cls: string; pillCls: string; dotCls: string; short: string }
> = {
  CONFIRMED: {
    label: 'Confirmed by Liquidity & Flow',
    cls: 'b-open',
    pillCls: 'ok',
    dotCls: 'ok',
    short: 'Confirmed',
  },
  ABSORPTION: {
    label: 'Institutional Absorption',
    cls: 'b-strong',
    pillCls: 'gold',
    dotCls: 'ok',
    short: 'Absorption',
  },
  NEUTRAL: {
    label: 'Balanced Flow (Monitoring)',
    cls: 'b-watch',
    pillCls: 'ok',
    dotCls: 'ok',
    short: 'Balanced',
  },
  COUNTER_FLOW: {
    label: 'Counter Micro-Timeframe Flow',
    cls: 'b-short',
    pillCls: 'bad',
    dotCls: 'bad',
    short: 'Counter-Flow',
  },
  ILLIQUID: {
    label: 'Failed Liquidity Filter',
    cls: 'b-pend',
    pillCls: 'warn',
    dotCls: 'warn',
    short: 'Thin Liq',
  },
};

export default function LiquidityRadar({
  engine,
  variant,
  sym,
  onOpenChart,
  filterOnlyConfirmed = false,
  onToggleFilterConfirmed,
  onToast,
}: LiquidityRadarProps) {
  const [selectedTf, setSelectedTf] = useState<'auto' | '1m' | '5m'>('auto');
  const [showFilterTuning, setShowFilterTuning] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [hoveredBar, setHoveredBar] = useState<MicroBarFlow | null>(null);

  const cfg = engine.getSettings();
  const S = engine.storeState;

  const updateLiquiditySettings = (patch: {
    minVolM?: number;
    maxSpreadBps?: number;
    liquidityRadarGate?: boolean;
  }) => {
    engine.setSettings(patch);
    const next = engine.getSettings();
    const serverPatch: Record<string, any> = {};
    if (patch.minVolM !== undefined) serverPatch.minVolumeUsdt = next.minVolM * 1_000_000;
    if (patch.maxSpreadBps !== undefined) serverPatch.maxSpreadBps = next.maxSpreadBps;
    if (patch.liquidityRadarGate !== undefined) {
      serverPatch.liquidityRadarGate = Boolean(next.liquidityRadarGate);
    }
    if (Object.keys(serverPatch).length > 0) {
      fetch('/api/auto-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'update_settings', settings: serverPatch }),
      }).catch(() => undefined);
    }
    if (sym) engine.analyze(sym, false);
  };

  if (variant === 'scanner') {
    const rows = S.universe
      .map((s) => {
        const rec = engine.rec(s);
        const rep = rec.report;
        const flow =
          rep?.orderFlow ||
          (rec.ready
            ? computeOrderFlowSnapshot({
                microCandles: rec.micro,
                triggerCandles: rec.candles[engine.tfs().trigger]?.slice(-30),
                triggerTf: engine.tfs().trigger,
                book: rec.book,
                vol24h: rec.vol,
                minVolumeUsdt: cfg.minVolM * 1_000_000,
                maxSpreadBps: cfg.maxSpreadBps,
                dirHint: rep?.dir || 0,
              })
            : null);
        return { rec, rep, flow };
      })
      .filter((x) => x.flow && x.rep)
      .sort((a, b) => {
        const scoreA =
          (a.rep?.score || 0) + Math.abs(a.flow?.netBias || 0) * 18 + (a.flow?.liquidity.liquidityPass ? 5 : -20);
        const scoreB =
          (b.rep?.score || 0) + Math.abs(b.flow?.netBias || 0) * 18 + (b.flow?.liquidity.liquidityPass ? 5 : -20);
        return scoreB - scoreA;
      })
      .slice(0, 7);

    const passedCount = rows.filter((x) => x.flow?.liquidity.liquidityPass && x.flow.verdict !== 'COUNTER_FLOW').length;

    return (
      <div className="card cx-card-cyan">
        <div className="row sb wrap" style={{ marginBottom: 10 }}>
          <div className="row" style={{ gap: 8 }}>
            <Activity size={17} color="#00e5ff" />
            <h3 style={{ margin: 0 }}>Micro-Timeframe Liquidity Radar (Order Flow)</h3>
          </div>
          <Droplets size={18} color="#00e5ff" />
        </div>

        {/* Filter Pills Strip */}
        <div className="row sb wrap" style={{ gap: 6, marginBottom: 10 }}>
          <div className="row wrap" style={{ gap: 6 }}>
            {onToggleFilterConfirmed && (
              <button
                type="button"
                className={`cx-verdict-pill ${filterOnlyConfirmed ? 'ok' : ''}`}
                style={
                  !filterOnlyConfirmed
                    ? {
                        background: 'rgba(0, 128, 70, 0.25)',
                        border: '1px solid rgba(0, 255, 136, 0.5)',
                        color: '#b9ffdb',
                      }
                    : undefined
                }
                onClick={() => onToggleFilterConfirmed(!filterOnlyConfirmed)}
              >
                <CheckCircle2 size={13} color="#00ff88" />
                <span>{filterOnlyConfirmed ? 'Liquidity Confirmed Only' : 'All Liquidity-Verified Signals'}</span>
              </button>
            )}
            <span className="chip num" style={{ fontSize: 11 }}>
              ≥${cfg.minVolM}M
            </span>
            <span className="chip num" style={{ fontSize: 11 }}>
              ≤{cfg.maxSpreadBps}bps
            </span>
            <span
              className="cx-verdict-pill ok num"
              style={{ padding: '4px 10px', fontSize: 11 }}
            >
              Passed {passedCount}/{rows.length}
            </span>
          </div>
        </div>

        {!rows.length ? (
          <div className="empty" style={{ padding: 14 }}>
            Collecting live order flow & liquidity snapshots from Binance…
          </div>
        ) : (
          <>
            <div className="cx-mobile-list md:hidden">
              {rows.map(({ rec, rep, flow }) => {
                const vm = VERDICT_META[flow!.verdict];
                const spread = flow!.liquidity.spreadBps;
                const fMicro = flow!.frames[flow!.primaryTf];
                return (
                  <div
                    key={rec.sym}
                    className="cx-mobile-row"
                    onClick={() => onOpenChart?.(rec.sym)}
                    style={{ cursor: 'pointer' }}
                  >
                    <div className="row sb" style={{ marginBottom: 5 }}>
                      <div className="row" style={{ gap: 6 }}>
                        <span className="sym" style={{ fontSize: 14.5 }}>
                          {shortSym(rec.sym)}
                        </span>
                        <span className="dim num" style={{ fontSize: 10.5 }}>
                          {flow!.primaryTf}
                        </span>
                        {rep!.dir ? (
                          <span
                            className={`b ${rep!.dir > 0 ? 'b-long' : 'b-short'}`}
                            style={{ fontSize: 10.5 }}
                          >
                            {rep!.dir > 0 ? 'L' : 'S'} · {rep!.score}
                          </span>
                        ) : (
                          <span className="num" style={{ color: scoreColor(rep!.score), fontWeight: 700, fontSize: 12 }}>
                            {rep!.score}
                          </span>
                        )}
                      </div>
                      <span className={`cx-verdict-pill ${vm.pillCls}`} style={{ fontSize: 10.5, padding: '3px 9px' }}>
                        <span>{vm.short}</span>
                        <span className={`dot ${vm.dotCls}`} />
                      </span>
                    </div>

                    <div className="row sb wrap hint num" style={{ fontSize: 11.5, gap: 6 }}>
                      <span>
                        Flow:{' '}
                        <b className={clsPnL(flow!.netBias)}>
                          {flow!.netBias >= 0 ? '+' : ''}
                          {(flow!.netBias * 100).toFixed(0)}%
                        </b>
                        {fMicro && (
                          <span className={clsPnL(fMicro.netDeltaUsd)} style={{ marginInlineStart: 4 }}>
                            ({fMicro.netDeltaUsd >= 0 ? '+' : '-'}
                            {fmtUsd(Math.abs(fMicro.netDeltaUsd))})
                          </span>
                        )}
                      </span>
                      <span>
                        {flow!.absorption === 'BULL' ? (
                          <b className="pos">Buy Absorption</b>
                        ) : flow!.absorption === 'BEAR' ? (
                          <b className="neg">Sell Absorption</b>
                        ) : (
                          <span className={flow!.liquidity.volPass ? '' : 'neg'}>
                            {fmtUsd(rec.vol)} · {spread != null ? `${spread.toFixed(1)}bp` : '—'}
                          </span>
                        )}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="tblw hidden md:block">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Pair</th>
                    <th>Bias / Score</th>
                    <th>Liquidity Flow</th>
                    <th>Absorption</th>
                    <th>24h Vol / Spread</th>
                    <th>Filter Status</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ rec, rep, flow }) => {
                    const vm = VERDICT_META[flow!.verdict];
                    const spread = flow!.liquidity.spreadBps;
                    const fMicro = flow!.frames[flow!.primaryTf];
                    return (
                      <tr
                        key={rec.sym}
                        className="click"
                        onClick={() => onOpenChart?.(rec.sym)}
                      >
                        <td>
                          <span className="sym">{shortSym(rec.sym)}</span>{' '}
                          <span className="dim" style={{ fontSize: 10.5 }}>
                            ({flow!.primaryTf})
                          </span>
                        </td>
                        <td>
                          {rep!.dir ? (
                            <span
                              className="num"
                              style={{
                                fontWeight: 800,
                                color: rep!.dir > 0 ? '#00ff88' : '#ff4d6d',
                              }}
                            >
                              {rep!.dir > 0 ? 'L' : 'S'} · {rep!.score}
                            </span>
                          ) : (
                            <span className="num" style={{ color: scoreColor(rep!.score) }}>
                              {rep!.score}
                            </span>
                          )}
                        </td>
                        <td className="num">
                          <span className={clsPnL(flow!.netBias)}>
                            {flow!.netBias >= 0 ? '+' : ''}
                            {(flow!.netBias * 100).toFixed(0)}%
                          </span>
                          {fMicro && (
                            <span className={clsPnL(fMicro.netDeltaUsd)} style={{ marginInlineStart: 5, fontSize: 11 }}>
                              ({fMicro.netDeltaUsd >= 0 ? '+' : '-'}
                              {fmtUsd(Math.abs(fMicro.netDeltaUsd))})
                            </span>
                          )}
                        </td>
                        <td>
                          {flow!.absorption === 'BULL' ? (
                            <span className="pos">Buy Absorption</span>
                          ) : flow!.absorption === 'BEAR' ? (
                            <span className="neg">Sell Absorption</span>
                          ) : (
                            <span className="dim">—</span>
                          )}
                        </td>
                        <td className="num">
                          <span className={flow!.liquidity.volPass ? '' : 'neg'}>
                            {fmtUsd(rec.vol)}
                          </span>
                          <span className="dim">
                            {' '}
                            / {spread != null ? `${spread.toFixed(1)}bp` : '—'}
                          </span>
                        </td>
                        <td>
                          <span className={`cx-verdict-pill ${vm.pillCls}`}>
                            <span>{vm.short}</span>
                            <span className={`dot ${vm.dotCls}`} />
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    );
  }

  // Detail View for ChartTab
  const activeSym = sym || S.active || S.universe[0] || 'BTCUSDT';
  const rec = engine.rec(activeSym);
  const R = rec.report;

  const flow =
    R?.orderFlow ||
    (rec.ready
      ? computeOrderFlowSnapshot({
          microCandles: rec.micro,
          triggerCandles: rec.candles[engine.tfs().trigger]?.slice(-30),
          triggerTf: engine.tfs().trigger,
          book: rec.book,
          vol24h: rec.vol,
          minVolumeUsdt: cfg.minVolM * 1_000_000,
          maxSpreadBps: cfg.maxSpreadBps,
          dirHint: R?.dir || 0,
        })
      : null);

  const handleManualRefresh = async () => {
    setRefreshing(true);
    try {
      await engine.enrich(activeSym, true);
      engine.analyze(activeSym, false);
      onToast?.(`Refreshed liquidity flow for ${shortSym(activeSym)} ✔`, 'info');
    } finally {
      setRefreshing(false);
    }
  };

  if (!flow) {
    return (
      <div className="card cx-card-cyan">
        <h3>
          <Activity size={15} /> Liquidity Radar (Order Flow)
        </h3>
        <div className="empty" style={{ padding: 14 }}>
          Loading micro-timeframe candles (1m / 5m) and order flow data…
        </div>
      </div>
    );
  }

  const availableKeys = Object.keys(flow.frames);
  const chosenFrame =
    selectedTf !== 'auto' && flow.frames[selectedTf]
      ? flow.frames[selectedTf]
      : flow.frames[flow.primaryTf] || flow.frames[availableKeys[0]];

  const vm = VERDICT_META[flow.verdict];
  const recentBars = chosenFrame?.recentBars || [];
  const maxBarDelta = Math.max(1, ...recentBars.map((b) => Math.abs(b.deltaUsd)));
  const buyPct = chosenFrame ? Math.round(chosenFrame.buyRatio * 100) : 50;
  const sellPct = 100 - buyPct;

  return (
    <div className="card cx-card-cyan">
      <div className="row sb wrap" style={{ marginBottom: 8 }}>
        <div className="row" style={{ gap: 7 }}>
          <Activity size={16} color="var(--cyan)" />
          <h3 style={{ margin: 0 }}>Liquidity Radar (Order Flow)</h3>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <button
            type="button"
            className="btn sm"
            onClick={() => setShowFilterTuning((v) => !v)}
            title="Tune liquidity filter thresholds"
          >
            <SlidersHorizontal size={12} />
            <span>Filter</span>
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={refreshing}
            onClick={handleManualRefresh}
            title="Refresh 1m / 5m flow"
          >
            <RefreshCw size={12} />
            <span>{refreshing ? 'Refreshing…' : 'Refresh'}</span>
          </button>
        </div>
      </div>

      {/* Timeframe Switcher + Summary Metadata */}
      <div className="row sb wrap" style={{ marginBottom: 10 }}>
        <div className="seg" style={{ flex: 'none' }}>
          {(
            [
              ['auto', `Auto (${flow.primaryTf})`],
              ...(flow.frames['1m'] ? [['1m', '1m'] as const] : []),
              ...(flow.frames['5m'] ? [['5m', '5m'] as const] : []),
            ] as const
          ).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              className={selectedTf === k ? 'on' : ''}
              onClick={() => {
                setSelectedTf(k);
                setHoveredBar(null);
              }}
            >
              {lbl}
            </button>
          ))}
        </div>
        <div className="hint num">
          Confidence {(flow.confidence * 100).toFixed(0)}% ·{' '}
          {rec.microAt ? fmtAgo(rec.microAt) : 'Current candle feed'}
        </div>
      </div>

      {/* Integrated Liquidity Filter + Order Flow Verdict Banner */}
      <div
        className="tile"
        style={{
          marginBottom: 10,
          borderColor:
            flow.verdict === 'CONFIRMED' || flow.verdict === 'ABSORPTION'
              ? 'rgba(0, 255, 136, 0.35)'
              : flow.verdict === 'COUNTER_FLOW' || flow.verdict === 'ILLIQUID'
                ? 'rgba(255, 45, 85, 0.38)'
                : 'var(--bd)',
        }}
      >
        <div className="row sb wrap" style={{ gap: 6 }}>
          <div className="row" style={{ gap: 6 }}>
            {flow.liquidity.liquidityPass && flow.verdict !== 'COUNTER_FLOW' ? (
              <CheckCircle2 size={14} color="var(--green)" />
            ) : (
              <ShieldAlert size={14} color="var(--orange)" />
            )}
            <span className={`b ${vm.cls}`}>{vm.label}</span>
          </div>
          <span className={`num ${clsPnL(flow.netBias)}`} style={{ fontSize: 14, fontWeight: 700 }}>
            Flow Bias {flow.netBias >= 0 ? '+' : ''}
            {(flow.netBias * 100).toFixed(0)}%
          </span>
        </div>
        <div className="hint" style={{ marginTop: 6 }}>
          {flow.verdictLabel}
        </div>
        <div className="kv" style={{ marginTop: 6, paddingTop: 6, borderTop: '1px solid var(--bd)' }}>
          <span>24h Volume (Min ≥ ${cfg.minVolM}M)</span>
          <span className={`num ${flow.liquidity.volPass ? 'pos' : 'neg'}`}>
            {flow.liquidity.vol24hUsd != null ? fmtUsd(flow.liquidity.vol24hUsd) : '—'}{' '}
            <small>{flow.liquidity.volPass ? '✔ Pass' : '✘ Low'}</small>
          </span>
        </div>
        <div className="kv">
          <span>Book Spread (Max ≤ {cfg.maxSpreadBps} bps)</span>
          <span className={`num ${flow.liquidity.spreadPass ? 'pos' : 'neg'}`}>
            {flow.liquidity.spreadBps != null ? `${flow.liquidity.spreadBps.toFixed(2)} bps` : '—'}{' '}
            <small>{flow.liquidity.spreadPass ? '✔ Tight' : '✘ Wide'}</small>
          </span>
        </div>
      </div>

      {/* Inline Liquidity Filter Threshold Tuning */}
      {showFilterTuning && (
        <div
          className="tile"
          style={{ marginBottom: 10, background: 'rgba(17, 34, 64, 0.65)' }}
        >
          <div className="grid g2" style={{ gap: 8 }}>
            <div>
              <label className="f" style={{ marginTop: 0 }}>
                Min 24h Liquidity ($M)
              </label>
              <input
                type="number"
                step="5"
                value={cfg.minVolM}
                onChange={(e) =>
                  updateLiquiditySettings({ minVolM: Math.max(0, Number(e.target.value)) })
                }
              />
            </div>
            <div>
              <label className="f" style={{ marginTop: 0 }}>
                Max Allowed Spread (bps)
              </label>
              <input
                type="number"
                step="0.5"
                value={cfg.maxSpreadBps}
                onChange={(e) =>
                  updateLiquiditySettings({ maxSpreadBps: Math.max(1, Number(e.target.value)) })
                }
              />
            </div>
          </div>
          <div className="tog" style={{ borderBottom: 0, paddingBottom: 2, marginTop: 4 }}>
            <span style={{ fontSize: 12 }}>Enforce Radar Gate on Signal Emission</span>
            <div
              className={`sw ${cfg.liquidityRadarGate ? 'on' : ''}`}
              onClick={() =>
                updateLiquiditySettings({ liquidityRadarGate: !cfg.liquidityRadarGate })
              }
            />
          </div>
        </div>
      )}

      {/* Chosen Micro Timeframe Metrics */}
      {chosenFrame && (
        <>
          <div className="part" style={{ marginTop: 4 }}>
            <div className="ph">
              <span>
                <ArrowDownUp size={12} style={{ display: 'inline', marginInlineEnd: 4 }} />
                Buyers vs Sellers ({chosenFrame.tf} · Last {chosenFrame.bars} bars)
              </span>
              <span className="num">
                <span className="pos">{buyPct}% Buy</span> /{' '}
                <span className="neg">{sellPct}% Sell</span>
              </span>
            </div>
            <div
              style={{
                display: 'flex',
                height: 8,
                borderRadius: 6,
                overflow: 'hidden',
                background: 'rgba(255, 45, 85, 0.35)',
                border: '1px solid var(--bd)',
              }}
            >
              <div
                style={{
                  width: `${buyPct}%`,
                  background: 'var(--green)',
                  transition: 'width 0.2s ease',
                }}
              />
            </div>
            <div className="row sb hint num" style={{ marginTop: 4 }}>
              <span className="pos">Buy: {fmtUsd(chosenFrame.buyVolUsd)}</span>
              <span className="neg">Sell: {fmtUsd(chosenFrame.sellVolUsd)}</span>
            </div>
          </div>

          <div className="grid g4" style={{ gap: 6, marginTop: 8, marginBottom: 10 }}>
            <div className="tile">
              <div className="l">Net Delta ({chosenFrame.tf})</div>
              <div className={`v ${clsPnL(chosenFrame.netDeltaUsd)}`} style={{ fontSize: 13 }}>
                {chosenFrame.netDeltaUsd >= 0 ? '+' : '-'}
                {fmtUsd(Math.abs(chosenFrame.netDeltaUsd))}
              </div>
            </div>
            <div className="tile">
              <div className="l">CVD Slope</div>
              <div className={`v ${clsPnL(chosenFrame.cvdSlope)}`} style={{ fontSize: 13 }}>
                {chosenFrame.cvdSlope >= 0 ? '+' : ''}
                {(chosenFrame.cvdSlope * 100).toFixed(0)}%
              </div>
            </div>
            <div className="tile">
              <div className="l">Flow $/min</div>
              <div className="v cy" style={{ fontSize: 13 }}>
                {fmtUsd(chosenFrame.usdPerMin)}
              </div>
            </div>
            <div className="tile">
              <div className="l">RVOL / Avg Trade</div>
              <div className="v" style={{ fontSize: 12.5 }}>
                {chosenFrame.rvol.toFixed(1)}x{' '}
                <span className="dim">
                  · {chosenFrame.avgTradeUsd > 0 ? fmtUsd(chosenFrame.avgTradeUsd) : '—'}
                </span>
              </div>
            </div>
          </div>

          {recentBars.length > 0 && (
            <div style={{ marginTop: 6 }}>
              <div className="row sb hint" style={{ marginBottom: 4 }}>
                <span>Live Delta Pulse ({chosenFrame.tf})</span>
                <span className="num">
                  {hoveredBar
                    ? `${fmtClock(hoveredBar.t)} · ${hoveredBar.deltaUsd >= 0 ? '+' : '-'}${fmtUsd(Math.abs(hoveredBar.deltaUsd))} (${(hoveredBar.buyRatio * 100).toFixed(0)}% Buy)`
                    : `Last 18 ${chosenFrame.tf} bars`}
                </span>
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'flex-end',
                  gap: 3,
                  height: 46,
                  padding: '6px 6px 4px',
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--bd)',
                  borderRadius: 8,
                }}
                onMouseLeave={() => setHoveredBar(null)}
              >
                {recentBars.map((b) => {
                  const pct = Math.max(12, Math.round((Math.abs(b.deltaUsd) / maxBarDelta) * 100));
                  const pos = b.deltaUsd >= 0;
                  const active = hoveredBar?.t === b.t;
                  return (
                    <button
                      key={b.t}
                      type="button"
                      onMouseEnter={() => setHoveredBar(b)}
                      onClick={() => setHoveredBar(b)}
                      aria-label={`Delta ${fmtClock(b.t)}`}
                      style={{
                        flex: 1,
                        height: `${pct}%`,
                        background: pos ? 'var(--green)' : 'var(--red)',
                        opacity: active ? 1 : 0.72,
                        borderRadius: 3,
                        padding: 0,
                        border: active ? '1px solid #fff' : 'none',
                        transition: 'opacity 0.15s',
                      }}
                    />
                  );
                })}
              </div>
            </div>
          )}

          {chosenFrame.absorption !== 'NONE' && (
            <div className="warn" style={{ marginTop: 8 }}>
              {chosenFrame.absorptionDetail}
            </div>
          )}
        </>
      )}
    </div>
  );
}
