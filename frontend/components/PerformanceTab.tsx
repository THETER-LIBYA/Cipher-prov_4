'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Award,
  BarChart3,
  Brain,
  Download,
  FlaskConical,
  RefreshCw,
  RotateCcw,
  Trash2,
  TrendingUp,
} from 'lucide-react';
import { stats as calcBtStats } from '@/shared/cx-engine/backtest';
import { isN } from '@/shared/cx-engine/indicators';
import {
  isLivePositionActive,
  type ClassicFactorWeights,
  type EarlyEntryWeights,
  type LiveAccountSnapshot,
  type LivePositionRecord,
  type SimulatedTrade,
  type StrategyPerformanceReport,
  type StrategyWeightSnapshot,
  type TradingMode,
} from '@/shared/cx-engine/types';
import { downloadCsv, downloadJson } from '@/frontend/client/export';
import { clsPnL, fmtDt, OUT_MAP, REG_MAP, shortSym } from '@/frontend/client/formatters';
import type { CipherClientEngine } from '@/frontend/client/market-engine';
import NeonModal from './NeonModal';

interface PerformanceTabProps {
  engine: CipherClientEngine;
  tradingMode?: TradingMode;
  livePositions?: LivePositionRecord[];
  liveSnapshot?: LiveAccountSnapshot | null;
  onToast: (msg: string, kind?: 'long' | 'short' | 'bad' | 'info') => void;
  onWeightsUpdated?: () => void;
}

function wilson(w: number, n: number): [number, number] {
  if (!n) return [NaN, NaN];
  const z = 1.96;
  const p = w / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const a = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [(100 * (c - a)) / d, (100 * (c + a)) / d];
}

function tstat(trades: SimulatedTrade[]): number {
  const a = trades.filter((t) => t.status === 'CLOSED' && isN(t.R)).map((t) => t.R as number);
  const n = a.length;
  if (n < 3) return NaN;
  const m = a.reduce((s, x) => s + x, 0) / n;
  const sd = Math.sqrt(a.reduce((s, x) => s + (x - m) * (x - m), 0) / (n - 1));
  return sd ? m / (sd / Math.sqrt(n)) : NaN;
}

function EquityCurveSvg({ curve }: { curve: { t: number | null; v: number }[] }) {
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  if (!curve || curve.length < 2) {
    return (
      <div className="hint" style={{ textAlign: 'center', padding: 14 }}>
        Not enough data for equity curve
      </div>
    );
  }
  const W = 640;
  const H = 164;
  const vs = curve.map((c) => c.v);
  const mn = Math.min(0, ...vs);
  const mx = Math.max(0, ...vs);
  const peak = Math.max(...vs);
  const pad = 12;
  const sx = (i: number) => pad + (i / (curve.length - 1)) * (W - 2 * pad);
  const sy = (v: number) => pad + ((mx - v) / (mx - mn || 1)) * (H - 2 * pad);
  const pts = curve.map((c, i) => `${sx(i).toFixed(1)},${sy(c.v).toFixed(1)}`).join(' ');
  const last = vs[vs.length - 1];
  const col = last >= 0 ? '#00ff88' : '#ff2d55';
  const y0 = sy(0);
  const areaPts = `${sx(0).toFixed(1)},${y0.toFixed(1)} ${pts} ${sx(curve.length - 1).toFixed(1)},${y0.toFixed(1)}`;
  const activePt = selectedIdx != null && curve[selectedIdx] ? curve[selectedIdx] : null;

  return (
    <div>
      <div className="row sb hint num" style={{ marginBottom: 4 }}>
        <span>
          {activePt
            ? `Point #${selectedIdx}: ${activePt.v >= 0 ? '+' : ''}${activePt.v.toFixed(2)}R${activePt.t ? ` · ${fmtDt(activePt.t)}` : ''}`
            : `Trades: ${curve.length - 1}`}
        </span>
        <span>
          Peak: <b className="pos">+{peak.toFixed(2)}R</b> · End:{' '}
          <b className={last >= 0 ? 'pos' : 'neg'}>
            {last >= 0 ? '+' : ''}
            {last.toFixed(2)}R
          </b>
        </span>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        style={{
          width: '100%',
          height: 168,
          background: '#03091a',
          border: '1.5px solid rgba(0, 229, 255, 0.28)',
          borderRadius: 14,
          boxShadow: 'inset 0 0 28px rgba(0, 120, 255, 0.08)',
        }}
        onMouseLeave={() => setSelectedIdx(null)}
      >
        <defs>
          <linearGradient id="cx-eq-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={col} stopOpacity="0.28" />
            <stop offset="100%" stopColor={col} stopOpacity="0.02" />
          </linearGradient>
        </defs>
        <line
          x1={pad}
          x2={W - pad}
          y1={y0}
          y2={y0}
          stroke="rgba(0, 229, 255, 0.28)"
          strokeDasharray="4 4"
        />
        <polygon points={areaPts} fill="url(#cx-eq-fill)" />
        <polyline points={pts} fill="none" stroke={col} strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" />
        {curve.map((c, i) => (
          <circle
            key={i}
            cx={sx(i)}
            cy={sy(c.v)}
            r={selectedIdx === i ? 4.5 : 2.5}
            fill={selectedIdx === i ? '#fff' : col}
            opacity={selectedIdx === i || curve.length <= 35 ? 0.95 : 0}
            style={{ cursor: 'pointer' }}
            onMouseEnter={() => setSelectedIdx(i)}
            onClick={() => setSelectedIdx(i)}
          />
        ))}
        <text
          x={W - pad}
          y={Math.max(16, sy(last) - 8)}
          textAnchor="end"
          fill={col}
          fontFamily="IBM Plex Mono"
          fontSize="12"
          fontWeight="700"
        >
          {last >= 0 ? '+' : ''}
          {last.toFixed(1)}R
        </text>
      </svg>
    </div>
  );
}

export default function PerformanceTab({
  engine,
  tradingMode = 'PAPER',
  livePositions = [],
  liveSnapshot = null,
  onToast,
  onWeightsUpdated,
}: PerformanceTabProps) {
  const [tab, setTab] = useState<'live' | 'analytics' | 'bt'>(tradingMode === 'LIVE' ? 'analytics' : 'live');
  const [btSym, setBtSym] = useState<string>(
    engine.storeState.active || engine.storeState.universe[0] || 'BTCUSDT'
  );
  const [btDays, setBtDays] = useState<number>(60);
  const [btRunning, setBtRunning] = useState(false);
  const [btProg, setBtProg] = useState(0);
  const [btRes, setBtRes] = useState<{ sym: string; days: number; res: any } | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [tradeFilter, setTradeFilter] = useState<'all' | 'win' | 'loss' | 'smart'>('all');
  const [showAllTrades, setShowAllTrades] = useState(false);

  const [anLoading, setAnLoading] = useState(false);
  const [anReport, setAnReport] = useState<StrategyPerformanceReport | null>(null);
  const [anWeightsHist, setAnWeightsHist] = useState<StrategyWeightSnapshot[]>([]);
  const [activeWeights, setActiveWeights] = useState<EarlyEntryWeights | null>(null);
  const [classicWeights, setClassicWeights] = useState<ClassicFactorWeights | null>(null);

  const fetchAnalytics = useCallback(async () => {
    setAnLoading(true);
    try {
      const r = await fetch('/api/analytics', { cache: 'no-store' });
      const j = await r.json();
      if (j?.ok) {
        setAnReport(j.report || null);
        setAnWeightsHist(j.weightsHistory || []);
        setActiveWeights(j.activeWeights || null);
        setClassicWeights(j.classicWeights || j.report?.adaptiveProfile?.classicWeights || null);
        if (j.report?.adaptiveProfile) {
          engine.setAdaptiveProfile(j.report.adaptiveProfile);
        }
      }
    } catch {
      // ignore offline
    } finally {
      setAnLoading(false);
    }
  }, [engine]);

  useEffect(() => {
    if (tab !== 'analytics') return;
    const t = setTimeout(() => {
      void fetchAnalytics();
    }, 0);
    return () => clearTimeout(t);
  }, [tab, fetchAnalytics]);

  const handleApplyProposal = async (allowManualOverride = false) => {
    setAnLoading(true);
    try {
      const r = await fetch('/api/analytics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'apply_weights', allowManualOverride }),
      });
      const j = await r.json();
      if (j?.ok) {
        setAnReport(j.report || null);
        setAnWeightsHist(j.weightsHistory || []);
        setActiveWeights(j.activeWeights || null);
        setClassicWeights(j.classicWeights || j.report?.adaptiveProfile?.classicWeights || null);
        if (j.report?.adaptiveProfile) {
          engine.setAdaptiveProfile(j.report.adaptiveProfile);
        }
        onToast(`Applied weights v${j.snapshot?.version} ✔`, 'info');
        onWeightsUpdated?.();
      } else {
        onToast(j?.error || 'Failed to apply weights', 'bad');
      }
    } finally {
      setAnLoading(false);
    }
  };

  const handleRollbackWeights = async (targetVersion?: number) => {
    setAnLoading(true);
    try {
      const r = await fetch('/api/analytics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'rollback_weights', targetVersion }),
      });
      const j = await r.json();
      if (j?.ok) {
        setAnReport(j.report || null);
        setAnWeightsHist(j.weightsHistory || []);
        setActiveWeights(j.activeWeights || null);
        setClassicWeights(j.classicWeights || j.report?.adaptiveProfile?.classicWeights || null);
        if (j.report?.adaptiveProfile) {
          engine.setAdaptiveProfile(j.report.adaptiveProfile);
        }
        onToast('Rolled back to previous weights version ✔', 'info');
        onWeightsUpdated?.();
      } else {
        onToast(j?.error || 'Failed to rollback weights', 'bad');
      }
    } finally {
      setAnLoading(false);
    }
  };

  const S = engine.storeState;
  const uni = S.universe.length ? S.universe : [S.active || 'BTCUSDT'];
  const cfg = engine.getSettings();
  const [btSmartShield, setBtSmartShield] = useState<boolean>(cfg.smartProfitShield !== false);
  const [btSmartTp, setBtSmartTp] = useState<boolean>(cfg.smartTakeProfitEnabled !== false);

  const renderStatsBlock = (
    trades: SimulatedTrade[],
    label: string,
    precomputedStats?: ReturnType<typeof calcBtStats>
  ) => {
    const s = precomputedStats || calcBtStats(trades);
    const n = s.n;
    if (!n) return <div className="empty">No closed {label ? `${label} ` : ''}trades yet.</div>;
    const [lo, hi] = wilson(s.wins, n);
    const t = tstat(trades);

    return (
      <>
        <div className="grid g4" style={{ gap: 8 }}>
          <div className="tile">
            <div className="l">Trades</div>
            <div className="v">{n}</div>
          </div>
          <div className="tile">
            <div className="l">Win Rate</div>
            <div className={`v ${s.winRate >= 50 ? 'pos' : ''}`}>{s.winRate.toFixed(1)}%</div>
          </div>
          <div className="tile">
            <div className="l">Avg R / Trade</div>
            <div className={`v ${clsPnL(s.avgR)}`}>
              {s.avgR >= 0 ? '+' : ''}
              {s.avgR.toFixed(3)}
            </div>
          </div>
          <div className="tile">
            <div className="l">Profit Factor</div>
            <div className={`v ${s.pf >= 1 ? 'pos' : 'neg'}`}>
              {Number.isFinite(s.pf) ? s.pf.toFixed(2) : '∞'}
            </div>
          </div>
          <div className="tile">
            <div className="l">Net Total R</div>
            <div className={`v ${clsPnL(s.sumR)}`}>
              {s.sumR >= 0 ? '+' : ''}
              {s.sumR.toFixed(1)}
            </div>
          </div>
          <div className="tile">
            <div className="l">Max Drawdown</div>
            <div className="v neg">-{s.maxDD.toFixed(1)}R</div>
          </div>
          <div className="tile">
            <div className="l">Avg Win / Loss</div>
            <div className="v">
              {isN(s.avgWin) ? `+${s.avgWin.toFixed(2)}` : '—'} /{' '}
              {isN(s.avgLoss) ? s.avgLoss.toFixed(2) : '—'}
            </div>
          </div>
          <div className="tile">
            <div className="l">TP1 Hit Rate</div>
            <div className="v">{s.tp1Rate.toFixed(0)}%</div>
          </div>
        </div>

        <div className="grid g4" style={{ gap: 8, marginTop: 8 }}>
          <div className="tile">
            <div className="l">Expectancy</div>
            <div className={`v ${clsPnL(s.expectancy)}`}>
              {isN(s.expectancy) ? `${s.expectancy >= 0 ? '+' : ''}${s.expectancy.toFixed(3)}R` : '—'}
            </div>
          </div>
          <div className="tile">
            <div className="l">Sharpe / Sortino</div>
            <div className="v" style={{ fontSize: 13.5 }}>
              {isN(s.sharpe) ? s.sharpe.toFixed(2) : '—'} /{' '}
              {isN(s.sortino) ? s.sortino.toFixed(2) : '—'}
            </div>
          </div>
          <div className="tile">
            <div className="l">Calmar / Streaks</div>
            <div className="v" style={{ fontSize: 13.5 }}>
              {Number.isFinite(s.calmar) ? s.calmar.toFixed(2) : isN(s.calmar) ? '∞' : '—'} ·{' '}
              <span className="pos">+{s.maxWinStreak}</span>/<span className="neg">-{s.maxLossStreak}</span>
            </div>
          </div>
          <div className="tile">
            <div className="l">Avg MFE / MAE</div>
            <div className="v" style={{ fontSize: 13.5 }}>
              <span className="pos">+{isN(s.avgMfe) ? s.avgMfe.toFixed(2) : '0'}R</span> /{' '}
              <span className="neg">-{isN(s.avgMae) ? s.avgMae.toFixed(2) : '0'}R</span>
            </div>
          </div>
        </div>

        <div style={{ margin: '10px 0' }}>
          {n < 30 ? (
            <div className="warn">
              Small sample ({n} trades): percentages below are not statistically conclusive. True win
              rate likely lies between {lo.toFixed(0)}% and {hi.toFixed(0)}% (95% CI).
            </div>
          ) : isN(t) && Math.abs(t) < 2 ? (
            <div className="warn">
              Statistically inconclusive (t={t.toFixed(2)}): cannot confirm a durable trading edge yet.
            </div>
          ) : (
            <div className="hint">
              95% Win Rate CI: {lo.toFixed(0)}%–{hi.toFixed(0)}% · t=
              {isN(t) ? t.toFixed(2) : '—'} · Risk of Ruin (20R):{' '}
              {isN(s.riskOfRuin) ? `${s.riskOfRuin.toFixed(1)}%` : '—'} · Net Cumulative Funding:{' '}
              {-s.totalFundingR >= 0 ? '+' : ''}
              {(-s.totalFundingR).toFixed(2)}R
            </div>
          )}
        </div>

        <EquityCurveSvg curve={s.curve} />

        <div className="grid g2" style={{ marginTop: 10, gap: 8 }}>
          <div className="tile">
            <div className="l">LONG</div>
            <div className="v">
              {s.long ? `${s.long.n} · ${s.long.winRate.toFixed(0)}% · ${s.long.avgR.toFixed(2)}R` : '—'}
            </div>
          </div>
          <div className="tile">
            <div className="l">SHORT</div>
            <div className="v">
              {s.short
                ? `${s.short.n} · ${s.short.winRate.toFixed(0)}% · ${s.short.avgR.toFixed(2)}R`
                : '—'}
            </div>
          </div>
        </div>

        <div className="hint" style={{ marginTop: 8 }}>
          Outcomes:{' '}
          {Object.entries(s.outcomes)
            .map(([k, v]) => `${OUT_MAP[k] || k}: ${v}`)
            .join(' · ')}
        </div>

        {Object.keys(s.byRegime || {}).length > 0 && (
          <>
            <div className="sep" />
            <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>
              Performance by Market Regime
            </div>
            <div className="cx-mobile-list md:hidden">
              {Object.entries(s.byRegime).map(([reg, rs]) => (
                <div key={reg} className="cx-mobile-row">
                  <div className="row sb">
                    <b>{REG_MAP[reg] || reg}</b>
                    <span className={`num ${clsPnL(rs.sumR)}`} style={{ fontWeight: 700 }}>
                      {rs.sumR >= 0 ? '+' : ''}
                      {rs.sumR.toFixed(2)}R
                    </span>
                  </div>
                  <div className="row sb hint num" style={{ marginTop: 4 }}>
                    <span>{rs.n} trades · Win {rs.winRate.toFixed(0)}%</span>
                    <span>Avg {rs.avgR >= 0 ? '+' : ''}{rs.avgR.toFixed(2)}R</span>
                  </div>
                </div>
              ))}
            </div>
            <div className="tblw hidden md:block">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Regime</th>
                    <th>Trades</th>
                    <th>Win Rate</th>
                    <th>Avg R</th>
                    <th>Total R</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(s.byRegime).map(([reg, rs]) => (
                    <tr key={reg}>
                      <td>{REG_MAP[reg] || reg}</td>
                      <td className="num">{rs.n}</td>
                      <td className="num">{rs.winRate.toFixed(0)}%</td>
                      <td className={`num ${clsPnL(rs.avgR)}`}>{rs.avgR >= 0 ? '+' : ''}{rs.avgR.toFixed(2)}</td>
                      <td className={`num ${clsPnL(rs.sumR)}`}>{rs.sumR >= 0 ? '+' : ''}{rs.sumR.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        {s.buckets.length > 0 && (
          <>
            <div className="sep" />
            <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>
              Score Calibration: Do Higher Scores Perform Better?
            </div>
            <div className="cx-mobile-list md:hidden">
              {s.buckets.map((b) => (
                <div key={b.name} className="cx-mobile-row">
                  <div className="row sb">
                    <b>{b.name}</b>
                    <span className={`num ${clsPnL(b.avgR)}`} style={{ fontWeight: 700 }}>
                      {b.avgR >= 0 ? '+' : ''}
                      {b.avgR.toFixed(2)}R
                    </span>
                  </div>
                  <div className="hint num" style={{ marginTop: 3 }}>
                    {b.n} trades · Win Rate {b.winRate.toFixed(0)}%
                  </div>
                </div>
              ))}
            </div>
            <div className="tblw hidden md:block">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Score Tier</th>
                    <th>Trades</th>
                    <th>Win %</th>
                    <th>Avg R</th>
                  </tr>
                </thead>
                <tbody>
                  {s.buckets.map((b) => (
                    <tr key={b.name}>
                      <td>{b.name}</td>
                      <td className="num">{b.n}</td>
                      <td className="num">{b.winRate.toFixed(0)}%</td>
                      <td className={`num ${clsPnL(b.avgR)}`}>{b.avgR.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </>
    );
  };

  const renderTradesTable = (trades: SimulatedTrade[], singleSym = false) => {
    const allClosed = trades.filter((t) => t.status === 'CLOSED');
    if (!allClosed.length) return null;
    const filtered = allClosed.filter((t) => {
      if (tradeFilter === 'win') return (t.R || 0) > 0;
      if (tradeFilter === 'loss') return (t.R || 0) < 0;
      if (tradeFilter === 'smart')
        return (
          t.outcome === 'SMART_EXIT' ||
          t.outcome === 'SMART_PARTIAL_TP' ||
          t.outcome === 'TRAIL_PROFIT' ||
          Boolean(t.meta?.smartTpPartialDone)
        );
      return true;
    });
    const done = (showAllTrades ? filtered : filtered.slice(-40)).slice().reverse();

    return (
      <div style={{ marginTop: 10 }}>
        <div className="row sb wrap" style={{ marginBottom: 8 }}>
          <div className="chips">
            {(
              [
                ['all', `All (${allClosed.length})`],
                ['win', 'Winning'],
                ['loss', 'Losing'],
                ['smart', 'Smart Exit / TP'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`chip ${tradeFilter === k ? 'on' : ''}`}
                onClick={() => setTradeFilter(k)}
              >
                {lbl}
              </button>
            ))}
          </div>
          {filtered.length > 40 && (
            <button
              type="button"
              className="btn sm"
              onClick={() => setShowAllTrades((v) => !v)}
            >
              {showAllTrades ? 'Show Last 40' : `Show All (${filtered.length})`}
            </button>
          )}
        </div>
        {!done.length ? (
          <div className="empty" style={{ padding: 12 }}>
            No trades match this filter.
          </div>
        ) : (
          <>
            <div className="cx-mobile-list md:hidden">
              {done.map((t) => (
                <div key={t.id} className="cx-mobile-row">
                  <div className="row sb">
                    <div className="row" style={{ gap: 6 }}>
                      {!singleSym && <span className="sym">{shortSym(t.sym)}</span>}
                      <span className={`b ${t.dir > 0 ? 'b-long' : 'b-short'}`}>
                        {t.dir > 0 ? 'LONG' : 'SHORT'}
                      </span>
                      <span className="b b-good num">{t.score}</span>
                    </div>
                    <span className={`num ${clsPnL(t.R)}`} style={{ fontWeight: 700 }}>
                      {isN(t.R) ? `${(t.R as number) >= 0 ? '+' : ''}${(t.R as number).toFixed(2)}R` : '—'}
                    </span>
                  </div>
                  <div className="row sb wrap hint" style={{ marginTop: 4 }}>
                    <span className="num">
                      {fmtDt(t.tFill || t.t0)} · {t.type === 'MARKET' ? 'Market' : 'Limit'}
                    </span>
                    <span className="out">{OUT_MAP[t.outcome || ''] || t.outcome}</span>
                  </div>
                </div>
              ))}
            </div>

            <div className="tblw hidden md:block">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Time</th>
                    {!singleSym && <th>Symbol</th>}
                    <th>Side</th>
                    <th>Score</th>
                    <th>Entry</th>
                    <th>Regime</th>
                    <th>Net R</th>
                    <th>Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {done.map((t) => (
                    <tr key={t.id}>
                      <td className="dim">{fmtDt(t.tFill || t.t0)}</td>
                      {!singleSym && (
                        <td>
                          <span className="sym">{shortSym(t.sym)}</span>
                        </td>
                      )}
                      <td>
                        <span className={`b ${t.dir > 0 ? 'b-long' : 'b-short'}`}>
                          {t.dir > 0 ? 'LONG' : 'SHORT'}
                        </span>
                      </td>
                      <td className="num">{t.score}</td>
                      <td className="num">{t.type === 'MARKET' ? 'Market' : 'Limit'}</td>
                      <td>{t.regime ? REG_MAP[t.regime] || t.regime : '—'}</td>
                      <td className={`num ${clsPnL(t.R)}`}>
                        {isN(t.R) ? `${(t.R as number) >= 0 ? '+' : ''}${(t.R as number).toFixed(2)}` : '—'}
                      </td>
                      <td className="out">{OUT_MAP[t.outcome || ''] || t.outcome}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    );
  };

  const handleRunBt = async () => {
    if (btRunning) return;
    setBtRunning(true);
    setBtProg(0);
    try {
      const res = await engine.runSymbolBacktest(
        btSym,
        btDays,
        (p) => setBtProg(p),
        btSmartShield,
        btSmartTp
      );
      setBtRes({ sym: btSym, days: btDays, res });
    } catch (err: any) {
      onToast(`Backtest failed: ${err?.message || err}`, 'bad');
    } finally {
      setBtRunning(false);
    }
  };

  const allSignals = engine.getSignals();

  const exportTrades = (list: SimulatedTrade[], label: string, fmt: 'csv' | 'json') => {
    const closed = list.filter((t) => t.status === 'CLOSED');
    if (!closed.length) {
      onToast('No closed trades to export', 'bad');
      return;
    }
    if (fmt === 'json') {
      downloadJson(`cipherx-${label}-${new Date().toISOString().slice(0, 10)}.json`, closed);
      onToast('Exported as JSON ✔', 'info');
      return;
    }
    const headers = ['ID', 'Symbol', 'Side', 'Tier', 'Score', 'Type', 'Entry', 'Stop', 'Exit', 'NetR', 'FundingR', 'MFE_R', 'MAE_R', 'Regime', 'OOS', 'Outcome', 'TimeFill', 'TimeEnd'];
    const rows = closed.map((t) => [
      t.id,
      t.sym,
      t.dir > 0 ? 'LONG' : 'SHORT',
      t.tier,
      t.score,
      t.type,
      t.entry,
      t.stopCur,
      t.exitPrice ?? '',
      t.R != null ? Number(t.R.toFixed(3)) : '',
      Number((t.fundingR || 0).toFixed(4)),
      Number((t.maxFav || 0).toFixed(2)),
      Number((t.maxAdv || 0).toFixed(2)),
      t.regime || '',
      t.isOos ? 'OOS' : 'IS',
      t.outcome || '',
      t.tFill ? new Date(t.tFill).toISOString() : '',
      t.tEnd ? new Date(t.tEnd).toISOString() : '',
    ]);
    downloadCsv(`cipherx-${label}-${new Date().toISOString().slice(0, 10)}.csv`, headers, rows);
    onToast('Exported as CSV ✔', 'info');
  };

  return (
    <div>
      <div className="seg" style={{ marginBottom: 12 }}>
        <button type="button" className={tab === 'live' ? 'on' : ''} onClick={() => setTab('live')}>
          Live Signals
        </button>
        <button
          type="button"
          className={tab === 'analytics' ? 'on' : ''}
          onClick={() => setTab('analytics')}
        >
          Engine Analytics
        </button>
        <button type="button" className={tab === 'bt' ? 'on' : ''} onClick={() => setTab('bt')}>
          Backtest (Walk-Forward)
        </button>
      </div>

      {tab === 'analytics' ? (
        <div>
          <div className="card cx-card-cyan">
            <div className="row sb wrap" style={{ marginBottom: 10 }}>
              <div className="row">
                <Brain size={17} color="var(--cyan)" />
                <h3 style={{ margin: 0 }}>Signal Evaluation & Adaptive Weight Tuning (Analytics & Walk-Forward)</h3>
              </div>
              <button
                type="button"
                className="btn sm"
                disabled={anLoading}
                onClick={fetchAnalytics}
              >
                <RefreshCw size={13} />
                <span>{anLoading ? 'Refreshing…' : 'Refresh Analytics'}</span>
              </button>
            </div>

            {!anReport ? (
              <div className="empty">Loading analytics report…</div>
            ) : (
              <>
                <div className="grid g4" style={{ gap: 8 }}>
                  <div className="tile">
                    <div className="l">Total Signals / Filled</div>
                    <div className="v">
                      {anReport.totalSignals} / {anReport.totalTaken}
                    </div>
                  </div>
                  <div className="tile">
                    <div className="l">Win Rate</div>
                    <div className={`v ${anReport.winRate >= 50 ? 'pos' : ''}`}>
                      {anReport.winRate.toFixed(1)}%
                    </div>
                  </div>
                  <div className="tile">
                    <div className="l">Profit Factor</div>
                    <div className={`v ${anReport.profitFactor >= 1.1 ? 'pos' : 'neg'}`}>
                      {Number.isFinite(anReport.profitFactor) ? anReport.profitFactor.toFixed(2) : '∞'}
                    </div>
                  </div>
                  <div className="tile">
                    <div className="l">Expectancy</div>
                    <div className={`v ${clsPnL(anReport.expectancyR)}`}>
                      {anReport.expectancyR >= 0 ? '+' : ''}
                      {anReport.expectancyR.toFixed(3)}R
                    </div>
                  </div>
                  <div className="tile">
                    <div className="l">Max Drawdown</div>
                    <div className="v neg">-{anReport.maxDrawdownPct.toFixed(2)}%</div>
                  </div>
                  <div className="tile">
                    <div className="l">Late Entry Rate</div>
                    <div className={`v ${anReport.lateEntryPct > 30 ? 'neg' : 'cy'}`}>
                      {anReport.lateEntryPct.toFixed(1)}%
                    </div>
                  </div>
                  <div className="tile">
                    <div className="l">Missed Opportunities</div>
                    <div className="v">{anReport.missedMoveRate.toFixed(1)}%</div>
                  </div>
                  <div className="tile">
                    <div className="l">Analyzed Closed Trades</div>
                    <div className="v">{anReport.closedTrades}</div>
                  </div>
                </div>

                {/* LIVE Focus & Paper -> Live Adaptive Knowledge Transfer Bridge */}
                {tradingMode === 'LIVE' && (
                  <div className="card cx-card-red" style={{ marginTop: 12, marginBottom: 4, padding: 12 }}>
                    <div className="row sb wrap" style={{ marginBottom: 6 }}>
                      <b style={{ color: '#ffb0bf', fontSize: 13 }}>
                        ⚡ LIVE Mode Primary Analytics · Paper → Live Adaptive Knowledge Transfer
                      </b>
                      <span className="b b-open">Isolated Wallets · Shared Quant Model</span>
                    </div>
                    {(() => {
                      const closedLive = livePositions.filter((p) => !isLivePositionActive(p.status));
                      const openLive = livePositions.filter((p) => isLivePositionActive(p.status));
                      const realizedLive = closedLive.reduce((s, p) => s + Number(p.realizedPnlUsdt || 0), 0);
                      const edgeCount = Object.keys(anReport.adaptiveProfile?.symbolEdges || {}).length;
                      return (
                        <div className="grid g4" style={{ gap: 6 }}>
                          <div className="tile">
                            <div className="l">LIVE Equity</div>
                            <div className="v cy">${Number(liveSnapshot?.totalBalanceUsdt ?? 0).toFixed(2)}</div>
                          </div>
                          <div className="tile">
                            <div className="l">LIVE Open / Closed</div>
                            <div className="v">{openLive.length} / {closedLive.length}</div>
                          </div>
                          <div className="tile">
                            <div className="l">Realized LIVE PnL</div>
                            <div className={`v ${clsPnL(realizedLive)}`}>
                              {realizedLive >= 0 ? '+' : ''}${realizedLive.toFixed(2)}
                            </div>
                          </div>
                          <div className="tile">
                            <div className="l">Transferred Paper Edges</div>
                            <div className="v pos">{edgeCount} pairs · {anReport.adaptiveProfile?.riskMultiplier?.toFixed(2) ?? '1.00'}x</div>
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                )}

                {/* PAPER vs LIVE Separated Performance */}
                {anReport.byMode && (
                  <>
                    <div className="sep" />
                    <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8 }}>
                      Performance Breakdown: {tradingMode === 'LIVE' ? 'LIVE (Primary) vs PAPER (Training)' : 'PAPER vs LIVE Trading'}
                    </div>
                    <div className="grid g2" style={{ gap: 10 }}>
                      {(tradingMode === 'LIVE'
                        ? [anReport.byMode.live, anReport.byMode.paper]
                        : [anReport.byMode.paper, anReport.byMode.live]
                      ).map((m) => (
                        <div
                          key={m.key}
                          className={`card ${m.key === 'LIVE' ? 'cx-card-red' : 'cx-card-green'}`}
                          style={{ marginBottom: 0, padding: 12 }}
                        >
                          <div className="row sb" style={{ marginBottom: 6 }}>
                            <b className={m.key === 'LIVE' ? 'neg' : 'pos'}>
                              {m.key === 'LIVE' ? '⚡ LIVE Trading' : '🧪 PAPER Training'}
                            </b>
                            <span className="num hint">{m.closedCount} closed / {m.count} signals</span>
                          </div>
                          <div className="kv">
                            <span>Win Rate</span>
                            <span className="num">{m.winRate.toFixed(1)}%</span>
                          </div>
                          <div className="kv">
                            <span>Profit Factor / Expectancy</span>
                            <span className={`num ${clsPnL(m.expectancyR)}`}>
                              {Number.isFinite(m.profitFactor) ? m.profitFactor.toFixed(2) : '∞'} ·{' '}
                              {m.expectancyR >= 0 ? '+' : ''}
                              {m.expectancyR.toFixed(2)}R
                            </span>
                          </div>
                          <div className="kv">
                            <span>Net PnL</span>
                            <span className={`num ${clsPnL(m.totalPnlUsdt)}`}>
                              {m.totalPnlUsdt >= 0 ? '+' : ''}
                              {m.totalPnlUsdt.toFixed(2)}$
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {/* Adaptive Quantitative Profile */}
                {anReport.adaptiveProfile && (
                  <>
                    <div className="sep" />
                    <div className="row sb wrap" style={{ marginBottom: 8 }}>
                      <div style={{ fontWeight: 700, fontSize: 13 }}>
                        Adaptive Quantitative Profile (Empirical-Bayes & Drift Guard)
                      </div>
                      <span className={`b ${anReport.adaptiveProfile.driftAlert ? 'b-short' : 'b-open'}`}>
                        {anReport.adaptiveProfile.driftAlert ? 'Performance Drift Alert' : 'Stable Regime ✔'}
                      </span>
                    </div>
                    <div className="grid g4" style={{ gap: 8 }}>
                      <div className="tile">
                        <div className="l">Adaptive Risk Multiplier</div>
                        <div className="v cy">{anReport.adaptiveProfile.riskMultiplier.toFixed(2)}x</div>
                      </div>
                      <div className="tile">
                        <div className="l">Entry Score Offset</div>
                        <div className="v">
                          {anReport.adaptiveProfile.minScoreOffset >= 0 ? '+' : ''}
                          {anReport.adaptiveProfile.minScoreOffset}
                        </div>
                      </div>
                      <div className="tile">
                        <div className="l">Recent / Lifetime Exp</div>
                        <div className={`v ${clsPnL(anReport.adaptiveProfile.recentExpectancyR)}`}>
                          {anReport.adaptiveProfile.recentExpectancyR >= 0 ? '+' : ''}
                          {anReport.adaptiveProfile.recentExpectancyR.toFixed(2)}R /{' '}
                          {anReport.adaptiveProfile.lifetimeExpectancyR >= 0 ? '+' : ''}
                          {anReport.adaptiveProfile.lifetimeExpectancyR.toFixed(2)}R
                        </div>
                      </div>
                      <div className="tile">
                        <div className="l">Recent Drawdown (R)</div>
                        <div className="v neg">-{anReport.adaptiveProfile.recentDrawdownR.toFixed(2)}R</div>
                      </div>
                    </div>
                    {anReport.adaptiveProfile.driftReason && (
                      <div className={anReport.adaptiveProfile.driftAlert ? 'warn' : 'hint'} style={{ marginTop: 6 }}>
                        {anReport.adaptiveProfile.driftReason}
                      </div>
                    )}
                    {Object.keys(anReport.adaptiveProfile.symbolEdges || {}).length > 0 && (
                      <div className="row wrap" style={{ gap: 6, marginTop: 8 }}>
                        {Object.values(anReport.adaptiveProfile.symbolEdges)
                          .sort((a, b) => b.posteriorExpectancyR - a.posteriorExpectancyR)
                          .slice(0, 6)
                          .map((ed) => (
                            <span
                              key={ed.key}
                              className={`b ${ed.scoreOffset > 0 ? 'b-open' : ed.scoreOffset < 0 ? 'b-short' : 'b-watch'}`}
                            >
                              {shortSym(ed.key)}: {ed.posteriorWinRate.toFixed(0)}% ({ed.posteriorExpectancyR >= 0 ? '+' : ''}{ed.posteriorExpectancyR.toFixed(2)}R · Offset {ed.scoreOffset >= 0 ? '+' : ''}{ed.scoreOffset})
                            </span>
                          ))}
                      </div>
                    )}
                  </>
                )}

                {/* EARLY_ENTRY vs CONFIRMED_ENTRY Comparison */}
                <div className="sep" />
                <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8 }}>
                  Entry Comparison: EARLY_ENTRY vs CONFIRMED_ENTRY
                </div>
                <div className="grid g2" style={{ gap: 10 }}>
                  {[anReport.earlyVsConfirmed.early, anReport.earlyVsConfirmed.confirmed].map((b) => (
                    <div
                      key={b.key}
                      className={`card ${b.key === 'EARLY_ENTRY' ? 'cx-card-gold' : 'cx-card-green'}`}
                      style={{ marginBottom: 0, padding: 12 }}
                    >
                      <div className="row sb" style={{ marginBottom: 6 }}>
                        <b className={b.key === 'EARLY_ENTRY' ? 'gold' : 'pos'}>
                          {b.key === 'EARLY_ENTRY' ? '⚡ EARLY ENTRY' : '✔ CONFIRMED ENTRY'}
                        </b>
                        <span className="num hint">{b.closedCount} closed / {b.count} signals</span>
                      </div>
                      <div className="kv">
                        <span>Win Rate</span>
                        <span className="num">{b.winRate.toFixed(1)}%</span>
                      </div>
                      <div className="kv">
                        <span>Profit Factor / Expectancy</span>
                        <span className={`num ${clsPnL(b.expectancyR)}`}>
                          {Number.isFinite(b.profitFactor) ? b.profitFactor.toFixed(2) : '∞'} ·{' '}
                          {b.expectancyR >= 0 ? '+' : ''}
                          {b.expectancyR.toFixed(2)}R
                        </span>
                      </div>
                      <div className="kv">
                        <span>Avg Move / Late Entry Rate</span>
                        <span className="num">
                          {b.avgDistanceMovedPct.toFixed(2)}% · {b.lateEntryRate.toFixed(0)}%
                        </span>
                      </div>
                    </div>
                  ))}
                </div>

                {anReport.byStrategy.length > 0 && (
                  <>
                    <div className="sep" />
                    <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>
                      Performance by Strategy
                    </div>
                    <div className="cx-mobile-list md:hidden">
                      {anReport.byStrategy.map((row) => (
                        <div key={row.key} className="cx-mobile-row">
                          <div className="row sb">
                            <b>{row.label}</b>
                            <span className={`num ${clsPnL(row.totalPnlUsdt)}`} style={{ fontWeight: 700 }}>
                              {row.totalPnlUsdt >= 0 ? '+' : ''}
                              {row.totalPnlUsdt.toFixed(2)}$
                            </span>
                          </div>
                          <div className="row sb hint num" style={{ marginTop: 4 }}>
                            <span>
                              {row.count}/{row.closedCount} · Win {row.winRate.toFixed(1)}%
                            </span>
                            <span>
                              PF {Number.isFinite(row.profitFactor) ? row.profitFactor.toFixed(2) : '∞'} ·{' '}
                              {row.avgNetR >= 0 ? '+' : ''}
                              {row.avgNetR.toFixed(2)}R
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="tblw hidden md:block">
                      <table className="tbl">
                        <thead>
                          <tr>
                            <th>Strategy</th>
                            <th>Signals / Closed</th>
                            <th>Win %</th>
                            <th>PF</th>
                            <th>Avg R</th>
                            <th>Net $</th>
                          </tr>
                        </thead>
                        <tbody>
                          {anReport.byStrategy.map((row) => (
                            <tr key={row.key}>
                              <td>{row.label}</td>
                              <td className="num">{row.count} / {row.closedCount}</td>
                              <td className="num">{row.winRate.toFixed(1)}%</td>
                              <td className="num">{Number.isFinite(row.profitFactor) ? row.profitFactor.toFixed(2) : '∞'}</td>
                              <td className={`num ${clsPnL(row.avgNetR)}`}>{row.avgNetR >= 0 ? '+' : ''}{row.avgNetR.toFixed(2)}R</td>
                              <td className={`num ${clsPnL(row.totalPnlUsdt)}`}>{row.totalPnlUsdt >= 0 ? '+' : ''}{row.totalPnlUsdt.toFixed(2)}$</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}

                {anReport.lossCauses.length > 0 && (
                  <>
                    <div className="sep" />
                    <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>
                      Common Loss Attribution
                    </div>
                    <div className="row wrap" style={{ gap: 6 }}>
                      {anReport.lossCauses.map((lc) => (
                        <span key={lc.reason} className="b b-pend">
                          {lc.reason}: {lc.count} ({lc.pct.toFixed(0)}%)
                        </span>
                      ))}
                    </div>
                  </>
                )}
              </>
            )}
          </div>

          {/* Adaptive Weight Tuning Card */}
          <div className="card cx-card-purple">
            <div className="row sb wrap" style={{ marginBottom: 8 }}>
              <div className="row">
                <Award size={17} color="var(--purple)" />
                <h3 style={{ margin: 0 }}>Early-Entry Weight Optimizer (Safe Walk-Forward Tuning)</h3>
              </div>
              {anReport?.proposal && (
                <span className={`b ${anReport.proposal.walkForwardPassed ? 'b-open' : 'b-watch'}`}>
                  {anReport.proposal.sufficientSample
                    ? anReport.proposal.walkForwardPassed
                      ? 'Passed Walk-Forward OOS'
                      : 'Did Not Beat Baseline'
                    : `Sample ${anReport.proposal.sampleCount}/${anReport.proposal.minSampleRequired}`}
                </span>
              )}
            </div>

            {activeWeights && (
              <div className="grid g3" style={{ gap: 6, marginBottom: 10 }}>
                <div className="tile">
                  <div className="l">Zone Quality</div>
                  <div className="v">{activeWeights.zoneQuality}</div>
                </div>
                <div className="tile">
                  <div className="l">Structure Shift (CHoCH/BOS)</div>
                  <div className="v">{activeWeights.structureShift}</div>
                </div>
                <div className="tile">
                  <div className="l">Momentum & Volume (RVOL/Delta)</div>
                  <div className="v">{activeWeights.momentumVolume}</div>
                </div>
                <div className="tile">
                  <div className="l">Liquidity (Sweep/Book)</div>
                  <div className="v">{activeWeights.liquidityConfirm}</div>
                </div>
                <div className="tile">
                  <div className="l">MTF Alignment</div>
                  <div className="v">{activeWeights.mtfAlignment}</div>
                </div>
                <div className="tile">
                  <div className="l">Stop & R:R Quality</div>
                  <div className="v">{activeWeights.stopRrQuality}</div>
                </div>
              </div>
            )}

            {anReport?.proposal && (
              <div className={anReport.proposal.sufficientSample ? 'tile' : 'warn'} style={{ marginBottom: 10 }}>
                <div style={{ fontWeight: 700, marginBottom: 4 }}>
                  {anReport.proposal.expectedImprovementNote}
                </div>
                <ul style={{ margin: 0, paddingInlineStart: 18, fontSize: 12 }}>
                  {anReport.proposal.reasons.map((rs, idx) => (
                    <li key={idx}>{rs}</li>
                  ))}
                </ul>
                {anReport.proposal.walkForwardBaselinePF != null && (
                  <div className="hint num" style={{ marginTop: 6 }}>
                    Walk-Forward PF: Baseline {anReport.proposal.walkForwardBaselinePF} → Proposed{' '}
                    {anReport.proposal.walkForwardProposedPF}
                  </div>
                )}
              </div>
            )}

            {classicWeights && (
              <>
                <div className="sep" />
                <div className="row sb wrap" style={{ marginBottom: 6 }}>
                  <div style={{ fontWeight: 700, fontSize: 12.5 }}>
                    Classic 9-Factor Weights (L2 Ridge Calibration)
                  </div>
                  {anReport?.classicProposal && (
                    <span className={`b ${anReport.classicProposal.walkForwardPassed ? 'b-open' : 'b-watch'}`}>
                      {anReport.classicProposal.sufficientSample
                        ? anReport.classicProposal.walkForwardPassed
                          ? `OOS PF ${anReport.classicProposal.walkForwardBaselinePF} → ${anReport.classicProposal.walkForwardProposedPF}`
                          : 'Keep Baseline'
                        : `Sample ${anReport.classicProposal.sampleCount}`}
                    </span>
                  )}
                </div>
                <div className="grid g3" style={{ gap: 6, marginBottom: 10 }}>
                  <div className="tile"><div className="l">HTF</div><div className="v">{classicWeights.htf}</div></div>
                  <div className="tile"><div className="l">Trend</div><div className="v">{classicWeights.trend}</div></div>
                  <div className="tile"><div className="l">Setup</div><div className="v">{classicWeights.setup}</div></div>
                  <div className="tile"><div className="l">Momentum</div><div className="v">{classicWeights.mom}</div></div>
                  <div className="tile"><div className="l">SMC</div><div className="v">{classicWeights.smc}</div></div>
                  <div className="tile"><div className="l">Location</div><div className="v">{classicWeights.loc}</div></div>
                  <div className="tile"><div className="l">Order Flow</div><div className="v">{classicWeights.flow}</div></div>
                  <div className="tile"><div className="l">Derivatives</div><div className="v">{classicWeights.deriv}</div></div>
                  <div className="tile"><div className="l">Order Book</div><div className="v">{classicWeights.book}</div></div>
                </div>
              </>
            )}

            <div className="row wrap" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn sm pri"
                disabled={anLoading || !anReport?.proposal?.sufficientSample}
                onClick={() => handleApplyProposal(false)}
              >
                Apply Proposed Weights (Save Snapshot)
              </button>
              {anWeightsHist.length >= 2 && (
                <button
                  type="button"
                  className="btn sm red"
                  disabled={anLoading}
                  onClick={() => handleRollbackWeights()}
                >
                  <RotateCcw size={13} />
                  <span>Rollback to Previous Version</span>
                </button>
              )}
            </div>

            {anWeightsHist.length > 0 && (
              <>
                <div className="sep" />
                <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 6 }}>
                  Saved Weights History (Versioning & Rollback)
                </div>
                <div className="tblw">
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>Version</th>
                        <th>Status</th>
                        <th>Note</th>
                        <th>Date</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {anWeightsHist.slice(0, 8).map((snap) => (
                        <tr key={snap.id}>
                          <td className="num">v{snap.version}</td>
                          <td>
                            <span className={`b ${snap.isActive ? 'b-open' : 'b-watch'}`}>
                              {snap.isActive ? 'Active' : 'Previous'}
                            </span>
                          </td>
                          <td className="out">{snap.note}</td>
                          <td className="dim">{fmtDt(snap.createdAt)}</td>
                          <td>
                            {!snap.isActive && (
                              <button
                                type="button"
                                className="btn sm"
                                disabled={anLoading}
                                onClick={() => handleRollbackWeights(snap.version)}
                              >
                                Restore
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      ) : tab === 'live' ? (
        <div className="card cx-card-cyan">
          <div className="row sb wrap" style={{ marginBottom: 10 }}>
            <div className="row">
              <TrendingUp size={17} color="var(--cyan)" />
              <h3 style={{ margin: 0 }}>
                Live Signal Performance
                <span className="sub">Evaluated on 1m candles with conservative non-repainting fills</span>
              </h3>
            </div>
            {allSignals.some((t) => t.status === 'CLOSED') && (
              <div className="row" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => exportTrades(allSignals, 'live-signals', 'csv')}
                >
                  <Download size={12} />
                  <span>CSV</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => exportTrades(allSignals, 'live-signals', 'json')}
                >
                  <Download size={12} />
                  <span>JSON</span>
                </button>
              </div>
            )}
          </div>
          {renderStatsBlock(allSignals, '')}
          {renderTradesTable(allSignals)}
          <div className="row" style={{ marginTop: 12 }}>
            <button
              type="button"
              className="btn sm red"
              onClick={() => setConfirmClear(true)}
            >
              <Trash2 size={13} />
              <span>Clear History</span>
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="card cx-card-cyan">
            <div className="row" style={{ marginBottom: 10 }}>
              <FlaskConical size={17} color="var(--cyan)" />
              <h3 style={{ margin: 0 }}>
                Realistic Backtest + Walk-Forward Out-of-Sample
                <span className="sub">Next-bar open entry · historical funding · zero lookahead</span>
              </h3>
            </div>
            <div className="row wrap">
              <select
                className="cx-inline-ctrl"
                value={btSym}
                onChange={(e) => setBtSym(e.target.value)}
                style={{ minWidth: 130, maxWidth: 170 }}
              >
                {uni.map((s) => (
                  <option key={s} value={s}>
                    {shortSym(s)}/USDT
                  </option>
                ))}
              </select>
              <select
                className="cx-inline-ctrl"
                value={btDays}
                onChange={(e) => setBtDays(Number(e.target.value))}
                style={{ minWidth: 105, maxWidth: 135 }}
              >
                {[14, 30, 60, 90, 120].map((d) => (
                  <option key={d} value={d}>
                    {d} days
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn pri"
                disabled={btRunning}
                onClick={handleRunBt}
              >
                <BarChart3 size={14} />
                <span>{btRunning ? 'Testing…' : 'Run Backtest'}</span>
              </button>
            </div>

            <div className="tog" style={{ marginTop: 10 }}>
              <span>Smart Profit Shield (Peak profit lock + reversal candle exit)</span>
              <div
                className={`sw ${btSmartShield ? 'on' : ''}`}
                onClick={() => setBtSmartShield((v) => !v)}
              />
            </div>

            <div className="tog" style={{ marginTop: 8 }}>
              <span>Smart Take-Profit Before Targets (Partial/full close on momentum decay)</span>
              <div
                className={`sw ${btSmartTp ? 'on' : ''}`}
                onClick={() => setBtSmartTp((v) => !v)}
              />
            </div>

            {btRunning && (
              <div className="bar" style={{ marginTop: 10 }}>
                <i style={{ width: `${(btProg * 100).toFixed(0)}%`, background: 'var(--cyan)' }} />
              </div>
            )}

            <div className="hint" style={{ marginTop: 8 }}>
              Calibrated Assumptions: MARKET fills at next bar open with dynamic volatility slippage (base{' '}
              {(cfg.slip * 100).toFixed(3)}%) + symbol fees ({(cfg.takerFee * 100).toFixed(3)}%) + tiered leverage brackets + 8h
              historical funding settlement + BTC macro context +{' '}
              {cfg.allowReentry ? `re-entry after ${cfg.reentryCooldownBars} bars` : 're-entry paused'} +{' '}
              {btSmartShield || btSmartTp
                ? `${btSmartShield ? 'Smart Profit Shield' : ''}${btSmartShield && btSmartTp ? ' + ' : ''}${btSmartTp ? `Smart Take-Profit (${cfg.smartTakeProfitSensitivity === 'aggressive' ? 'Fast' : cfg.smartTakeProfitSensitivity === 'conservative' ? 'Conservative' : 'Balanced'}, partial ${cfg.smartTakeProfitPartialPct}%)` : ''}.`
                : 'breakeven stop shift after TP1 only.'}
            </div>
          </div>

          {btRes ? (
            <>
              {btRes.res.walkForward && (
                <div className={`card ${btRes.res.walkForward.degraded ? 'cx-card-gold' : 'cx-card-green'}`}>
                  <div className="row sb wrap" style={{ marginBottom: 8 }}>
                    <h3 style={{ margin: 0 }}>Out-of-Sample Validation (Walk-Forward 65% / 35%)</h3>
                    <span className={`b ${btRes.res.walkForward.degraded ? 'b-pend' : 'b-open'}`}>
                      {btRes.res.walkForward.degraded ? 'OOS Degradation' : 'OOS Stable'}
                    </span>
                  </div>
                  <div className="grid g2" style={{ gap: 8 }}>
                    <div className="tile">
                      <div className="l">In-Sample (65%)</div>
                      <div className="v" style={{ fontSize: 13.5 }}>
                        {btRes.res.walkForward.inSample.n} trades ·{' '}
                        {btRes.res.walkForward.inSample.n
                          ? `${btRes.res.walkForward.inSample.winRate.toFixed(0)}% win · ${btRes.res.walkForward.inSample.sumR >= 0 ? '+' : ''}${btRes.res.walkForward.inSample.sumR.toFixed(1)}R`
                          : '—'}
                      </div>
                    </div>
                    <div className="tile">
                      <div className="l">Out-of-Sample (35%)</div>
                      <div className="v" style={{ fontSize: 13.5 }}>
                        {btRes.res.walkForward.outOfSample.n} trades ·{' '}
                        {btRes.res.walkForward.outOfSample.n
                          ? `${btRes.res.walkForward.outOfSample.winRate.toFixed(0)}% win · ${btRes.res.walkForward.outOfSample.sumR >= 0 ? '+' : ''}${btRes.res.walkForward.outOfSample.sumR.toFixed(1)}R`
                          : '—'}
                      </div>
                    </div>
                  </div>
                  {Array.isArray(btRes.res.walkForward.folds) && btRes.res.walkForward.folds.length > 0 && (
                    <div className="grid g3" style={{ gap: 6, marginTop: 8 }}>
                      {btRes.res.walkForward.folds.map((f: any) => (
                        <div key={f.fold} className="tile">
                          <div className="l">
                            Fold #{f.fold} ({f.degraded ? 'Degraded' : 'Stable'})
                          </div>
                          <div className="v" style={{ fontSize: 12 }}>
                            {f.outOfSample.n} tr ·{' '}
                            {f.outOfSample.n
                              ? `${f.outOfSample.sumR >= 0 ? '+' : ''}${f.outOfSample.sumR.toFixed(1)}R`
                              : '—'}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className={btRes.res.walkForward.degraded ? 'warn' : 'hint'} style={{ marginTop: 8 }}>
                    {btRes.res.walkForward.note} · Split: {fmtDt(btRes.res.walkForward.splitTs)}
                  </div>
                </div>
              )}

              <div className="card cx-card-cyan">
                <div className="row sb wrap" style={{ marginBottom: 10 }}>
                  <h3 style={{ margin: 0 }}>
                    {shortSym(btRes.sym)} Results — {btRes.days} Days
                    <span className="sub">
                      {btRes.res.bars} candles · {btRes.res.evals} evals ·{' '}
                      {(btRes.res.ms / 1000).toFixed(1)}s
                    </span>
                  </h3>
                  {btRes.res.trades.length > 0 && (
                    <div className="row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => exportTrades(btRes.res.trades, `backtest-${btRes.sym}`, 'csv')}
                      >
                        <Download size={12} />
                        <span>CSV</span>
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => exportTrades(btRes.res.trades, `backtest-${btRes.sym}`, 'json')}
                      >
                        <Download size={12} />
                        <span>JSON</span>
                      </button>
                    </div>
                  )}
                </div>
                {renderStatsBlock(btRes.res.trades, '', btRes.res.stats)}
                {renderTradesTable(btRes.res.trades, true)}
              </div>
            </>
          ) : (
            <div className="card cx-card-purple empty">
              Select a symbol and lookback window, then run the backtest to inspect realistic
              execution including slippage, fees, historical funding, and Walk-Forward OOS validation.
            </div>
          )}
        </>
      )}

      <NeonModal
        open={confirmClear}
        onClose={() => setConfirmClear(false)}
        title="Confirm Signal History Reset"
        subtitle="Locally stored signal history will be permanently deleted"
        tone="red"
        icon={<AlertTriangle size={18} />}
        footer={
          <>
            <button type="button" className="btn sm" onClick={() => setConfirmClear(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn sm red"
              onClick={() => {
                engine.clearSignals();
                setConfirmClear(false);
                onToast('Signal history cleared', 'info');
              }}
            >
              <Trash2 size={13} />
              <span>Confirm Full Clear</span>
            </button>
          </>
        }
      >
        <div className="hint" style={{ lineHeight: 1.8 }}>
          Are you sure you want to clear all historical signals saved in this browser? This action
          cannot be undone once confirmed.
        </div>
      </NeonModal>
    </div>
  );
}
