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
import type {
  BotSettings,
  PaperPosition,
  PaperWallet,
  TradingMode,
  WorkerStatusRecord,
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
      onToast('تم النسخ ✔', 'info');
    } catch {
      onToast('تعذر النسخ إلى الحافظة', 'bad');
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
      onToast('لا توجد إشارات للتصدير بعد', 'bad');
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
    onToast('تم تصدير سجل الإشارات CSV ✔', 'info');
  };

  const exportSignalsJson = () => {
    if (!allSignals.length) {
      onToast('لا توجد إشارات للتصدير بعد', 'bad');
      return;
    }
    downloadJson(`cipherx-signals-${new Date().toISOString().slice(0, 10)}.json`, allSignals);
    onToast('تم تصدير سجل الإشارات JSON ✔', 'info');
  };

  const toggleLiquidityGate = () => {
    const nextGate = !cfg.liquidityRadarGate;
    engine.setSettings({ liquidityRadarGate: nextGate });
    onToast(
      nextGate
        ? 'تم تفعيل بوابة الدقة (رادار السيولة) في إصدار الإشارات ✔'
        : 'تم تحويل بوابة الدقة إلى وضع المراقبة الاستشاري',
      'info'
    );
  };

  const toggleMinTier = () => {
    const nextTier = cfg.minTier === 'STRONG' ? 'GOOD' : 'STRONG';
    engine.setSettings({ minTier: nextTier });
    onToast(`تم ضبط حد الإصدار على ${nextTier === 'STRONG' ? 'STRONG فقط' : 'GOOD+'} ✔`, 'info');
  };

  const renderSignalCard = (s: TrackedSignal) => {
    const r = engine.rec(s.sym);
    const price = r.price;
    const L = s.dir > 0;
    const P = (p: number) => fmtP(p, s.tick);
    const meta = r.meta || {};
    const open = s.status === 'OPEN';
    const ur = open ? unrealizedR(s, price) : null;
    const activePaper = openPositions.find((p) => p.symbol === s.sym);
    const liveFlow = r.report?.orderFlow || s.evalSnapshot?.orderFlow;
    const ee = s.earlyEntry || s.evalSnapshot?.earlyEntry || null;
    const isEarlyEntry = ee?.entryKind === 'EARLY_ENTRY';
    const eeStatusAr =
      ee?.entryStatus === 'EARLY'
        ? 'دخول مبكر'
        : ee?.entryStatus === 'WAIT_RETEST'
          ? 'انتظار إعادة اختبار'
          : ee?.entryStatus === 'CANCELLED'
            ? 'ملغى (تمت المطاردة)'
            : 'مؤكد';

    const rows: { k: string; n: string; p: number; extra?: string; r?: number; pct?: number; hit?: boolean }[] = [
      { k: 'sl', n: 'الوقف', p: s.stopCur, extra: s.stopCur !== s.stop ? '(متحرك)' : '' },
      { k: 'entry', n: 'الدخول', p: s.entry },
    ];
    s.tps.forEach((t, k) =>
      rows.push({ k: 'tp', hit: t.hit, n: `TP${k + 1}`, p: t.p, r: s.rr[k], pct: t.pct })
    );
    if (isN(price)) rows.push({ k: 'now', n: 'الآن', p: price });
    rows.sort((a, b) => b.p - a.p);

    const effEquity = wallet?.balanceUsdt ?? cfg.equity;
    const sz = sizePosition({
      entry: s.entry,
      stop: s.stop,
      equity: effEquity,
      riskPct: cfg.riskPct,
      maxLev: cfg.maxLev,
      mmr: cfg.mmr,
      takerFee: cfg.takerFee,
      minSafetyPct: cfg.minLiqSafetyPct,
      step: meta.step,
      minQty: meta.minQty,
      minNotional: meta.minNotional,
      long: L,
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
                  {eeStatusAr}
                </span>
              )}
            </div>
            <div className="hint">
              {fmtAgo(s.t0)} · {s.tfs.trigger}/{s.tfs.setup}/{s.tfs.trend} · {s.aligned} عوامل متوافقة · نظام{' '}
              {REG_MAP[s.regime] || s.regime}
            </div>
          </div>
          <div style={{ textAlign: 'left' }}>
            <span className={`b ${open ? 'b-open' : 'b-pend'}`}>
              {open ? 'مفتوحة' : 'بانتظار التنفيذ'}
            </span>
            {open && isN(ur) && (
              <>
                <div className={`num ${clsPnL(ur)}`} style={{ fontSize: 15, marginTop: 4 }}>
                  {ur! >= 0 ? '+' : ''}
                  {ur!.toFixed(2)}R
                </div>
                <div className="hint" style={{ fontSize: 10.5 }}>
                  قبل الرسوم {ur! + s.feeR >= 0 ? '+' : ''}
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
                    {s.type === 'MARKET' ? 'سوقي الآن' : 'Limit'}
                  </span>
                )}
                <span className="r">{rrTxt}</span>
              </div>
            );
          })}
        </div>

        {s.status === 'PENDING' && isN(price) && s.entry > 0 && (
          <div className="hint">
            السعر الحالي {P(price)} · يبعد {((100 * Math.abs(price - s.entry)) / s.entry).toFixed(2)}% عن
            أمر الدخول · ينتهي خلال {nowMs > 0 ? fmtCountdown(s.expireAt - nowMs) : '—'}
          </div>
        )}

        <div className="hint">
          الوقف خلف <b>{s.stopRef}</b> · {s.riskATR.toFixed(2)}×ATR · منطقة القيمة {P(s.zone.lo)} –{' '}
          {P(s.zone.hi)} ({s.zone.labels.slice(0, 3).join(' + ')})
          {liveFlow && (
            <>
              {' '}
              · تدفق السيولة:{' '}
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
                  ? 'مؤكد'
                  : liveFlow.verdict === 'ABSORPTION'
                    ? 'امتصاص'
                    : liveFlow.verdict === 'COUNTER_FLOW'
                      ? 'معاكس'
                      : liveFlow.verdict === 'ILLIQUID'
                        ? 'سيولة ضعيفة'
                        : 'متوازن'}
              </span>
            </>
          )}
          {s.meta?.smartTpPartialDone && (
            <span className="pos"> · جني ذكي جزئي (+{Number(s.meta.smartTpPartialR || 0).toFixed(2)}R)</span>
          )}
        </div>

        {ee && (
          <div className="tile" style={{ marginTop: 8, padding: '8px 10px' }}>
            <div className="row sb wrap" style={{ gap: 6 }}>
              <span className="hint" style={{ color: 'var(--cyan)', fontWeight: 700 }}>
                {isEarlyEntry ? 'سبب الاقتناص المبكر:' : 'جودة توقيت الدخول:'} {ee.earlyReason}
              </span>
              <span className="num hint">
                تحرك {ee.distanceMovedPct.toFixed(2)}% · متبقي {ee.remainingRR1.toFixed(2)}R
              </span>
            </div>
            {(ee.confirmFactors.length > 0 || ee.missingConfirmations.length > 0) && (
              <div className="row wrap" style={{ gap: 4, marginTop: 6 }}>
                {ee.confirmFactors.slice(0, 4).map((f, idx) => (
                  <span key={`cf-${idx}`} className="b b-open" style={{ fontSize: 10 }}>
                    ✔ {f}
                  </span>
                ))}
                {ee.missingConfirmations.slice(0, 3).map((m, idx) => (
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
              ? 'لماذا السعر الحالي هو سعر الدخول؟'
              : 'لماذا الدخول عند هذا السعر وليس الحالي؟'}
          </summary>
          <div>
            {s.checks.map((c, idx) => (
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
          <summary>أسباب الإشارة ({s.reasons.length})</summary>
          <div>
            {s.reasons.map((x, idx) => (
              <div key={idx} className="part">
                <div className="ph">
                  <b>{x.label}</b>
                  <span className={`num ${x.raw > 0 ? 'pos' : 'neg'}`}>
                    {x.raw >= 0 ? '+' : ''}
                    {x.raw.toFixed(2)}
                  </span>
                </div>
                <div className="pd">{x.detail}</div>
              </div>
            ))}
            {(s.against || []).map((x, idx) => (
              <div key={`ag-${idx}`} className="part">
                <div className="ph">
                  <b className="neg">ضد الإشارة: {x.label}</b>
                </div>
                <div className="pd">{x.detail}</div>
              </div>
            ))}
            {(s.gates || []).map((g, idx) => (
              <div key={`gt-${idx}`} className="warn">
                {g}
              </div>
            ))}
            {(s.warnings || []).map((w, idx) => (
              <div key={`wn-${idx}`} className="warn">
                ⚠ {w}
              </div>
            ))}
          </div>
        </details>

        <details>
          <summary>
            حجم المركز والرافعة (رصيد {effEquity.toFixed(0)}$ · مخاطرة {cfg.riskPct}%)
          </summary>
          {sz.ok ? (
            <div>
              <div className="grid g2" style={{ gap: 6, marginTop: 6 }}>
                <div className="tile">
                  <div className="l">الكمية</div>
                  <div className="v">{sz.qty}</div>
                </div>
                <div className="tile">
                  <div className="l">الرافعة المقترحة</div>
                  <div className="v">{sz.lev}x</div>
                </div>
                <div className="tile">
                  <div className="l">قيمة المركز</div>
                  <div className="v">{sz.notional.toFixed(1)}$</div>
                </div>
                <div className="tile">
                  <div className="l">الهامش</div>
                  <div className="v">{sz.margin.toFixed(1)}$</div>
                </div>
                <div className="tile">
                  <div className="l">المخاطرة الفعلية</div>
                  <div className="v neg">
                    {sz.effRiskUsd.toFixed(2)}$ ({sz.effRiskPct.toFixed(2)}%)
                  </div>
                </div>
                <div className="tile">
                  <div className="l">سعر التصفية (هامش أمان {sz.safetyBufferPct.toFixed(0)}%)</div>
                  <div className="v">{P(sz.liq)}</div>
                </div>
              </div>
              <div className="hint" style={{ marginTop: 6 }}>
                أقصى رافعة آمنة لهذا الوقف: {sz.safeMax}x (الوقف يسبق التصفية دائماً بهامش أمان محمي).{' '}
                {sz.note}
              </div>
            </div>
          ) : (
            <div className="warn">{sz.note || 'تعذر الحساب'}</div>
          )}
        </details>

        <div className="row wrap" style={{ marginTop: 12 }}>
          {tradingMode === 'LIVE' && onExecuteLive ? (
            <button
              type="button"
              className="btn sm red"
              disabled={executingId === s.id}
              onClick={() => setConfirmLiveSigId(s.id)}
            >
              <PlayCircle size={13} />
              <span>تنفيذ حقيقي (LIVE)</span>
            </button>
          ) : activePaper ? (
            <button type="button" className="btn sm pri" onClick={() => onOpenWallet?.()}>
              <Wallet size={13} />
              <span>
                {activePaper.status === 'OPEN' ? 'مفتوحة في المحفظة' : 'أمر معلق بالمحفظة'}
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
              <span>{executingId === s.id ? 'جارٍ التنفيذ…' : 'تنفيذ تجريبي'}</span>
            </button>
          )}
          <button type="button" className="btn sm" onClick={() => onOpenChart(s.sym)}>
            فتح التحليل
          </button>
          <button type="button" className="btn sm" onClick={() => copyText(engine.signalText(s))}>
            نسخ الخطة
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() =>
              engine
                .telegram(engine.signalText(s))
                .then((res) =>
                  onToast(
                    res.ok ? 'أُرسلت إلى تيليجرام ✔' : `تعذر الإرسال: ${res.err || ''}`,
                    res.ok ? 'info' : 'bad'
                  )
                )
            }
          >
            إرسال تيليجرام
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
                تأكيد الإغلاق
              </button>
              <button type="button" className="btn sm" onClick={() => setConfirmCloseId(null)}>
                تراجع
              </button>
            </div>
          ) : (
            <button type="button" className="btn sm red" onClick={() => setConfirmCloseId(s.id)}>
              {open ? 'إغلاق يدوي' : 'إلغاء'}
            </button>
          )}
        </div>
      </div>
    );
  };

  const engineRunning =
    scan.phase === 'ready' || scan.busy || workerState?.workerStatus === 'RUNNING';

  return (
    <div>
      {/* 1. 4 Neon Mini-Cards Strip */}
      <div className="cx-mini-strip">
        <button
          type="button"
          className="cx-mini-card"
          onClick={() => onOpenSettings?.()}
          title="الإعدادات والأطر الزمنية"
        >
          <span className="cx-mini-icon">
            <Zap size={18} color="#ffb300" />
          </span>
          <span className="cx-mini-body">
            <div className="cx-mini-top">
              {cfg.mode === 'early' ? 'مبكر' : MODES[cfg.mode]?.label || cfg.mode}
            </div>
            <div className="cx-mini-sub num">{tfs.trigger}</div>
          </span>
        </button>

        <button
          type="button"
          className="cx-mini-card"
          onClick={() => onToggleAutoMode?.()}
          title="تبديل التشغيل الآلي / اليدوي"
        >
          <span className="cx-mini-icon">
            <Bot size={18} color="#00e5ff" />
          </span>
          <span className="cx-mini-body">
            <div className="cx-mini-top">{isAuto ? 'آلي' : 'يدوي'}</div>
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
          title="عرض جميع العملات في السوق"
        >
          <span className="cx-mini-icon">
            <Coins size={18} color="#ffd700" />
          </span>
          <span className="cx-mini-body">
            <div className="cx-mini-top num">{S.universe.length}</div>
            <div className="cx-mini-sub" style={{ color: '#e2efff' }}>
              عملة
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

      {/* 2. Hero Bento: 2x2 KPI Grid (Right in RTL) + Live Neon Green Radar (Left in RTL) */}
      <div className="cx-hero-bento">
        <div className="cx-kpi-bento">
          <div className="cx-kpi-box cx-card-cyan">
            <div className="cx-kpi-head">
              <Target size={16} color="#00e5ff" />
              <span>عملات تحت المسح</span>
            </div>
            <div className="cx-kpi-val" style={{ color: '#ffffff' }}>
              {S.universe.length}
            </div>
          </div>

          <div className="cx-kpi-box cx-card-cyan">
            <div className="cx-kpi-head">
              <Activity size={16} color="#00ff88" />
              <span>إشارات نشطة</span>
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
              <span style={{ color: '#ffd700' }}>أفضل مرشح</span>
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
              <span>المسح القادم بعد</span>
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
          <div className="cx-radar" aria-label="رادار المسح الحي">
            <div className="cx-radar-ring" style={{ inset: '14%' }} />
            <div className="cx-radar-ring" style={{ inset: '30%' }} />
            <div className="cx-radar-ring" style={{ inset: '46%' }} />
            <div className="cx-radar-sweep" />
            <div className="cx-radar-core" />
          </div>
          <div className="cx-radar-status">
            <span className={`dot ${engineRunning ? 'ok' : 'warn'}`} />
            <span>
              {scan.busy ? 'جارٍ المسح…' : engineRunning ? 'المحرك يعمل' : 'في الانتظار'}
            </span>
          </div>
        </div>
      </div>

      {/* 3. BTC Trend Sparkline Card */}
      <div
        className="cx-btc-card cx-card-cyan"
        onClick={() => onOpenChart('BTCUSDT')}
        style={{ cursor: 'pointer' }}
        title="انقر لفتح تحليل BTCUSDT"
      >
        <div className="cx-btc-badge">₿</div>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14, color: '#f3f8ff', whiteSpace: 'nowrap' }}>
            BTC {btcUp ? 'صاعد' : 'هابط'}{' '}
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
              جارٍ تحميل بيانات BTC…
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
          title="تبديل بوابة دقة السيولة"
        >
          <ShieldCheck size={18} color={cfg.liquidityRadarGate ? '#00ff88' : '#8aa8cc'} />
          <span style={{ flex: 1 }}>
            <div style={{ fontSize: 11, color: '#dce9fa' }}>بوابة الدقة</div>
            <div
              style={{
                fontSize: 12.5,
                fontWeight: 700,
                color: cfg.liquidityRadarGate ? '#00ff88' : '#ff8c00',
              }}
            >
              {cfg.liquidityRadarGate ? 'مفعّلة' : 'استشاري'}
            </div>
          </span>
        </button>

        <button
          type="button"
          className="cx-gate-tile"
          onClick={toggleMinTier}
          title="تبديل حد الإصدار"
        >
          <Star size={18} color="#ffd700" />
          <span style={{ flex: 1 }}>
            <div style={{ fontSize: 11, color: '#dce9fa' }}>حد الإصدار</div>
            <div className="num" style={{ fontSize: 12.5, fontWeight: 700, color: '#ffd700' }}>
              {cfg.minTier === 'STRONG' ? 'STRONG' : 'GOOD+'}
            </div>
          </span>
        </button>

        <button
          type="button"
          className="cx-gate-tile"
          onClick={() => onOpenSettings?.()}
          title="إطار المسح"
        >
          <Clock size={18} color="#00e5ff" />
          <span style={{ flex: 1 }}>
            <div style={{ fontSize: 11, color: '#dce9fa' }}>الإطار</div>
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
            style={{ flex: 1, textAlign: 'right', display: 'flex', alignItems: 'center', gap: 8 }}
          >
            <RefreshCw size={16} />
            <span>
              <div style={{ fontSize: 13.5, fontWeight: 700 }}>
                {scan.busy ? 'جارٍ المسح…' : 'فحص الآن'}
              </div>
              <div className="num" style={{ fontSize: 10.5, opacity: 0.9 }}>
                {allSignals.length} إشارات محفوظة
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
              title="تصدير CSV"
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
              title="تصدير JSON"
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
          <span style={{ textAlign: 'right' }}>
            <div style={{ fontSize: 12, opacity: 0.92 }}>التشغيل</div>
            <div style={{ fontSize: 13.5, fontWeight: 800 }}>
              {isAuto ? 'آلي AUTO' : 'يدوي MANUAL'}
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
                ['all', 'الكل'],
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
              لا توجد إشارات مطابقة للفلتر الحالي ({nLive} إشارات نشطة مخفية)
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
                عرض جميع الإشارات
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
              لا توجد إشارات نشطة الآن
            </div>
            <div className="hint" style={{ color: '#c6d6f0' }}>
              المحرك يمسح {S.universe.length} عقداً عند إغلاق كل شمعة {tfs.trigger} ولا يُصدر إشارة
              إلا إذا اجتمع: درجة ≥ {cfg.minScore} و 4 عوامل متوافقة.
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
            <span>آخر الإشارات المغلقة</span>
          </h3>
          {done.length > 0 ? (
            <div className="tblw">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>الرمز</th>
                    <th>الدخول</th>
                    <th>الخروج</th>
                    <th>النتيجة</th>
                    <th>السبب</th>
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
              لا توجد إشارات مغلقة في السجل حتى الآن.
            </div>
          )}
        </div>

        <div className="card cx-card-purple" style={{ marginBottom: 0 }}>
          <h3>
            <Lightbulb size={16} color="#ffd700" />
            <span>ملاحظات المحرك</span>
          </h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12.5 }}>
            <div className="row" style={{ gap: 8 }}>
              <CheckCircle2 size={15} color="#00ff88" style={{ flexShrink: 0 }} />
              <span style={{ color: nLive === 0 ? '#00ff88' : '#eef6ff', fontWeight: 700 }}>
                {nLive === 0 ? 'لا توجد إشارات نشطة الآن' : `${nLive} إشارات نشطة قيد المتابعة`}
              </span>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <CheckCircle2 size={15} color="#00ff88" style={{ flexShrink: 0 }} />
              <span>
                يمسح المحرك {S.universe.length} عقداً عند إغلاق كل شمعة {tfs.trigger}
              </span>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <CheckCircle2 size={15} color="#00ff88" style={{ flexShrink: 0 }} />
              <span>درجة الجودة المطلوبة ≥ {cfg.minScore}</span>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <CheckCircle2 size={15} color="#00ff88" style={{ flexShrink: 0 }} />
              <span>4 عوامل متوافقة على الأقل</span>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <CheckCircle2 size={15} color="#00ff88" style={{ flexShrink: 0 }} />
              <span>منطقة دخول مبررة + عائد/مخاطرة ≥ 1.0</span>
            </div>
          </div>
        </div>
      </div>

      {/* Watchlist Candidates */}
      <div className="card cx-card-cyan">
        <h3>
          <Target size={16} color="#00e5ff" />
          <span>مرشحون قيد المراقبة</span>
          <span className="sub">درجة ≥ {cfg.watchScore} · ليست إشارات بعد</span>
        </h3>
        {cands.length ? (
          <div className="candl">
            {cands.map((r) => {
              const R = r.report!;
              const P = R.plan;
              const why =
                P && P.ok
                  ? `منطقة ${fmtP(P.zone!.lo, r.meta.tick)}–${fmtP(P.zone!.hi, r.meta.tick)} · ${
                      P.type === 'LIMIT'
                        ? `Limit عند ${fmtP(P.entry, r.meta.tick)}`
                        : 'دخول سوقي'
                    }${R.tier === 'WATCH' ? ' · الدرجة دون حد الإصدار' : ''}`
                  : P
                    ? P.why || 'لا خطة'
                    : 'لا خطة';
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
                          ? 'سيولة مؤكدة'
                          : R.orderFlow.verdict === 'ABSORPTION'
                            ? 'امتصاص'
                            : R.orderFlow.verdict === 'COUNTER_FLOW'
                              ? 'تدفق معاكس'
                              : 'سيولة ضعيفة'}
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
            لا مرشحين الآن — السوق بلا التقاء كافٍ.
          </div>
        )}
      </div>

      <div className="hint" style={{ textAlign: 'center', margin: '8px 0' }}>
        إشارات تحليلية وتداول تجريبي افتراضي (PAPER) بدون أموال حقيقية — وفي وضع (LIVE) تُنفّذ الأوامر
        فعلياً على المنصة المربوطة؛ راجع صفحة «الأداء» قبل أي تداول حقيقي.
      </div>

      {/* LIVE Signal Execution Confirmation Modal */}
      {(() => {
        const targetSig = confirmLiveSigId ? live.find((x) => x.id === confirmLiveSigId) || null : null;
        return (
          <NeonModal
            open={Boolean(targetSig)}
            onClose={() => setConfirmLiveSigId(null)}
            title="تأكيد إرسال أمر تداول حقيقي (LIVE)"
            subtitle={targetSig ? `${shortSym(targetSig.sym)} · ${targetSig.dir > 0 ? 'LONG' : 'SHORT'}` : ''}
            icon={<ShieldAlert size={19} />}
            tone="red"
            maxWidth={440}
            footer={
              targetSig && (
                <>
                  <button type="button" className="btn" onClick={() => setConfirmLiveSigId(null)}>
                    إلغاء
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
                    <span>{executingId === targetSig.id ? 'جارٍ الإرسال للمنصة…' : 'تأكيد تنفيذ LIVE الآن'}</span>
                  </button>
                </>
              )
            }
          >
            {targetSig && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div className="card cx-card-red" style={{ marginBottom: 0, padding: 12 }}>
                  <div className="hint" style={{ color: '#ffd5de' }}>
                    سيتم إرسال أمر حقيقي فعلي إلى المنصة المربوطة بحسابك مع وقف خسارة محمي عند{' '}
                    <strong className="num">{fmtP(targetSig.stopCur || targetSig.stop, targetSig.tick)}</strong>.
                  </div>
                </div>
                <div className="grid g2" style={{ gap: 8 }}>
                  <div className="tile">
                    <div className="l">الدخول</div>
                    <div className="v num">{fmtP(targetSig.entry, targetSig.tick)}</div>
                  </div>
                  <div className="tile">
                    <div className="l">الدرجة</div>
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
