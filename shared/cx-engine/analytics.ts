/* ============================================================
   CIPHER X PRO — ENGINE E : محرك التحليل التطوري والتعلم الكمي الذكي
   Empirical-Bayes Shrinkage + L2 Ridge Weight Optimization (Early & Classic)
   + Walk-Forward OOS Validation + Drift/Drawdown Adaptive Intelligence
   + Strict PAPER vs LIVE Telemetry Partitioning
   ============================================================ */
import { DEFAULT_EARLY_WEIGHTS, normalizeEarlyWeights } from './early-entry';
import type {
  AdaptiveIntelligenceProfile,
  ClassicFactorWeights,
  EarlyEntryWeights,
  EmpiricalEdgeBucket,
  PerformanceBucketStats,
  SignalEvaluation,
  SignalTelemetryRecord,
  StrategyPerformanceReport,
  TradingMode,
  WeightTuningProposal,
} from './types';

export const MIN_TUNING_SAMPLES = 15;

export const DEFAULT_CLASSIC_WEIGHTS: ClassicFactorWeights = {
  htf: 10,
  trend: 18,
  setup: 14,
  mom: 10,
  smc: 20,
  loc: 10,
  flow: 14,
  deriv: 14,
  book: 4,
};

export const CLASSIC_WEIGHT_KEYS: (keyof ClassicFactorWeights)[] = [
  'htf',
  'trend',
  'setup',
  'mom',
  'smc',
  'loc',
  'flow',
  'deriv',
  'book',
];

export function normalizeClassicWeights(
  w?: Partial<ClassicFactorWeights> | null
): ClassicFactorWeights {
  const out: ClassicFactorWeights = {
    htf: Math.max(4, Math.min(20, Number(w?.htf ?? DEFAULT_CLASSIC_WEIGHTS.htf))),
    trend: Math.max(8, Math.min(30, Number(w?.trend ?? DEFAULT_CLASSIC_WEIGHTS.trend))),
    setup: Math.max(6, Math.min(24, Number(w?.setup ?? DEFAULT_CLASSIC_WEIGHTS.setup))),
    mom: Math.max(4, Math.min(18, Number(w?.mom ?? DEFAULT_CLASSIC_WEIGHTS.mom))),
    smc: Math.max(8, Math.min(32, Number(w?.smc ?? DEFAULT_CLASSIC_WEIGHTS.smc))),
    loc: Math.max(4, Math.min(18, Number(w?.loc ?? DEFAULT_CLASSIC_WEIGHTS.loc))),
    flow: Math.max(5, Math.min(24, Number(w?.flow ?? DEFAULT_CLASSIC_WEIGHTS.flow))),
    deriv: Math.max(5, Math.min(24, Number(w?.deriv ?? DEFAULT_CLASSIC_WEIGHTS.deriv))),
    book: Math.max(1, Math.min(10, Number(w?.book ?? DEFAULT_CLASSIC_WEIGHTS.book))),
  };
  const baseSum = 114;
  const curSum =
    out.htf +
    out.trend +
    out.setup +
    out.mom +
    out.smc +
    out.loc +
    out.flow +
    out.deriv +
    out.book;
  if (Math.abs(curSum - baseSum) < 0.05) return out;
  const scale = baseSum / curSum;
  for (const k of CLASSIC_WEIGHT_KEYS) {
    out[k] = +(out[k] * scale).toFixed(2);
  }
  return out;
}

export function resolveTelemetryMode(r: SignalTelemetryRecord): TradingMode {
  const metaMode = r.scoreBreakdown?.__meta?.tradingMode;
  if (r.tradingMode === 'LIVE' || metaMode === 'LIVE') return 'LIVE';
  if (r.positionId && String(r.positionId).startsWith('lpos-')) return 'LIVE';
  return 'PAPER';
}

function wilsonLowerBound(wins: number, n: number, z = 1.96): number {
  if (n <= 0) return 0;
  const p = wins / n;
  const denom = 1 + (z * z) / n;
  const center = p + (z * z) / (2 * n);
  const rad = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return Math.max(0, ((center - rad) / denom) * 100);
}

/**
 * Empirical-Bayes Beta-Binomial & Normal-Gamma Shrinkage Estimator.
 * Prevents overfitting when n is small by shrinking towards neutral prior
 * (winRate = 50%, expectancyR = 0) proportional to pseudo-count M.
 */
export function computeEmpiricalEdge(
  key: string,
  items: SignalTelemetryRecord[],
  priorWeight = 8
): EmpiricalEdgeBucket {
  const closed = items.filter((r) => r.takenByUserOrAuto && typeof r.netR === 'number');
  let effN = 0;
  let effWins = 0;
  let effSumR = 0;
  let rawWins = 0;

  for (const r of closed) {
    const modeW = resolveTelemetryMode(r) === 'LIVE' ? 1.5 : 1.0;
    const netR = r.netR ?? 0;
    effN += modeW;
    if (netR > 0) {
      effWins += modeW;
      rawWins += 1;
    }
    // Winsorize extreme R outliers [-3, +5] for stable edge inference
    effSumR += Math.max(-3, Math.min(5, netR)) * modeW;
  }

  const posteriorWinRate = ((effWins + priorWeight * 0.5) / (effN + priorWeight)) * 100;
  const posteriorExpectancyR = effSumR / (effN + priorWeight);
  const wilsonL = wilsonLowerBound(rawWins, closed.length);

  // Bounded score offset [-3, +3] scaled by shrinkage confidence
  let scoreOffset = 0;
  if (closed.length >= 4) {
    const rawOffset = posteriorExpectancyR * 6 + ((posteriorWinRate - 50) / 100) * 4;
    scoreOffset = Math.max(-3, Math.min(3, Math.round(rawOffset * 10) / 10));
  }

  return {
    key,
    n: closed.length,
    wins: rawWins,
    posteriorWinRate: +posteriorWinRate.toFixed(1),
    posteriorExpectancyR: +posteriorExpectancyR.toFixed(3),
    wilsonLower95: +wilsonL.toFixed(1),
    scoreOffset,
  };
}

function computeBucketStats(
  key: string,
  label: string,
  items: SignalTelemetryRecord[]
): PerformanceBucketStats {
  const closed = items.filter((x) => x.takenByUserOrAuto && typeof x.netR === 'number');
  const wins = closed.filter((x) => (x.netR ?? 0) > 0);
  const losses = closed.filter((x) => (x.netR ?? 0) <= 0);
  const grossWin = wins.reduce((s, x) => s + Math.max(0, x.netR ?? 0), 0);
  const grossLoss = losses.reduce((s, x) => s + Math.abs(Math.min(0, x.netR ?? 0)), 0);
  const winRate = closed.length > 0 ? (wins.length / closed.length) * 100 : 0;
  const profitFactor =
    grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Math.min(9.99, grossWin + 1) : 0;
  const avgWinR = wins.length > 0 ? grossWin / wins.length : 0;
  const avgLossR = losses.length > 0 ? grossLoss / losses.length : 0;
  const wr = closed.length > 0 ? wins.length / closed.length : 0;
  const expectancyR = wr * avgWinR - (1 - wr) * avgLossR;
  const avgNetR = closed.length > 0 ? closed.reduce((s, x) => s + (x.netR ?? 0), 0) / closed.length : 0;
  const totalPnlUsdt = closed.reduce((s, x) => s + (x.netPnlUsdt ?? 0), 0);
  const avgDistanceMovedPct =
    items.length > 0 ? items.reduce((s, x) => s + (x.distanceMovedPct || 0), 0) / items.length : 0;
  const lateCount = items.filter((x) => x.wasLateEntry || (x.distanceMovedPct || 0) >= 2.0).length;
  const lateEntryRate = items.length > 0 ? (lateCount / items.length) * 100 : 0;

  return {
    key,
    label,
    count: items.length,
    closedCount: closed.length,
    wins: wins.length,
    losses: losses.length,
    winRate: +winRate.toFixed(1),
    profitFactor: +profitFactor.toFixed(2),
    expectancyR: +expectancyR.toFixed(3),
    avgNetR: +avgNetR.toFixed(3),
    totalPnlUsdt: +totalPnlUsdt.toFixed(2),
    avgDistanceMovedPct: +avgDistanceMovedPct.toFixed(2),
    lateEntryRate: +lateEntryRate.toFixed(1),
  };
}

function calcMaxDrawdownPct(closed: SignalTelemetryRecord[]): number {
  if (!closed.length) return 0;
  const ordered = [...closed].sort(
    (a, b) => new Date(a.closedAt || a.createdAt).getTime() - new Date(b.closedAt || b.createdAt).getTime()
  );
  let eq = 100;
  let peak = 100;
  let maxDd = 0;
  for (const t of ordered) {
    const stepPct = typeof t.netR === 'number' ? t.netR * 1.0 : 0;
    eq += stepPct;
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
  }
  return +maxDd.toFixed(2);
}

const COMP_MAX: Record<keyof EarlyEntryWeights, number> = {
  zoneQuality: 20,
  structureShift: 20,
  momentumVolume: 20,
  liquidityConfirm: 15,
  mtfAlignment: 15,
  stopRrQuality: 10,
};

function rescoreEarlyWithWeights(
  rec: SignalTelemetryRecord,
  weights: EarlyEntryWeights
): number {
  const bd = rec.scoreBreakdown || {};
  let sum = 0;
  (Object.keys(COMP_MAX) as (keyof EarlyEntryWeights)[]).forEach((k) => {
    const curVal = Number(bd[k] ?? 0);
    const maxCur = COMP_MAX[k];
    const ratio = maxCur > 0 ? Math.max(0, Math.min(1, curVal / maxCur)) : 0.5;
    sum += ratio * weights[k];
  });
  return sum;
}

function extractClassicFeatureRatio(
  rec: SignalTelemetryRecord,
  key: keyof ClassicFactorWeights
): number | null {
  const bd = rec.scoreBreakdown;
  if (!bd) return null;
  const nested = bd.classicParts || bd;
  const v = nested?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : null;
}

function rescoreClassicWithWeights(
  rec: SignalTelemetryRecord,
  weights: ClassicFactorWeights
): number {
  let num = 0;
  let den = 0;
  for (const k of CLASSIC_WEIGHT_KEYS) {
    const ratio = extractClassicFeatureRatio(rec, k);
    if (ratio == null) continue;
    num += ratio * weights[k];
    den += weights[k];
  }
  return den > 0 ? (num / den) * 100 : rec.score;
}

export function evaluateWeightTuningProposal(
  records: SignalTelemetryRecord[],
  currentWeights?: Partial<EarlyEntryWeights> | null,
  minSamples = MIN_TUNING_SAMPLES
): WeightTuningProposal {
  const cur = normalizeEarlyWeights(currentWeights || DEFAULT_EARLY_WEIGHTS);
  const earlyClosed = records
    .filter(
      (r) =>
        r.takenByUserOrAuto &&
        typeof r.netR === 'number' &&
        r.scoreBreakdown &&
        (typeof r.scoreBreakdown.zoneQuality === 'number' ||
          typeof r.scoreBreakdown.structureShift === 'number')
    )
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

  const sufficientSample = earlyClosed.length >= minSamples;
  const baseId = `prop-${Date.now().toString(36)}`;

  if (!sufficientSample) {
    return {
      id: baseId,
      createdAt: new Date().toISOString(),
      sampleCount: earlyClosed.length,
      minSampleRequired: minSamples,
      sufficientSample: false,
      currentWeights: cur,
      proposedWeights: cur,
      reasons: [
        `العينة الحالية (${earlyClosed.length}) أقل من الحد الأدنى المطلوب (${minSamples}) لتجنب Overfitting.`,
      ],
      expectedImprovementNote: 'استمر في تشغيل الإشارات لجمع بيانات كافية قبل اقتراح أي تعديل أوزان.',
      status: 'PENDING',
    };
  }

  // Time-ordered 60% train / 40% walk-forward holdout
  const splitIdx = Math.max(8, Math.floor(earlyClosed.length * 0.6));
  const train = earlyClosed.slice(0, splitIdx);
  const holdout = earlyClosed.slice(splitIdx);

  const draft: EarlyEntryWeights = { ...cur };
  const reasons: string[] = [];

  const labels: Record<keyof EarlyEntryWeights, string> = {
    zoneQuality: 'جودة المنطقة (OB/FVG)',
    structureShift: 'تحول الهيكل (CHoCH/BOS)',
    momentumVolume: 'الزخم والحجم',
    liquidityConfirm: 'رادار السيولة والأوامر',
    mtfAlignment: 'توافق الأطر و BTC',
    stopRrQuality: 'جودة الوقف والعائد',
  };

  // L2-Regularized Ridge Gradient Step on Expectancy R
  const lambda = 0.35;
  const eta = 3.2;
  (Object.keys(COMP_MAX) as (keyof EarlyEntryWeights)[]).forEach((k) => {
    let weightedSum = 0;
    let wCount = 0;
    const xs: number[] = [];
    const ys: number[] = [];

    for (const r of train) {
      const x = Math.max(0, Math.min(1, Number(r.scoreBreakdown?.[k] ?? 0) / COMP_MAX[k]));
      const y = Math.max(-2.5, Math.min(3.5, r.netR ?? 0));
      const modeW = resolveTelemetryMode(r) === 'LIVE' ? 1.4 : 1.0;
      xs.push(x);
      ys.push(y);
      weightedSum += x * modeW;
      wCount += modeW;
    }

    const xMean = wCount > 0 ? weightedSum / wCount : 0.5;
    const yMean = ys.length > 0 ? ys.reduce((a, b) => a + b, 0) / ys.length : 0;

    let cov = 0;
    let varX = 0;
    for (let idx = 0; idx < xs.length; idx++) {
      const dx = xs[idx] - xMean;
      cov += dx * (ys[idx] - yMean);
      varX += dx * dx;
    }

    // Regularized ridge slope shrunk toward zero
    const slope = cov / (varX + lambda * xs.length);
    const priorAnchor = (cur[k] - DEFAULT_EARLY_WEIGHTS[k]) * 0.12;
    const rawDelta = Math.max(-3.0, Math.min(3.0, eta * slope - priorAnchor));

    if (Math.abs(rawDelta) >= 0.45) {
      const nextVal = Math.max(4, Math.min(32, +(cur[k] + rawDelta).toFixed(2)));
      draft[k] = nextVal;
      if (rawDelta > 0) {
        reasons.push(`تعزيز وزن «${labels[k]}» (+${rawDelta.toFixed(1)}) وفق انحدار Ridge المرتبط بعائد R.`);
      } else {
        reasons.push(`تقليص وزن «${labels[k]}» (${rawDelta.toFixed(1)}) لضعف أثره على توقع R.`);
      }
    }
  });

  const proposed = normalizeEarlyWeights(draft);
  if (reasons.length === 0) {
    reasons.push('الأوزان الحالية متوازنة عبر خوارزمية Ridge ولا تتطلب تغييراً حاداً.');
  }

  // Walk-forward holdout validation: compare top 65% selected signals Profit Factor & Expectancy
  const evalHoldout = (list: SignalTelemetryRecord[], w: EarlyEntryWeights) => {
    const scored = list.map((r) => ({ r, s: rescoreEarlyWithWeights(r, w) })).sort((a, b) => b.s - a.s);
    const topHalf = scored.slice(0, Math.max(3, Math.ceil(scored.length * 0.65))).map((x) => x.r);
    const gw = topHalf.reduce((s, x) => s + Math.max(0, x.netR ?? 0), 0);
    const gl = topHalf.reduce((s, x) => s + Math.abs(Math.min(0, x.netR ?? 0)), 0);
    const pf = gl > 0 ? +(gw / gl).toFixed(2) : gw > 0 ? 3.0 : 1.0;
    const exp = topHalf.length > 0 ? (gw - gl) / topHalf.length : 0;
    return { pf, exp };
  };

  const wfBaseRes = holdout.length >= 4 ? evalHoldout(holdout, cur) : { pf: 1.0, exp: 0 };
  const wfPropRes = holdout.length >= 4 ? evalHoldout(holdout, proposed) : { pf: 1.0, exp: 0 };
  const walkForwardPassed =
    wfPropRes.pf > wfBaseRes.pf ||
    (wfPropRes.pf === wfBaseRes.pf && wfPropRes.exp >= wfBaseRes.exp);

  return {
    id: baseId,
    createdAt: new Date().toISOString(),
    sampleCount: earlyClosed.length,
    minSampleRequired: minSamples,
    sufficientSample: true,
    currentWeights: cur,
    proposedWeights: proposed,
    reasons,
    expectedImprovementNote: walkForwardPassed
      ? `اجتاز التحقق الخلفي Ridge Out-of-Sample (PF ${wfBaseRes.pf} → ${wfPropRes.pf}) مع الالتزام الكامل بحدود المخاطرة.`
      : `لم يتفوق التعديل في التحقق الخلفي (${wfBaseRes.pf} → ${wfPropRes.pf}) — يُنصح بالإبقاء على الأوزان الحالية حتى تتجمع عينة أكبر.`,
    walkForwardBaselinePF: wfBaseRes.pf,
    walkForwardProposedPF: wfPropRes.pf,
    walkForwardPassed,
    status: 'PENDING',
  };
}

export function evaluateClassicWeightTuning(
  records: SignalTelemetryRecord[],
  currentWeights?: Partial<ClassicFactorWeights> | null,
  minSamples = MIN_TUNING_SAMPLES
) {
  const cur = normalizeClassicWeights(currentWeights || DEFAULT_CLASSIC_WEIGHTS);
  const classicClosed = records
    .filter(
      (r) =>
        r.takenByUserOrAuto &&
        typeof r.netR === 'number' &&
        CLASSIC_WEIGHT_KEYS.some((k) => extractClassicFeatureRatio(r, k) !== null)
    )
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

  if (classicClosed.length < minSamples) {
    return {
      sampleCount: classicClosed.length,
      sufficientSample: false,
      currentWeights: cur,
      proposedWeights: cur,
      reasons: [
        `عينة التحليل الكلاسيكي (${classicClosed.length}/${minSamples}) قيد التجميع لتفعيل معايرة Ridge التلقائية.`,
      ],
      walkForwardBaselinePF: 1.0,
      walkForwardProposedPF: 1.0,
      walkForwardPassed: false,
    };
  }

  const splitIdx = Math.max(8, Math.floor(classicClosed.length * 0.6));
  const train = classicClosed.slice(0, splitIdx);
  const holdout = classicClosed.slice(splitIdx);

  const labels: Record<keyof ClassicFactorWeights, string> = {
    htf: 'الإطار الأعلى HTF',
    trend: 'الاتجاه Trend',
    setup: 'الإعداد Setup',
    mom: 'الزخم Momentum',
    smc: 'الهيكل SMC',
    loc: 'الموقع Location',
    flow: 'رادار السيولة Flow',
    deriv: 'المشتقات Derivatives',
    book: 'دفتر الأوامر OrderBook',
  };

  const draft: ClassicFactorWeights = { ...cur };
  const reasons: string[] = [];
  const lambda = 0.4;
  const eta = 2.6;

  for (const k of CLASSIC_WEIGHT_KEYS) {
    const pairs: { x: number; y: number }[] = [];
    for (const r of train) {
      const ratio = extractClassicFeatureRatio(r, k);
      if (ratio == null) continue;
      pairs.push({ x: ratio, y: Math.max(-2.5, Math.min(3.5, r.netR ?? 0)) });
    }
    if (pairs.length < 5) continue;

    const xMean = pairs.reduce((s, p) => s + p.x, 0) / pairs.length;
    const yMean = pairs.reduce((s, p) => s + p.y, 0) / pairs.length;
    let cov = 0;
    let varX = 0;
    for (const p of pairs) {
      const dx = p.x - xMean;
      cov += dx * (p.y - yMean);
      varX += dx * dx;
    }
    const slope = cov / (varX + lambda * pairs.length);
    const delta = Math.max(-2.5, Math.min(2.5, eta * slope));
    if (Math.abs(delta) >= 0.4) {
      draft[k] = +(cur[k] + delta).toFixed(2);
      reasons.push(
        `${delta > 0 ? 'رفع' : 'خفض'} وزن «${labels[k]}» (${delta > 0 ? '+' : ''}${delta.toFixed(1)})`
      );
    }
  }

  const proposed = normalizeClassicWeights(draft);
  if (!reasons.length) {
    reasons.push('أوزان التحليل الكلاسيكي مستقرة إحصائياً عبر النوافذ الزمنية.');
  }

  const evalHoldout = (list: SignalTelemetryRecord[], w: ClassicFactorWeights) => {
    const scored = list.map((r) => ({ r, s: rescoreClassicWithWeights(r, w) })).sort((a, b) => b.s - a.s);
    const topHalf = scored.slice(0, Math.max(3, Math.ceil(scored.length * 0.65))).map((x) => x.r);
    const gw = topHalf.reduce((s, x) => s + Math.max(0, x.netR ?? 0), 0);
    const gl = topHalf.reduce((s, x) => s + Math.abs(Math.min(0, x.netR ?? 0)), 0);
    return gl > 0 ? +(gw / gl).toFixed(2) : gw > 0 ? 3.0 : 1.0;
  };

  const wfBase = holdout.length >= 4 ? evalHoldout(holdout, cur) : 1.0;
  const wfProp = holdout.length >= 4 ? evalHoldout(holdout, proposed) : 1.0;

  return {
    sampleCount: classicClosed.length,
    sufficientSample: true,
    currentWeights: cur,
    proposedWeights: proposed,
    reasons,
    walkForwardBaselinePF: wfBase,
    walkForwardProposedPF: wfProp,
    walkForwardPassed: wfProp >= wfBase,
  };
}

/**
 * Builds the live AdaptiveIntelligenceProfile fed directly back into:
 * 1) analyzer.ts / early-entry.ts (score calibration & factor weighting)
 * 2) background-engine.ts (candidate priority ranking & sleeve sizing)
 * 3) portfolio-guard.ts / live-engine.ts (drift/drawdown risk dampening)
 */
export function buildAdaptiveIntelligenceProfile(
  records: SignalTelemetryRecord[],
  currentEarlyWeights?: Partial<EarlyEntryWeights> | null,
  currentClassicWeights?: Partial<ClassicFactorWeights> | null
): AdaptiveIntelligenceProfile {
  const orderedClosed = records
    .filter((r) => r.takenByUserOrAuto && typeof r.netR === 'number')
    .sort((a, b) => new Date(a.closedAt || a.createdAt).getTime() - new Date(b.closedAt || b.createdAt).getTime());

  const paperList = records.filter((r) => resolveTelemetryMode(r) === 'PAPER');
  const liveList = records.filter((r) => resolveTelemetryMode(r) === 'LIVE');
  const paperBucket = computeBucketStats('PAPER', 'PAPER', paperList);
  const liveBucket = computeBucketStats('LIVE', 'LIVE', liveList);

  const lifetimeExpectancyR =
    orderedClosed.length > 0
      ? orderedClosed.reduce((s, r) => s + (r.netR ?? 0), 0) / orderedClosed.length
      : 0;

  const recentSlice = orderedClosed.slice(-12);
  const recentExpectancyR =
    recentSlice.length > 0
      ? recentSlice.reduce((s, r) => s + (r.netR ?? 0), 0) / recentSlice.length
      : 0;

  // Recent peak-to-trough R drawdown & losing streak
  let eqR = 0;
  let peakR = 0;
  let recentDrawdownR = 0;
  for (const r of orderedClosed.slice(-20)) {
    eqR += r.netR ?? 0;
    if (eqR > peakR) peakR = eqR;
    const dd = peakR - eqR;
    if (dd > recentDrawdownR) recentDrawdownR = dd;
  }

  let lossStreak = 0;
  for (let idx = orderedClosed.length - 1; idx >= 0; idx--) {
    if ((orderedClosed[idx].netR ?? 0) <= 0) lossStreak += 1;
    else break;
  }

  let riskMultiplier = 1.0;
  let minScoreOffset = 0;
  let driftAlert = false;
  let driftReason = 'الأداء متزن — معامل المخاطرة القياسي 1.00x نشط.';

  if (orderedClosed.length >= 6) {
    const driftDecay = recentExpectancyR < -0.22 && (lifetimeExpectancyR > 0 || recentSlice.length >= 6);
    if (recentDrawdownR >= 4.0 || lossStreak >= 4 || driftDecay) {
      driftAlert = true;
      const penalty = Math.min(0.45, recentDrawdownR * 0.06 + lossStreak * 0.05 + (driftDecay ? 0.12 : 0));
      riskMultiplier = Math.max(0.55, +(1.0 - penalty).toFixed(2));
      minScoreOffset = Math.min(5, Math.max(2, Math.round(recentDrawdownR * 0.6 + lossStreak * 0.5)));
      driftReason = `انخفاض الكفاءة اللحظية (تراجع -${recentDrawdownR.toFixed(1)}R · سلسلة خسائر ${lossStreak}) — تم خفض المخاطرة إلى ${riskMultiplier}x ورفع عتبة الجودة +${minScoreOffset}`;
    } else if (recentExpectancyR >= 0.35 && recentSlice.length >= 8 && lossStreak === 0) {
      riskMultiplier = 1.08;
      minScoreOffset = -1;
      driftReason = `زخم نتائج إيجابي (+${recentExpectancyR.toFixed(2)}R حديثاً) — تعزيز الانتقائية بمرونة ${riskMultiplier}x`;
    }
  }

  const groupMap = (pick: (r: SignalTelemetryRecord) => string, prior = 8) => {
    const byKey = new Map<string, SignalTelemetryRecord[]>();
    for (const r of orderedClosed) {
      const k = pick(r);
      if (!k) continue;
      byKey.set(k, [...(byKey.get(k) || []), r]);
    }
    const res: Record<string, EmpiricalEdgeBucket> = {};
    for (const [k, list] of byKey.entries()) {
      res[k] = computeEmpiricalEdge(k, list, prior);
    }
    return res;
  };

  const earlyProp = evaluateWeightTuningProposal(records, currentEarlyWeights, MIN_TUNING_SAMPLES);
  const classicProp = evaluateClassicWeightTuning(records, currentClassicWeights, MIN_TUNING_SAMPLES);

  return {
    riskMultiplier,
    minScoreOffset,
    driftAlert,
    driftReason,
    recentExpectancyR: +recentExpectancyR.toFixed(3),
    lifetimeExpectancyR: +lifetimeExpectancyR.toFixed(3),
    recentDrawdownR: +recentDrawdownR.toFixed(2),
    sampleCount: orderedClosed.length,
    symbolEdges: groupMap((r) => r.symbol, 8),
    regimeEdges: groupMap((r) => r.regime, 10),
    timeframeEdges: groupMap((r) => r.timeframe, 10),
    earlyWeights:
      earlyProp.sufficientSample && earlyProp.walkForwardPassed
        ? earlyProp.proposedWeights
        : normalizeEarlyWeights(currentEarlyWeights || DEFAULT_EARLY_WEIGHTS),
    classicWeights:
      classicProp.sufficientSample && classicProp.walkForwardPassed
        ? classicProp.proposedWeights
        : normalizeClassicWeights(currentClassicWeights || DEFAULT_CLASSIC_WEIGHTS),
    byMode: {
      paper: {
        count: paperBucket.count,
        closed: paperBucket.closedCount,
        winRate: paperBucket.winRate,
        expectancyR: paperBucket.expectancyR,
      },
      live: {
        count: liveBucket.count,
        closed: liveBucket.closedCount,
        winRate: liveBucket.winRate,
        expectancyR: liveBucket.expectancyR,
      },
    },
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Combines signal score, R:R quality, liquidity orderflow confirmation, and Bayesian empirical edge
 * to rank multiple concurrent candidates consistently across server & client.
 */
export function computeCandidatePriority(
  ev: SignalEvaluation,
  symbol?: string,
  adaptive?: AdaptiveIntelligenceProfile | null
): number {
  let priority = ev.score || 0;
  const rr1 = ev.plan?.rr1 ?? 0;
  priority += Math.min(8, Math.max(0, rr1 - 1) * 4);
  if (ev.orderFlow?.verdict === 'CONFIRMED' || ev.orderFlow?.verdict === 'ABSORPTION') {
    priority += 3;
  } else if (ev.orderFlow?.verdict === 'COUNTER_FLOW') {
    priority -= 6;
  }
  if (adaptive) {
    const symEdge = symbol ? adaptive.symbolEdges[symbol] : undefined;
    const regEdge = ev.regime?.type ? adaptive.regimeEdges[ev.regime.type] : undefined;
    const tfEdge = ev.tf?.trigger ? adaptive.timeframeEdges[ev.tf.trigger] : undefined;
    priority += (symEdge?.scoreOffset || 0) * 1.1;
    priority += (regEdge?.scoreOffset || 0) * 0.9;
    priority += (tfEdge?.scoreOffset || 0) * 0.6;
  }
  return +priority.toFixed(2);
}

export function buildStrategyPerformanceReport(
  records: SignalTelemetryRecord[],
  currentWeights?: Partial<EarlyEntryWeights> | null,
  minSamples = MIN_TUNING_SAMPLES,
  currentClassicWeights?: Partial<ClassicFactorWeights> | null
): StrategyPerformanceReport {
  const taken = records.filter((r) => r.takenByUserOrAuto);
  const closed = taken.filter((r) => typeof r.netR === 'number');
  const overall = computeBucketStats('all', 'الإجمالي', records);

  const earlyItems = records.filter((r) => r.entryKind === 'EARLY_ENTRY');
  const confItems = records.filter((r) => r.entryKind === 'CONFIRMED_ENTRY');
  const paperItems = records.filter((r) => resolveTelemetryMode(r) === 'PAPER');
  const liveItems = records.filter((r) => resolveTelemetryMode(r) === 'LIVE');

  const strategyMap = new Map<string, SignalTelemetryRecord[]>();
  const tfMap = new Map<string, SignalTelemetryRecord[]>();
  const regimeMap = new Map<string, SignalTelemetryRecord[]>();

  for (const r of records) {
    const sk = r.strategyMode || 'intraday';
    strategyMap.set(sk, [...(strategyMap.get(sk) || []), r]);

    const tk = r.timeframe || '15m';
    tfMap.set(tk, [...(tfMap.get(tk) || []), r]);

    const rk = r.regime || 'range';
    regimeMap.set(rk, [...(regimeMap.get(rk) || []), r]);
  }

  const stratLabels: Record<string, string> = {
    early: 'EARLY ENTRY',
    scalp: 'سكالبينج',
    intraday: 'يومي',
    swing: 'سوينج',
  };

  const byStrategy = [...strategyMap.entries()].map(([k, list]) =>
    computeBucketStats(k, stratLabels[k] || k, list)
  );
  const byTimeframe = [...tfMap.entries()].map(([k, list]) => computeBucketStats(k, k, list));
  const byRegime = [...regimeMap.entries()].map(([k, list]) => computeBucketStats(k, k, list));

  const losing = closed.filter((r) => (r.netR ?? 0) <= 0);
  const causeCounts = new Map<string, number>();
  for (const l of losing) {
    let cause = 'وقف خسارة مباشر قبل TP1';
    if (l.outcome === 'LIQUIDATED') cause = 'تصفية قسرية';
    else if (l.outcome === 'SL_AFTER_TP' || l.tp1Hit) cause = 'ارتداد وضرب الوقف بعد TP1';
    else if (l.wasLateEntry) cause = 'دخول متأخر بعد تحرك السعر';
    else if (l.outcome === 'SMART_EXIT') cause = 'إغلاق حماية الأرباح الذكي';
    causeCounts.set(cause, (causeCounts.get(cause) || 0) + 1);
  }
  const lossCauses = [...causeCounts.entries()]
    .map(([reason, count]) => ({
      reason,
      count,
      pct: losing.length > 0 ? +((count / losing.length) * 100).toFixed(1) : 0,
    }))
    .sort((a, b) => b.count - a.count);

  const ranges = [
    { label: '60-69', lo: 0, hi: 69.9 },
    { label: '70-79', lo: 70, hi: 79.9 },
    { label: '80-89', lo: 80, hi: 89.9 },
    { label: '90-100', lo: 90, hi: 101 },
  ];
  const scoreCalibration = ranges.map((rg) => {
    const sub = closed.filter((c) => c.score >= rg.lo && c.score <= rg.hi);
    const w = sub.filter((c) => (c.netR ?? 0) > 0).length;
    return {
      bucket: rg.label,
      count: sub.length,
      winRate: sub.length > 0 ? +((w / sub.length) * 100).toFixed(1) : 0,
      avgR: sub.length > 0 ? +(sub.reduce((s, x) => s + (x.netR ?? 0), 0) / sub.length).toFixed(2) : 0,
    };
  });

  const missed = records.filter((r) => r.missedOpportunity || r.outcome === 'EXPIRED' || r.outcome === 'MISSED');
  const proposal = evaluateWeightTuningProposal(records, currentWeights, minSamples);
  const classicProposal = evaluateClassicWeightTuning(records, currentClassicWeights, minSamples);
  const adaptiveProfile = buildAdaptiveIntelligenceProfile(records, currentWeights, currentClassicWeights);

  return {
    totalSignals: records.length,
    totalTaken: taken.length,
    closedTrades: closed.length,
    winRate: overall.winRate,
    profitFactor: overall.profitFactor,
    expectancyR: overall.expectancyR,
    maxDrawdownPct: calcMaxDrawdownPct(closed),
    lateEntryPct: overall.lateEntryRate,
    missedMoveRate: records.length > 0 ? +((missed.length / records.length) * 100).toFixed(1) : 0,
    earlyVsConfirmed: {
      early: computeBucketStats('EARLY_ENTRY', 'الدخول المبكر (EARLY)', earlyItems),
      confirmed: computeBucketStats('CONFIRMED_ENTRY', 'الدخول المؤكد (CONFIRMED)', confItems),
    },
    byMode: {
      paper: computeBucketStats('PAPER', 'التداول التجريبي (PAPER)', paperItems),
      live: computeBucketStats('LIVE', 'التداول الحقيقي (LIVE)', liveItems),
    },
    byStrategy,
    byTimeframe,
    byRegime,
    lossCauses,
    scoreCalibration,
    proposal,
    classicProposal,
    adaptiveProfile,
  };
}
