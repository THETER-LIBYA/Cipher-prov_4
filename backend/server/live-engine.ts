import crypto from 'crypto';
import {
  isLivePositionActive,
  type ExchangeConnectionPublic,
  type ExchangeId,
  type ExchangeMarketType,
  type LiveAccountSnapshot,
  type LiveOrderRecord,
  type LivePositionRecord,
  type LivePositionStatus,
  type LiveTradingSettings,
  type OrderBookAnalysis,
  type ReconciliationStatus,
  type SignalEvaluation,
} from '../../shared/cx-engine/types';
import { resolveExchangeAdapter } from './adapters';
import {
  quantizeStep,
  type ExchangeAdapter,
  type ExchangeCredentials,
  type ExchangePositionSnapshot,
  type ExchangeSymbolRules,
  type HttpFetchLike,
} from './exchange-adapter';
import {
  evaluateLiveOrderGuard,
  verifyLiveSwitchPreFlight,
  type LivePreFlightExchangeSyncData,
  type LivePreFlightReport,
} from './live-execution-guard';
import { platformRepo } from './platform-repo';
import { emitAlert } from './push-service';
import { repo } from './repository';
import { getUserAccessState } from './subscription-service';

export type IsolatedLivePriceEntry = {
  mark?: number;
  price?: number;
  ts?: number;
  source?: string;
};

const QTY_EPS = 1e-8;
const activeCloseLocks = new Set<string>();

function nearlyZeroQty(n: number): boolean {
  return !Number.isFinite(n) || n <= QTY_EPS;
}

async function emitLivePositionTelemetry(params: {
  pos: LivePositionRecord;
  isClosed: boolean;
  outcome?: string | null;
  closeReason?: string | null;
}) {
  const { pos, isClosed } = params;
  try {
    const meta = (pos.meta || {}) as Record<string, any>;
    const riskUsd =
      pos.stopLoss && pos.stopLoss > 0
        ? Math.abs(pos.entryPrice - pos.stopLoss) * pos.qty
        : 0;
    const netPnlUsdt = roundMoney(
      (pos.realizedPnlUsdt || 0) - (pos.feesUsdt || 0) + (pos.fundingFeesUsdt || 0)
    );
    const netR =
      isClosed && riskUsd > 0 ? +(netPnlUsdt / riskUsd).toFixed(3) : null;

    await repo.upsertSignalAnalytics({
      id: `sig-live-${pos.id}`,
      userId: pos.userId,
      symbol: pos.symbol,
      side: pos.side,
      strategyMode: (pos.strategyMode as any) || 'early',
      entryKind: meta.entryKind || 'CONFIRMED_ENTRY',
      entryStatus: 'CONFIRMED',
      timeframe: String(meta.timeframe || '15m'),
      regime: String(meta.regime || 'range'),
      score: Number(pos.score || 0),
      rawScore: Number(meta.rawScore || pos.score || 0),
      signalPrice: Number(meta.signalPrice || pos.entryPrice),
      entryPrice: pos.entryPrice,
      fillPrice: pos.entryPrice,
      distanceMovedPct: Number(meta.distanceMovedPct || 0),
      delayMs: 0,
      stillValid: true,
      earlyReason: String(meta.earlyReason || ''),
      confirmFactors: Array.isArray(meta.confirmFactors) ? meta.confirmFactors : [],
      missingConfirmations: Array.isArray(meta.missingConfirmations) ? meta.missingConfirmations : [],
      scoreBreakdown:
        meta.scoreBreakdown && typeof meta.scoreBreakdown === 'object' ? meta.scoreBreakdown : {},
      takenByUserOrAuto: true,
      positionId: pos.id,
      outcome: isClosed ? params.outcome || 'LIVE_CLOSED' : null,
      closeReason: isClosed ? params.closeReason || String(meta.closeReason || 'LIVE_CLOSED') : null,
      netR,
      netPnlUsdt: isClosed ? netPnlUsdt : null,
      tp1Hit: isClosed && (netR ?? 0) >= 1,
      tp2Hit: isClosed && (netR ?? 0) >= 2,
      tp3Hit: isClosed && (netR ?? 0) >= 3,
      tradingMode: 'LIVE',
      createdAt: pos.openedAt,
      closedAt: isClosed ? pos.closedAt || new Date().toISOString() : null,
    });
  } catch {
    // non-fatal telemetry failure must never disrupt live trading
  }
}

function qtyTolerance(a: number, b: number): number {
  return Math.max(1e-6, Math.max(Math.abs(a), Math.abs(b)) * 0.002);
}

function roundQty(n: number): number {
  return Math.max(0, Number(n.toFixed(8)));
}

function roundMoney(n: number): number {
  return Number(n.toFixed(6));
}

function safeCloseQty(rawQty: number, rules: ExchangeSymbolRules): number {
  if (!(rawQty > QTY_EPS)) return 0;
  const q = rules.stepSize > 0 ? quantizeStep(rawQty, rules.stepSize) : rawQty;
  return q > QTY_EPS ? q : rawQty;
}

function buildDedupeTradeKey(t: { tradeId?: string; orderId?: string; time?: number; qty?: number; price?: number }): string {
  if (t.tradeId) return `tid:${t.tradeId}`;
  return `ord:${t.orderId || 'none'}:${t.time || 0}:${t.qty || 0}:${t.price || 0}`;
}

async function cancelExchangeOrdersSafe(params: {
  adapter: ExchangeAdapter;
  creds: ExchangeCredentials;
  symbol: string;
  orderIds: Array<string | null | undefined>;
}) {
  const seen = new Set<string>();
  const results: Array<{ id: string; ok: boolean; error?: string }> = [];
  for (const rawId of params.orderIds) {
    const id = rawId ? String(rawId).trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const r = await params.adapter
      .cancelOrder(params.creds, { symbol: params.symbol, exchangeOrderId: id })
      .catch((e: any) => ({ ok: false, status: 'ERROR', error: String(e?.message || e) }));
    results.push({ id, ok: Boolean(r.ok), error: r.error });
  }
  return results;
}

async function synchronizePositionProtection(params: {
  userId: string;
  position: LivePositionRecord;
  connection: ExchangeConnectionPublic;
  adapter: ExchangeAdapter;
  creds: ExchangeCredentials;
  rules: ExchangeSymbolRules;
  fetchImpl?: HttpFetchLike;
  pendingEntryOrderId?: string | null;
  pendingEntryClientOrderId?: string | null;
  isAdditionalFillUpgrade?: boolean;
}): Promise<{
  protected: boolean;
  emergencyClosed?: boolean;
  emergencyLocked?: boolean;
  position: LivePositionRecord;
  reason?: string;
}> {
  const {
    userId,
    position,
    connection,
    adapter,
    creds,
    rules,
    fetchImpl,
    pendingEntryOrderId,
    pendingEntryClientOrderId,
    isAdditionalFillUpgrade,
  } = params;

  if (connection.marketType === 'spot') {
    const spotPos: LivePositionRecord = {
      ...position,
      protectionStatus: 'SPOT_SOFTWARE_GUARD',
      protectedQty: position.remainingQty,
    };
    await platformRepo.saveLivePosition(spotPos);
    return { protected: true, position: spotPos };
  }

  if (nearlyZeroQty(position.remainingQty)) {
    return { protected: true, position };
  }

  const oldSlOrderId = position.slOrderId ? String(position.slOrderId) : null;
  const oldTpOrderId = position.tpOrderId ? String(position.tpOrderId) : null;
  const oldProtectedQty = Number(position.protectedQty || 0);

  if (!(position.stopLoss && position.stopLoss > 0)) {
    const unprotected: LivePositionRecord = {
      ...position,
      protectionStatus: oldSlOrderId && oldProtectedQty > 0 ? 'PARTIAL_PROTECTION' : 'UNPROTECTED',
      protectedQty: oldProtectedQty,
    };
    await platformRepo.saveLivePosition(unprotected);
    return {
      protected: false,
      position: unprotected,
      reason: 'لا يوجد سعر وقف خسارة (SL) صالح للمركز المفتوح',
    };
  }

  const targetQty = safeCloseQty(position.remainingQty, rules);
  const slClientId = `sl_${position.id.slice(-8)}_${Date.now().toString(36)}`.slice(0, 32);
  const closeSide: 'BUY' | 'SELL' = position.side === 'LONG' ? 'SELL' : 'BUY';

  // ATOMIC PROTECTION INVARIANT: Place NEW SL covering full remainingQty BEFORE canceling old SL!
  const slRes = await adapter.placeOrder(creds, {
    symbol: position.symbol,
    side: closeSide,
    positionSide: position.side,
    orderType: 'STOP_MARKET',
    qty: targetQty,
    stopPrice: position.stopLoss,
    reduceOnly: true,
    clientOrderId: slClientId,
    leverage: position.leverage,
    rules,
  });

  await platformRepo.saveLiveOrder({
    id: `lord-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
    userId,
    connectionId: connection.id,
    exchange: connection.exchange,
    marketType: connection.marketType,
    symbol: position.symbol,
    clientOrderId: slClientId,
    exchangeOrderId: slRes.exchangeOrderId ?? null,
    side: closeSide,
    orderType: 'STOP_MARKET',
    purpose: 'SL',
    status: slRes.ok ? slRes.status : 'REJECTED',
    stopPrice: position.stopLoss,
    qty: targetQty,
    executedQty: 0,
    feeUsdt: 0,
    feeUnknown: false,
    rawStatus: slRes.rawStatus ?? null,
    errorMessage: slRes.error ?? null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const slConfirmed =
    slRes.ok &&
    Boolean(slRes.exchangeOrderId) &&
    slRes.status !== 'REJECTED' &&
    slRes.status !== 'CANCELED' &&
    slRes.status !== 'EXPIRED';

  if (slConfirmed && slRes.exchangeOrderId) {
    // Only AFTER new SL is confirmed on exchange do we cancel any previous smaller/stale SL order
    if (oldSlOrderId && oldSlOrderId !== slRes.exchangeOrderId) {
      await cancelExchangeOrdersSafe({
        adapter,
        creds,
        symbol: position.symbol,
        orderIds: [oldSlOrderId],
      });
    }

    // Best-effort Futures TP synchronization (non-fatal if exchange rejects TAKE_PROFIT_MARKET)
    let nextTpOrderId: string | null = oldTpOrderId;
    let tpIds: string[] = Array.isArray(position.tpOrderIds) ? [...position.tpOrderIds] : [];
    if (position.takeProfit && position.takeProfit > 0) {
      const tpClientId = `tp_${position.id.slice(-8)}_${Date.now().toString(36)}`.slice(0, 32);
      const tpRes = await adapter
        .placeOrder(creds, {
          symbol: position.symbol,
          side: closeSide,
          positionSide: position.side,
          orderType: 'TAKE_PROFIT_MARKET',
          qty: targetQty,
          stopPrice: position.takeProfit,
          reduceOnly: true,
          clientOrderId: tpClientId,
          leverage: position.leverage,
          rules,
        })
        .catch(() => null);

      if (tpRes) {
        await platformRepo.saveLiveOrder({
          id: `lord-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
          userId,
          connectionId: connection.id,
          exchange: connection.exchange,
          marketType: connection.marketType,
          symbol: position.symbol,
          clientOrderId: tpClientId,
          exchangeOrderId: tpRes.exchangeOrderId ?? null,
          side: closeSide,
          orderType: 'TAKE_PROFIT_MARKET',
          purpose: 'TP1',
          status: tpRes.ok ? tpRes.status : 'REJECTED',
          stopPrice: position.takeProfit,
          qty: targetQty,
          executedQty: 0,
          feeUsdt: 0,
          feeUnknown: false,
          rawStatus: tpRes.rawStatus ?? null,
          errorMessage: tpRes.error ?? null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        if (
          tpRes.ok &&
          tpRes.exchangeOrderId &&
          !['REJECTED', 'CANCELED', 'EXPIRED'].includes(tpRes.status)
        ) {
          if (oldTpOrderId && oldTpOrderId !== tpRes.exchangeOrderId) {
            await cancelExchangeOrdersSafe({
              adapter,
              creds,
              symbol: position.symbol,
              orderIds: [oldTpOrderId],
            });
          }
          nextTpOrderId = tpRes.exchangeOrderId;
          tpIds = [tpRes.exchangeOrderId];
        }
      }
    }

    const fullCoverage = targetQty + qtyTolerance(targetQty, position.remainingQty) >= position.remainingQty;
    const protectedPos: LivePositionRecord = {
      ...position,
      slOrderId: slRes.exchangeOrderId,
      tpOrderId: nextTpOrderId,
      tpOrderIds: tpIds,
      protectedQty: targetQty,
      protectionStatus: fullCoverage ? 'ACTIVE_PROTECTED' : 'PARTIAL_PROTECTION',
    };
    await platformRepo.saveLivePosition(protectedPos);
    await platformRepo.appendAuditLog({
      actorUserId: userId,
      actorRole: 'user',
      action: isAdditionalFillUpgrade ? 'LIVE_SL_SCALED_UPGRADED' : 'LIVE_SL_PROTECT_CONFIRMED',
      targetType: 'live_position',
      targetId: position.id,
      outcome: 'SUCCESS',
      reason: `تم تثبيت وقف الخسارة (${targetQty}) على ${connection.exchange.toUpperCase()} (${slRes.exchangeOrderId})`,
      meta: {
        symbol: position.symbol,
        stopLoss: position.stopLoss,
        slOrderId: slRes.exchangeOrderId,
        replacedSlOrderId: oldSlOrderId,
        protectedQty: targetQty,
        remainingQty: position.remainingQty,
      },
    });
    return { protected: true, position: protectedPos };
  }

  // FAIL-SAFE: New SL failed!
  // 1) Preserve existing old SL order (DO NOT cancel it!)
  // 2) Cancel any open remaining entry order so position cannot grow unprotected
  if (pendingEntryOrderId || pendingEntryClientOrderId) {
    await adapter
      .cancelOrder(creds, {
        symbol: position.symbol,
        exchangeOrderId: pendingEntryOrderId ?? undefined,
        clientOrderId: pendingEntryClientOrderId ?? undefined,
      })
      .catch(() => undefined);
  }

  const partialExists = Boolean(oldSlOrderId && oldProtectedQty > QTY_EPS);
  const unprotectedPos: LivePositionRecord = {
    ...position,
    protectionStatus: partialExists ? 'PARTIAL_PROTECTION' : 'UNPROTECTED',
    protectedQty: partialExists ? oldProtectedQty : 0,
  };
  await platformRepo.saveLivePosition(unprotectedPos);

  await platformRepo.appendAuditLog({
    actorUserId: userId,
    actorRole: 'user',
    action: 'LIVE_SL_PROTECT_FAILED',
    targetType: 'live_position',
    targetId: position.id,
    outcome: 'ERROR',
    reason: slRes.error || 'فشل تثبيت وقف الخسارة — بدء إغلاق طارئ متحقق لحماية المركز',
    meta: {
      symbol: position.symbol,
      stopLoss: position.stopLoss,
      remainingQty: position.remainingQty,
      preservedOldSlOrderId: oldSlOrderId,
    },
  });

  // Trigger verified emergency close of remaining exposure
  const emerCloseRes = await executeVerifiedClose(
    {
      userId,
      position: unprotectedPos,
      reason: 'FAIL_SAFE_EMERGENCY_CLOSE_SL_FAILED',
      isEmergency: true,
      maxAttempts: 2,
      preserveProtectionStatusOnSlFail: true,
    },
    fetchImpl
  );

  if (emerCloseRes.ok && emerCloseRes.position?.status === 'CLOSED') {
    await platformRepo.appendAuditLog({
      actorUserId: userId,
      actorRole: 'user',
      action: 'LIVE_FAILSAFE_EMERGENCY_CLOSE_OK',
      targetType: 'live_position',
      targetId: position.id,
      outcome: 'SUCCESS',
      reason: `تم تنفيذ إغلاق طارئ متحقق لمركز ${position.symbol} بسبب فشل تثبيت وقف الخسارة`,
      meta: {
        exitPx: emerCloseRes.position.markPrice,
        realizedPnl: emerCloseRes.position.realizedPnlUsdt,
      },
    });
    await emitAlert({
      userId,
      eventType: 'EMERGENCY_STOP',
      severity: 'danger',
      symbol: position.symbol,
      title: `إغلاق طارئ فوري ${position.symbol} (فشل SL)`,
      body: `رفضت المنصة تثبيت وقف الخسارة فتم إغلاق المركز بالكامل بسعر السوق لحماية الحساب.`,
    }).catch(() => undefined);
    return {
      protected: false,
      emergencyClosed: true,
      emergencyLocked: false,
      position: emerCloseRes.position,
      reason: 'فشل تثبيت وقف الخسارة على المنصة — تم تنفيذ إغلاق طارئ فوري لحماية رأس المال',
    };
  }

  // BOTH SL and Emergency Close failed / incomplete -> hard emergency lock + alert
  await lockLiveAccountEmergency({
    userId,
    reason: `CRITICAL_UNPROTECTED_POSITION (${position.symbol}): فشل SL وفشل الإغلاق الطارئ (${emerCloseRes.error || slRes.error || 'خطأ'})`,
    position: emerCloseRes.position || unprotectedPos,
  });

  return {
    protected: false,
    emergencyClosed: false,
    emergencyLocked: true,
    position: emerCloseRes.position || unprotectedPos,
    reason: 'حرج: فشل تثبيت وقف الخسارة وتعذر الإغلاق الكامل — تم قفل التداول الحقيقي فوراً (يتطلب تدخلاً يدوياً على المنصة)',
  };
}

async function lockLiveAccountEmergency(params: {
  userId: string;
  reason: string;
  position?: LivePositionRecord;
}) {
  const cfg = await platformRepo.getLiveSettings(params.userId);
  const now = new Date().toISOString();
  cfg.liveEmergencyStopped = true;
  cfg.autoTradeEnabled = false;
  cfg.liveEmergencyReason = params.reason;
  cfg.liveEmergencyAt = now;
  await platformRepo.saveLiveSettings(cfg);

  if (params.position && isLivePositionActive(params.position.status)) {
    const emergencyPos: LivePositionRecord = {
      ...params.position,
      status: 'EMERGENCY',
      meta: { ...(params.position.meta || {}), emergencyReason: params.reason },
    };
    await platformRepo.saveLivePosition(emergencyPos);
  }

  await platformRepo.appendAuditLog({
    actorUserId: params.userId,
    actorRole: 'user',
    action: 'LIVE_CRITICAL_UNPROTECTED_LOCK',
    targetType: 'live_position',
    targetId: params.position?.id || params.userId,
    outcome: 'ERROR',
    reason: params.reason,
    meta: { symbol: params.position?.symbol, remainingQty: params.position?.remainingQty },
  });

  await emitAlert({
    userId: params.userId,
    eventType: 'EMERGENCY_STOP',
    severity: 'danger',
    symbol: params.position?.symbol || undefined,
    title: `تنبيه حرج: بقاء مركز مفتوح دون إغلاق كامل ${params.position?.symbol || ''}`.trim(),
    body: `${params.reason} — تم تفعيل الإيقاف الطارئ وقفل LIVE فوراً. يرجى مراجعة المنصة يدوياً!`,
  }).catch(() => undefined);
}

async function fetchFundingDeltaSince(params: {
  adapter: ExchangeAdapter;
  creds: ExchangeCredentials;
  position: LivePositionRecord;
}): Promise<{ deltaFundingFeeUsdt: number; nextReconciledMap: Record<string, boolean> }> {
  const { adapter, creds, position } = params;
  const prevMap: Record<string, boolean> = { ...(position.meta?.reconciledFundingIds || {}) };
  if (position.marketType !== 'futures' || !adapter.fetchFundingFees) {
    return {
      deltaFundingFeeUsdt: 0,
      nextReconciledMap: prevMap,
    };
  }
  const openedMs = Math.max(0, new Date(position.openedAt).getTime() - 60_000);
  const cumulativeIncome = await adapter.fetchFundingFees(creds, position.symbol, openedMs).catch(() => null);
  if (cumulativeIncome === null || !Number.isFinite(cumulativeIncome)) {
    return { deltaFundingFeeUsdt: 0, nextReconciledMap: prevMap };
  }
  // Exchange funding income: negative = cost paid by trader, positive = rebate earned
  // Normalize as cumulative cost added to fundingFeesUsdt without double-counting
  const cumulativeCost = roundMoney(-Number(cumulativeIncome));
  const alreadyAccounted = Number(position.fundingFeesUsdt || 0);
  const delta = roundMoney(cumulativeCost - alreadyAccounted);
  return {
    deltaFundingFeeUsdt: Math.abs(delta) > 1e-8 ? delta : 0,
    nextReconciledMap: prevMap,
  };
}

async function reconcileExternalClose(params: {
  userId: string;
  position: LivePositionRecord;
  adapter: ExchangeAdapter;
  creds: ExchangeCredentials;
  deltaClosedQty: number;
  remainingOnExchange: number;
  isPartial: boolean;
  knownEntryOrderIds: Set<string>;
  rules?: ExchangeSymbolRules;
  connection?: ExchangeConnectionPublic;
  fetchImpl?: HttpFetchLike;
}): Promise<LivePositionRecord> {
  const {
    userId,
    position,
    adapter,
    creds,
    deltaClosedQty,
    remainingOnExchange,
    isPartial,
    knownEntryOrderIds,
    rules,
    connection,
    fetchImpl,
  } = params;

  const openedMs = Math.max(0, new Date(position.openedAt).getTime() - 60_000);
  const recentTrades = adapter.fetchRecentSymbolTrades
    ? await adapter.fetchRecentSymbolTrades(creds, position.symbol, openedMs).catch(() => [])
    : [];

  const prevReconciledTradeIds: string[] = Array.isArray(position.meta?.reconciledTradeIds)
    ? [...position.meta.reconciledTradeIds]
    : [];
  const seenTradeIds = new Set<string>(prevReconciledTradeIds);
  const closeSide: 'BUY' | 'SELL' = position.side === 'LONG' ? 'SELL' : 'BUY';

  // Strictly separate ENTRY fills from EXIT fills and deduplicate by tradeId
  const exitTrades = recentTrades.filter((t) => {
    const key = buildDedupeTradeKey(t);
    if (seenTradeIds.has(key)) return false;
    if (t.orderId && knownEntryOrderIds.has(String(t.orderId))) return false;
    if (t.isClosing === false) return false;
    if (t.side && t.side !== closeSide) return false;
    return t.qty > QTY_EPS;
  });

  const { deltaFundingFeeUsdt, nextReconciledMap } = await fetchFundingDeltaSince({
    adapter,
    creds,
    position,
  });

  let addedPnl = 0;
  let exitFees = 0;
  let feeUnknown = Boolean(position.feeUnknown);
  let exitPx = position.markPrice || position.entryPrice;
  let matchedExitQty = 0;
  let reconciliationStatus: ReconciliationStatus = 'SYNCED';
  let reconciliationNote: string | null = null;

  if (exitTrades.length > 0) {
    let weightedNum = 0;
    let sumFees = 0;
    let sumRpnl = 0;
    let anyUnknown = false;

    for (const t of exitTrades) {
      seenTradeIds.add(buildDedupeTradeKey(t));
      matchedExitQty += t.qty;
      weightedNum += t.price * t.qty;
      sumFees += t.feeUsdt;
      sumRpnl += t.realizedPnlUsdt;
      if (t.feeUnknown) anyUnknown = true;
    }

    if (matchedExitQty > 0 && weightedNum > 0) exitPx = weightedNum / matchedExitQty;
    exitFees = sumFees;
    feeUnknown = feeUnknown || anyUnknown;

    if (sumRpnl !== 0) {
      addedPnl = sumRpnl - sumFees - deltaFundingFeeUsdt;
    } else {
      const dir = position.side === 'LONG' ? 1 : -1;
      const qtyForPnl = matchedExitQty > 0 ? Math.min(deltaClosedQty, matchedExitQty) : deltaClosedQty;
      addedPnl = dir * (exitPx - position.entryPrice) * qtyForPnl - sumFees - deltaFundingFeeUsdt;
    }

    const discrepancyTol = Math.max(1e-6, deltaClosedQty * 0.02);
    if (Math.abs(matchedExitQty - deltaClosedQty) > discrepancyTol) {
      reconciliationStatus = 'DISCREPANCY';
      reconciliationNote = `عدم تطابق كمية صفقات الخروج (${roundQty(matchedExitQty)}) مع الكمية المغلقة (${roundQty(deltaClosedQty)})`;
    } else if (feeUnknown) {
      reconciliationStatus = 'NEEDS_RECONCILIATION';
      reconciliationNote = 'رسوم بعض صفقات الإغلاق غير مقومة بـ USDT وتحتاج مراجعة';
    }
  } else {
    // Missing closing fills -> be honest, never invent fake prices or fees
    feeUnknown = true;
    reconciliationStatus = 'NEEDS_RECONCILIATION';
    reconciliationNote = 'أُغلق على المنصة دون العثور على تفاصيل صفقات الخروج — الرسوم والأرباح المحققة غير مكتملة';
  }

  const nextRemaining = isPartial ? Math.max(0, roundQty(remainingOnExchange)) : 0;
  const nextStatus: LivePositionStatus = isPartial && nextRemaining > QTY_EPS ? 'PARTIALLY_CLOSED' : 'CLOSED';

  // Cancel leftover SL/TP only when fully CLOSED
  if (nextStatus === 'CLOSED') {
    await cancelExchangeOrdersSafe({
      adapter,
      creds,
      symbol: position.symbol,
      orderIds: [position.slOrderId, position.tpOrderId, ...(position.tpOrderIds || [])],
    });
  }

  let updatedPos: LivePositionRecord = {
    ...position,
    status: nextStatus,
    remainingQty: nextRemaining,
    markPrice: exitPx,
    realizedPnlUsdt: roundMoney(position.realizedPnlUsdt + addedPnl),
    unrealizedPnlUsdt:
      nextStatus === 'CLOSED'
        ? 0
        : roundMoney((position.side === 'LONG' ? 1 : -1) * (exitPx - position.entryPrice) * nextRemaining),
    feesUsdt: roundMoney(position.feesUsdt + exitFees),
    fundingFeesUsdt: roundMoney((position.fundingFeesUsdt || 0) + deltaFundingFeeUsdt),
    feeUnknown,
    reconciliationStatus,
    reconciliationNote,
    closedAt: nextStatus === 'CLOSED' ? new Date().toISOString() : null,
    meta: {
      ...(position.meta || {}),
      closedOnExchangeSync: nextStatus === 'CLOSED',
      partialExternalClose: nextStatus === 'PARTIALLY_CLOSED',
      reconciledTradeIds: Array.from(seenTradeIds).slice(-200),
      reconciledFundingIds: nextReconciledMap,
      closeReason:
        nextStatus === 'CLOSED'
          ? 'إغلاق خارجي / تصفية / وقف خسارة على المنصة'
          : `إغلاق جزئي خارجي على المنصة (المتبقي ${nextRemaining})`,
    },
  };

  await platformRepo.saveLivePosition(updatedPos);
  if (nextStatus === 'CLOSED') {
    await emitLivePositionTelemetry({
      pos: updatedPos,
      isClosed: true,
      outcome: 'LIVE_EXTERNAL_CLOSED',
      closeReason: String(updatedPos.meta?.closeReason || 'إغلاق خارجي على المنصة'),
    });
  }

  if (nextStatus === 'PARTIALLY_CLOSED' && connection && rules && updatedPos.stopLoss && updatedPos.stopLoss > 0) {
    const syncProt = await synchronizePositionProtection({
      userId,
      position: updatedPos,
      connection,
      adapter,
      creds,
      rules,
      fetchImpl,
      isAdditionalFillUpgrade: true,
    });
    updatedPos = syncProt.position;
  }

  const pnlNum = Number(updatedPos.realizedPnlUsdt || 0);
  const pnlTxt = `${pnlNum >= 0 ? '+' : ''}${pnlNum.toFixed(2)} USDT`;
  const closeEventType: 'TP_HIT' | 'SL_HIT' | 'TRADE_CLOSE' =
    nextStatus === 'PARTIALLY_CLOSED'
      ? addedPnl >= 0
        ? 'TP_HIT'
        : 'TRADE_CLOSE'
      : addedPnl > 0
        ? 'TP_HIT'
        : addedPnl < 0
          ? 'SL_HIT'
          : 'TRADE_CLOSE';

  await emitAlert({
    userId,
    eventType: closeEventType,
    severity: addedPnl >= 0 ? 'success' : 'danger',
    symbol: position.symbol,
    title:
      nextStatus === 'CLOSED'
        ? `${addedPnl >= 0 ? 'إغلاق رابح' : 'إغلاق / وقف خسارة'} LIVE — ${position.symbol}`
        : `جني/إغلاق جزئي LIVE — ${position.symbol}`,
    body: `${position.exchange.toUpperCase()} (${position.side}) · سعر ${exitPx} · ${
      nextStatus === 'CLOSED' ? `الصافي ${pnlTxt}` : `المتبقي ${nextRemaining} · الصافي ${pnlTxt}`
    }`,
  }).catch(() => undefined);

  await platformRepo.appendAuditLog({
    actorUserId: userId,
    actorRole: 'user',
    action: nextStatus === 'CLOSED' ? 'LIVE_EXTERNAL_CLOSE_RECONCILED' : 'LIVE_EXTERNAL_PARTIAL_RECONCILED',
    targetType: 'live_position',
    targetId: position.id,
    outcome: reconciliationStatus === 'DISCREPANCY' ? 'DENIED' : 'SUCCESS',
    reason:
      nextStatus === 'CLOSED'
        ? `مطابقة إغلاق خارجي لمركز ${position.symbol}`
        : `مطابقة إغلاق جزئي خارجي لمركز ${position.symbol} (المتبقي ${nextRemaining})`,
    meta: {
      symbol: position.symbol,
      exitPx,
      matchedExitQty,
      deltaClosedQty,
      addedPnl,
      exitFees,
      deltaFundingFeeUsdt,
      feeUnknown,
      reconciliationStatus,
    },
  });

  return updatedPos;
}

async function executeVerifiedClose(
  params: {
    userId: string;
    position: LivePositionRecord;
    reason?: string;
    isEmergency?: boolean;
    maxAttempts?: number;
    preserveProtectionStatusOnSlFail?: boolean;
  },
  fetchImpl?: HttpFetchLike
): Promise<{
  ok: boolean;
  error?: string;
  position?: LivePositionRecord;
  order?: LiveOrderRecord;
}> {
  const { userId, reason, isEmergency = false } = params;
  let pos = params.position;

  if (!isLivePositionActive(pos.status)) {
    return { ok: false, error: 'المركز الحقيقي غير نشط أو مغلق بالفعل', position: pos };
  }
  const closingAgeMs = pos.meta?.closingStartedAt
    ? Date.now() - new Date(pos.meta.closingStartedAt).getTime()
    : 0;
  const isFreshRemoteClosing = pos.status === 'CLOSING' && closingAgeMs >= 0 && closingAgeMs < 90_000;
  if (activeCloseLocks.has(pos.id) || isFreshRemoteClosing) {
    return { ok: false, error: 'عملية إغلاق هذا المركز قيد التنفيذ والتأكيد بالفعل', position: pos };
  }

  activeCloseLocks.add(pos.id);
  try {
    const dec = await platformRepo.getConnectionWithDecryptedSecrets(userId, pos.connectionId);
    if (!dec) {
      return { ok: false, error: 'بيانات اتصال المنصة غير متوفرة لإغلاق المركز', position: pos };
    }

    const adapter = resolveExchangeAdapter(dec.connection.exchange, dec.connection.marketType, fetchImpl);
    const creds: ExchangeCredentials = {
      apiKey: dec.apiKey,
      apiSecret: dec.apiSecret,
      isTestnet: dec.connection.isTestnet,
    };
    const rules = await adapter.fetchSymbolRules(pos.symbol, creds);

    // Mark CLOSING before network IO so concurrent loops/clicks cannot race
    pos = {
      ...pos,
      status: 'CLOSING',
      meta: { ...(pos.meta || {}), closingStartedAt: new Date().toISOString() },
    };
    await platformRepo.saveLivePosition(pos);

    // Helper: inspect authoritative live exchange position for Futures
    const fetchLiveExchangePos = async (): Promise<{
      known: boolean;
      qty: number;
      entryPrice?: number;
      markPrice?: number;
    }> => {
      if (dec.connection.marketType !== 'futures') return { known: false, qty: pos.remainingQty };
      try {
        const exList: ExchangePositionSnapshot[] = await adapter.fetchOpenPositions(creds);
        const match = exList.find((ep) => ep.symbol === pos.symbol && ep.side === pos.side);
        return {
          known: true,
          qty: match ? roundQty(match.qty) : 0,
          entryPrice: match?.entryPrice,
          markPrice: match?.markPrice,
        };
      } catch {
        return { known: false, qty: pos.remainingQty };
      }
    };

    const existingOrders = await platformRepo.listLiveOrders(userId, 200);
    const knownEntryOrderIds = new Set<string>();
    for (const o of existingOrders) {
      if (o.connectionId === pos.connectionId && o.symbol === pos.symbol && o.purpose === 'ENTRY' && o.exchangeOrderId) {
        knownEntryOrderIds.add(String(o.exchangeOrderId));
      }
    }
    if (pos.meta?.entryOrderId) {
      const eOrd = existingOrders.find((o) => o.id === pos.meta?.entryOrderId);
      if (eOrd?.exchangeOrderId) knownEntryOrderIds.add(String(eOrd.exchangeOrderId));
    }

    // 1. Check previous unverified close clientOrderId first (disconnect recovery without duplicate orders)
    let recoveryHandledOrder: LiveOrderRecord | undefined;
    const prevPendingCloseCid = pos.meta?.lastCloseClientOrderId ? String(pos.meta.lastCloseClientOrderId) : null;
    if (prevPendingCloseCid) {
      const priorOrd = existingOrders.find((o) => o.clientOrderId === prevPendingCloseCid);
      if (priorOrd && !['REJECTED', 'CANCELED', 'EXPIRED', 'FILLED'].includes(priorOrd.status)) {
        const snap = await adapter
          .getOrderStatus(creds, {
            symbol: pos.symbol,
            exchangeOrderId: priorOrd.exchangeOrderId,
            clientOrderId: priorOrd.clientOrderId,
          })
          .catch(() => null);
        if (snap && (snap.executedQty > priorOrd.executedQty || snap.status === 'FILLED')) {
          const updatedPrior: LiveOrderRecord = {
            ...priorOrd,
            exchangeOrderId: snap.exchangeOrderId || priorOrd.exchangeOrderId,
            status: snap.status,
            executedQty: snap.executedQty,
            avgPrice: snap.avgPrice ?? priorOrd.avgPrice,
            filledAvgPrice: snap.avgPrice ?? priorOrd.filledAvgPrice,
            feeUsdt: snap.feeUsdt,
            feeUnknown: Boolean(snap.feeUnknown),
            rawStatus: snap.rawStatus,
            updatedAt: new Date().toISOString(),
          };
          await platformRepo.saveLiveOrder(updatedPrior);
          recoveryHandledOrder = updatedPrior;

          const deltaQty = Math.max(0, snap.executedQty - priorOrd.executedQty);
          if (deltaQty > QTY_EPS) {
            const fillPx = snap.avgPrice || pos.markPrice || pos.entryPrice;
            const dir = pos.side === 'LONG' ? 1 : -1;
            const deltaFee = Math.max(0, snap.feeUsdt - priorOrd.feeUsdt);
            const deltaPnl = dir * (fillPx - pos.entryPrice) * deltaQty - deltaFee;
            pos = {
              ...pos,
              remainingQty: Math.max(0, roundQty(pos.remainingQty - deltaQty)),
              markPrice: fillPx,
              realizedPnlUsdt: roundMoney(pos.realizedPnlUsdt + deltaPnl),
              feesUsdt: roundMoney(pos.feesUsdt + deltaFee),
              feeUnknown: Boolean(pos.feeUnknown || snap.feeUnknown),
            };
          }
        }
      }
    }

    // Check live exchange state before sending any MARKET order
    let liveExBefore = await fetchLiveExchangePos();
    if (liveExBefore.known && liveExBefore.qty <= QTY_EPS && pos.remainingQty > QTY_EPS) {
      // Position does NOT exist on exchange anymore (and if params didn't just close it, reconcile externally)
      if (recoveryHandledOrder && nearlyZeroQty(pos.remainingQty)) {
        await cancelExchangeOrdersSafe({
          adapter,
          creds,
          symbol: pos.symbol,
          orderIds: [pos.slOrderId, pos.tpOrderId, ...(pos.tpOrderIds || [])],
        });
        const closedPos: LivePositionRecord = {
          ...pos,
          status: 'CLOSED',
          remainingQty: 0,
          unrealizedPnlUsdt: 0,
          reconciliationStatus: pos.feeUnknown ? 'NEEDS_RECONCILIATION' : 'SYNCED',
          closedAt: new Date().toISOString(),
          meta: { ...(pos.meta || {}), closeReason: reason || 'إغلاق متحقق بعد الاستعادة' },
        };
        await platformRepo.saveLivePosition(closedPos);
        return { ok: true, position: closedPos, order: recoveryHandledOrder };
      }

      if (!params.preserveProtectionStatusOnSlFail) {
        const reconciled = await reconcileExternalClose({
          userId,
          position: pos,
          adapter,
          creds,
          deltaClosedQty: pos.remainingQty,
          remainingOnExchange: 0,
          isPartial: false,
          knownEntryOrderIds,
          rules,
          connection: dec.connection,
          fetchImpl,
        });
        return { ok: true, position: reconciled, order: recoveryHandledOrder };
      }
    }

    if (liveExBefore.known && liveExBefore.qty > QTY_EPS && liveExBefore.qty + QTY_EPS < pos.remainingQty) {
      pos = {
        ...pos,
        remainingQty: liveExBefore.qty,
      };
    }

    const closeSide: 'BUY' | 'SELL' = pos.side === 'LONG' ? 'SELL' : 'BUY';
    const maxAttempts = Math.max(1, params.maxAttempts ?? (isEmergency ? 3 : 1));
    let lastOrderRec: LiveOrderRecord | undefined = recoveryHandledOrder;
    let lastError = '';
    let cumulativeExecThisRun = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (nearlyZeroQty(pos.remainingQty)) break;
      const targetCloseQty = safeCloseQty(
        liveExBefore.known && liveExBefore.qty > QTY_EPS ? liveExBefore.qty : pos.remainingQty,
        rules
      );
      if (nearlyZeroQty(targetCloseQty)) break;

      const cidPrefix = isEmergency ? 'emcls' : 'cls';
      const clientOrderId = `${cidPrefix}_${pos.id.slice(-6)}_${attempt}_${Date.now().toString(36)}`.slice(0, 32);

      // Persist clientOrderId on position before outbound call for crash/disconnect deduplication
      pos = {
        ...pos,
        meta: { ...(pos.meta || {}), lastCloseClientOrderId: clientOrderId },
      };
      await platformRepo.saveLivePosition(pos);

      const res = await adapter.placeOrder(creds, {
        symbol: pos.symbol,
        side: closeSide,
        positionSide: pos.side,
        orderType: 'MARKET',
        qty: targetCloseQty,
        reduceOnly: true,
        clientOrderId,
        leverage: pos.leverage,
        rules,
      });

      let verifiedStatus = res.ok ? res.status : 'REJECTED';
      let verifiedExecQty = res.executedQty;
      let verifiedAvgPrice = res.avgPrice;
      let verifiedFeeUsdt = res.feeUsdt;
      let verifiedFeeUnknown = Boolean(res.feeUnknown);
      let verifiedOrderId = res.exchangeOrderId ?? null;
      let verifiedRawStatus = res.rawStatus ?? null;
      let verifiedError = res.error ?? null;

      // Always verify actual fill state via getOrderStatus (especially if not FILLED or if network ambiguous)
      if (!res.ok || res.status !== 'FILLED' || res.executedQty + QTY_EPS < targetCloseQty) {
        const snap = await adapter
          .getOrderStatus(creds, {
            symbol: pos.symbol,
            exchangeOrderId: verifiedOrderId,
            clientOrderId,
          })
          .catch(() => null);
        if (snap) {
          verifiedOrderId = snap.exchangeOrderId || verifiedOrderId;
          verifiedStatus = snap.status;
          verifiedExecQty = Math.max(verifiedExecQty, snap.executedQty);
          verifiedAvgPrice = snap.avgPrice ?? verifiedAvgPrice;
          verifiedFeeUsdt = snap.feeUsdt > 0 ? snap.feeUsdt : verifiedFeeUsdt;
          verifiedFeeUnknown = Boolean(snap.feeUnknown || verifiedFeeUnknown);
          verifiedRawStatus = snap.rawStatus || verifiedRawStatus;
          if (snap.executedQty > QTY_EPS || snap.status === 'FILLED') {
            verifiedError = null;
          }
        }
      }

      const orderRec: LiveOrderRecord = {
        id: `lord-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
        userId,
        connectionId: pos.connectionId,
        exchange: pos.exchange,
        marketType: pos.marketType,
        symbol: pos.symbol,
        clientOrderId,
        exchangeOrderId: verifiedOrderId,
        side: closeSide,
        orderType: 'MARKET',
        purpose: 'CLOSE',
        status: verifiedStatus,
        qty: targetCloseQty,
        executedQty: verifiedExecQty,
        avgPrice: verifiedAvgPrice,
        filledAvgPrice: verifiedAvgPrice,
        feeUsdt: verifiedFeeUsdt,
        feeUnknown: verifiedFeeUnknown,
        rawStatus: verifiedRawStatus,
        errorMessage: verifiedError,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await platformRepo.saveLiveOrder(orderRec);
      lastOrderRec = orderRec;

      // Check exchange position snapshot after the order attempt
      const liveExAfter = await fetchLiveExchangePos();

      if (verifiedExecQty <= QTY_EPS) {
        lastError =
          verifiedError ||
          (res.ok
            ? `أصدرت المنصة حالة ${verifiedStatus} دون تنفيذ فعلي (executedQty = 0)`
            : 'فشل أمر الإغلاق على المنصة');
        liveExBefore = liveExAfter;
        continue;
      }

      cumulativeExecThisRun += verifiedExecQty;

      // Compute verified post-execution remaining quantity
      let nextRemaining: number;
      if (liveExAfter.known && liveExAfter.qty > QTY_EPS) {
        // Exchange authoritatively still has open contracts
        nextRemaining = liveExAfter.qty;
      } else {
        const expectedLeft = roundQty(Math.max(0, pos.remainingQty - verifiedExecQty));
        if (verifiedStatus === 'PARTIALLY_FILLED' && verifiedExecQty + qtyTolerance(verifiedExecQty, pos.remainingQty) < pos.remainingQty) {
          nextRemaining = expectedLeft;
        } else if (liveExAfter.known && liveExAfter.qty <= QTY_EPS && (verifiedStatus === 'FILLED' || expectedLeft <= qtyTolerance(verifiedExecQty, pos.remainingQty))) {
          nextRemaining = 0;
        } else {
          nextRemaining = expectedLeft;
        }
      }

      const exitPx = verifiedAvgPrice || pos.markPrice || pos.entryPrice;
      const dir = pos.side === 'LONG' ? 1 : -1;
      const realizedDelta = dir * (exitPx - pos.entryPrice) * verifiedExecQty - verifiedFeeUsdt;

      const { deltaFundingFeeUsdt, nextReconciledMap } = await fetchFundingDeltaSince({
        adapter,
        creds,
        position: pos,
      });

      pos = {
        ...pos,
        remainingQty: nextRemaining,
        markPrice: exitPx,
        realizedPnlUsdt: roundMoney(pos.realizedPnlUsdt + realizedDelta - deltaFundingFeeUsdt),
        unrealizedPnlUsdt: nextRemaining > QTY_EPS ? roundMoney(dir * (exitPx - pos.entryPrice) * nextRemaining) : 0,
        feesUsdt: roundMoney(pos.feesUsdt + verifiedFeeUsdt),
        fundingFeesUsdt: roundMoney((pos.fundingFeesUsdt || 0) + deltaFundingFeeUsdt),
        feeUnknown: Boolean(pos.feeUnknown || verifiedFeeUnknown),
        meta: {
          ...(pos.meta || {}),
          reconciledFundingIds: nextReconciledMap,
          lastCloseOrderId: orderRec.id,
        },
      };

      liveExBefore = liveExAfter;
      if (nearlyZeroQty(pos.remainingQty)) {
        break;
      }

      lastError = `تم تنفيذ إغلاق جزئي (${roundQty(verifiedExecQty)}) — الكمية المتبقية المفتوحة ${pos.remainingQty}`;
    }

    // Reconcile final post-loop state
    if (nearlyZeroQty(pos.remainingQty) && (cumulativeExecThisRun > QTY_EPS || recoveryHandledOrder)) {
      // ONLY cancel SL/TP AFTER confirming full close!
      await cancelExchangeOrdersSafe({
        adapter,
        creds,
        symbol: pos.symbol,
        orderIds: [pos.slOrderId, pos.tpOrderId, ...(pos.tpOrderIds || [])],
      });

      const closedPos: LivePositionRecord = {
        ...pos,
        status: 'CLOSED',
        remainingQty: 0,
        unrealizedPnlUsdt: 0,
        protectionStatus: params.preserveProtectionStatusOnSlFail ? pos.protectionStatus : pos.protectionStatus,
        reconciliationStatus: pos.feeUnknown ? 'NEEDS_RECONCILIATION' : 'SYNCED',
        reconciliationNote: pos.feeUnknown ? 'بعض رسوم الإغلاق غير مقومة بـ USDT' : null,
        closedAt: new Date().toISOString(),
        meta: {
          ...(pos.meta || {}),
          closeReason: reason || 'إغلاق يدوي متحقق على المنصة',
          lastCloseClientOrderId: null,
        },
      };
      await platformRepo.saveLivePosition(closedPos);
      await emitLivePositionTelemetry({
        pos: closedPos,
        isClosed: true,
        outcome: isEmergency ? 'LIVE_EMERGENCY_CLOSED' : 'LIVE_CLOSED',
        closeReason: String(closedPos.meta?.closeReason || reason || 'إغلاق حقيقي متحقق'),
      });

      await platformRepo.appendAuditLog({
        actorUserId: userId,
        actorRole: 'user',
        action: isEmergency ? 'LIVE_EMERGENCY_POSITION_CLOSED' : 'LIVE_POSITION_CLOSED',
        targetType: 'live_position',
        targetId: pos.id,
        outcome: 'SUCCESS',
        reason: reason || `إغلاق مركز حقيقي متحقق ${pos.symbol}`,
        meta: {
          exitPx: closedPos.markPrice,
          realizedPnlUsdt: closedPos.realizedPnlUsdt,
          feesUsdt: closedPos.feesUsdt,
          fundingFeesUsdt: closedPos.fundingFeesUsdt,
          feeUnknown: closedPos.feeUnknown,
        },
      });

      const reasonTxt = String(reason || closedPos.meta?.closeReason || '');
      const isSl = /وقف|SL/i.test(reasonTxt);
      const isTp = /هدف|ربح|TP/i.test(reasonTxt);
      const closedEventType: 'SL_HIT' | 'TP_HIT' | 'TRADE_CLOSE' = isSl
        ? 'SL_HIT'
        : isTp
          ? 'TP_HIT'
          : 'TRADE_CLOSE';
      const pnlVal = Number(closedPos.realizedPnlUsdt || 0);
      await emitAlert({
        userId,
        eventType: closedEventType,
        severity: pnlVal >= 0 ? 'success' : 'danger',
        symbol: pos.symbol,
        title: isSl
          ? `وقف خسارة LIVE — ${pos.symbol}`
          : isTp
            ? `تحقق هدف LIVE — ${pos.symbol}`
            : `إغلاق صفقة LIVE — ${pos.symbol}`,
        body: `${pos.exchange.toUpperCase()} (${pos.side}) · خروج ${closedPos.markPrice} · الصافي ${pnlVal >= 0 ? '+' : ''}${pnlVal.toFixed(2)} USDT`,
      }).catch(() => undefined);

      return { ok: true, position: closedPos, order: lastOrderRec };
    }

    // Failed to close completely (0-fill OR partial fill left open qty!)
    const partialClosed = cumulativeExecThisRun > QTY_EPS && pos.remainingQty > QTY_EPS;
    const nextStatus: LivePositionStatus = isEmergency
      ? 'EMERGENCY'
      : partialClosed
        ? 'PARTIALLY_CLOSED'
        : 'CLOSE_FAILED';

    let failedOrPartialPos: LivePositionRecord = {
      ...pos,
      status: nextStatus,
      closedAt: null,
      meta: {
        ...(pos.meta || {}),
        lastCloseError: lastError || 'لم يؤكد التنفيذ الكامل على المنصة',
        lastCloseClientOrderId: null,
      },
    };
    await platformRepo.saveLivePosition(failedOrPartialPos);

    // If partial close reduced remainingQty on Futures, upgrade SL to cover remainingQty (NEVER cancel old SL first)
    if (partialClosed && dec.connection.marketType === 'futures' && failedOrPartialPos.stopLoss && failedOrPartialPos.stopLoss > 0) {
      const slResize = await synchronizePositionProtection({
        userId,
        position: failedOrPartialPos,
        connection: dec.connection,
        adapter,
        creds,
        rules,
        fetchImpl,
        isAdditionalFillUpgrade: true,
      });
      failedOrPartialPos = slResize.position;
    }

    await platformRepo.appendAuditLog({
      actorUserId: userId,
      actorRole: 'user',
      action: partialClosed ? 'LIVE_POSITION_PARTIALLY_CLOSED' : 'LIVE_POSITION_CLOSE_FAILED',
      targetType: 'live_position',
      targetId: pos.id,
      outcome: 'ERROR',
      reason: lastError || `تعذر تأكيد الإغلاق الكامل لـ ${pos.symbol} (المتبقي: ${failedOrPartialPos.remainingQty})`,
      meta: {
        status: nextStatus,
        remainingQty: failedOrPartialPos.remainingQty,
        executedThisRun: cumulativeExecThisRun,
        isEmergency,
      },
    });

    if (partialClosed || isEmergency) {
      await emitAlert({
        userId,
        eventType: 'ENGINE_ERROR',
        severity: 'danger',
        symbol: pos.symbol,
        title: partialClosed
          ? `إغلاق جزئي فقط لمركز ${pos.symbol}`
          : `فشل الإغلاق الحقيقي لمركز ${pos.symbol}`,
        body: `المركز ما يزال مفتوحاً بكمية ${failedOrPartialPos.remainingQty} (${failedOrPartialPos.status}). السبب: ${lastError}`,
      }).catch(() => undefined);
    }

    return {
      ok: false,
      error: lastError || `المركز ما يزال مفتوحاً (${failedOrPartialPos.remainingQty}) — الحالة: ${failedOrPartialPos.status}`,
      position: failedOrPartialPos,
      order: lastOrderRec,
    };
  } finally {
    activeCloseLocks.delete(pos.id);
  }
}

async function healBinanceWithdrawPermissionIfCleared(
  userId: string,
  dec: NonNullable<Awaited<ReturnType<typeof platformRepo.getConnectionWithDecryptedSecrets>>>,
  adapter: ReturnType<typeof resolveExchangeAdapter>,
  creds: ExchangeCredentials
): Promise<void> {
  if (
    dec.connection.exchange !== 'binance' ||
    dec.connection.isTestnet ||
    !dec.connection.permissions?.canWithdraw
  ) {
    return;
  }
  const checkFn = (adapter as any).fetchApiKeyRestrictions;
  if (typeof checkFn !== 'function') return;
  try {
    const restrictions = await checkFn.call(adapter, creds);
    if (restrictions && typeof restrictions.enableWithdrawals === 'boolean') {
      const nextCanWithdraw = Boolean(restrictions.enableWithdrawals);
      if (!nextCanWithdraw) {
        await platformRepo.updateConnectionStatus(userId, dec.connection.id, {
          status: 'CONNECTED',
          lastConnectedAt: new Date().toISOString(),
          lastError: null,
          permissions: {
            ...dec.connection.permissions,
            canWithdraw: false,
            warning: null,
          },
        });
      }
    }
  } catch {
    // Non-fatal permission refresh failure
  }
}

async function refreshLiveBalanceSnapshotOnly(
  userId: string,
  connectionId: string,
  fetchImpl?: HttpFetchLike
): Promise<LiveAccountSnapshot | null> {
  const dec = await platformRepo.getConnectionWithDecryptedSecrets(userId, connectionId);
  if (!dec) return null;
  const adapter = resolveExchangeAdapter(dec.connection.exchange, dec.connection.marketType, fetchImpl);
  const creds: ExchangeCredentials = {
    apiKey: dec.apiKey,
    apiSecret: dec.apiSecret,
    isTestnet: dec.connection.isTestnet,
  };
  const acct = await adapter.fetchAccountBalances(creds);
  if (!acct.ok) return null;

  await healBinanceWithdrawPermissionIfCleared(userId, dec, adapter, creds);

  let unrealizedPnlUsdt = acct.unrealizedPnlUsdt;
  if (dec.connection.marketType === 'spot' && unrealizedPnlUsdt === 0) {
    const posList = await platformRepo.listLivePositions(userId);
    const activeSpot = posList.filter(
      (p) => p.connectionId === connectionId && isLivePositionActive(p.status)
    );
    if (activeSpot.length > 0) {
      unrealizedPnlUsdt = roundMoney(
        activeSpot.reduce((s, p) => s + Number(p.unrealizedPnlUsdt || 0), 0)
      );
    }
  }

  const snapshot: LiveAccountSnapshot = {
    id: `snap-${connectionId}`,
    userId,
    connectionId,
    exchange: dec.connection.exchange,
    marketType: dec.connection.marketType,
    isTestnet: dec.connection.isTestnet,
    totalBalanceUsdt: acct.totalBalanceUsdt,
    availableBalanceUsdt: acct.availableBalanceUsdt,
    marginUsedUsdt: acct.marginUsedUsdt,
    unrealizedPnlUsdt,
    realizedPnlUsdt: acct.realizedPnlUsdt,
    assets: acct.assets,
    accountStatus: acct.accountStatus,
    lastSyncAt: new Date().toISOString(),
  };
  await platformRepo.saveLiveSnapshot(snapshot);
  return snapshot;
}

export const liveEngine = {
  async connectAndSaveExchange(
    params: {
      userId: string;
      exchange: ExchangeId;
      marketType: ExchangeMarketType;
      isTestnet: boolean;
      label?: string;
      apiKey: string;
      apiSecret: string;
      saveOnSuccess?: boolean;
      testOnly?: boolean;
    },
    fetchImpl?: HttpFetchLike
  ) {
    const access = await getUserAccessState(params.userId);
    if (!access.hasAccess) {
      return { ok: false, error: 'يتطلب اشتراكاً نشطاً لربط منصات التداول' };
    }
    if (!access.capabilities.allowedExchanges.includes(params.exchange)) {
      return { ok: false, error: `منصة ${params.exchange.toUpperCase()} غير مشمولة في باقتك الحالية` };
    }

    const exchange = params.exchange;
    if (exchange === 'mexc' && Boolean(params.isTestnet)) {
      return {
        ok: false,
        error: 'منصة MEXC لا تدعم بيئة Testnet — استخدم مفاتيح MEXC Mainnet أو اختر Binance Testnet للتجربة الحية',
      };
    }

    const apiKey = String(params.apiKey || '').trim();
    const apiSecret = String(params.apiSecret || '').trim();
    if (apiKey.length < 10 || apiSecret.length < 10) {
      return { ok: false, error: 'صيغة API Key أو Secret Key غير مكتملة' };
    }

    const adapter = resolveExchangeAdapter(params.exchange, params.marketType, fetchImpl);
    const testResult = await adapter.testConnection({
      apiKey,
      apiSecret,
      isTestnet: Boolean(params.isTestnet),
    });

    if (params.testOnly && !params.saveOnSuccess) {
      await platformRepo.appendAuditLog({
        actorUserId: params.userId,
        actorRole: access.profile.role,
        action: 'EXCHANGE_TEST_CONNECTION',
        targetType: 'exchange',
        targetId: `${params.exchange}:${params.marketType}`,
        outcome: testResult.ok ? 'SUCCESS' : 'ERROR',
        reason: testResult.error || 'اختبار اتصال منصة تداول',
      });
      return { ok: testResult.ok, testResult, connection: null };
    }

    if (!testResult.ok && !params.saveOnSuccess) {
      return { ok: false, testResult, error: testResult.error };
    }

    const conn = await platformRepo.upsertConnection({
      userId: params.userId,
      exchange: params.exchange,
      marketType: params.marketType,
      isTestnet: Boolean(params.isTestnet),
      label: params.label,
      apiKey,
      apiSecret,
      status: testResult.status,
      permissions: testResult.permissions,
      lastError: testResult.error ?? null,
      accountMeta: testResult.accountMeta,
    });

    let snapshot: LiveAccountSnapshot | null = null;
    if (testResult.ok) {
      const synced = await this.syncLiveAccount(params.userId, conn.id, fetchImpl);
      snapshot = synced.snapshot ?? null;
    }

    await platformRepo.appendAuditLog({
      actorUserId: params.userId,
      actorRole: access.profile.role,
      action: 'EXCHANGE_SAVE_CONNECTION',
      targetType: 'exchange_connection',
      targetId: conn.id,
      outcome: testResult.ok ? 'SUCCESS' : 'ERROR',
      reason: testResult.error || `حفظ اتصال ${params.exchange.toUpperCase()} (${conn.apiKeyMasked})`,
      meta: { exchange: params.exchange, marketType: params.marketType, isTestnet: params.isTestnet },
    });

    return { ok: testResult.ok, testResult, connection: conn, snapshot, error: testResult.error };
  },

  async retestConnection(userId: string, connectionId: string, fetchImpl?: HttpFetchLike) {
    const dec = await platformRepo.getConnectionWithDecryptedSecrets(userId, connectionId);
    if (!dec) return { ok: false, error: 'الاتصال غير موجود' };
    const adapter = resolveExchangeAdapter(dec.connection.exchange, dec.connection.marketType, fetchImpl);
    const testResult = await adapter.testConnection({
      apiKey: dec.apiKey,
      apiSecret: dec.apiSecret,
      isTestnet: dec.connection.isTestnet,
    });

    const updated = await platformRepo.updateConnectionStatus(userId, connectionId, {
      status: testResult.status,
      permissions: testResult.permissions,
      lastConnectedAt: testResult.ok ? new Date().toISOString() : dec.connection.lastConnectedAt,
      lastError: testResult.error ?? null,
      accountMeta: testResult.accountMeta || dec.connection.accountMeta,
    });

    let snapshot: LiveAccountSnapshot | null = null;
    if (testResult.ok) {
      const synced = await this.syncLiveAccount(userId, connectionId, fetchImpl);
      snapshot = synced.snapshot ?? null;
    }

    await platformRepo.appendAuditLog({
      actorUserId: userId,
      actorRole: 'user',
      action: 'EXCHANGE_RETEST',
      targetType: 'exchange_connection',
      targetId: connectionId,
      outcome: testResult.ok ? 'SUCCESS' : 'ERROR',
      reason: testResult.error || 'إعادة فحص اتصال المنصة',
    });

    return { ok: testResult.ok, testResult, connection: updated, snapshot, error: testResult.error };
  },

  async disconnectExchange(userId: string, connectionId: string) {
    const liveCfg = await platformRepo.getLiveSettings(userId);
    if (liveCfg.activeConnectionId === connectionId) {
      liveCfg.activeConnectionId = null;
      if (liveCfg.tradingMode === 'LIVE') {
        liveCfg.tradingMode = 'PAPER';
        liveCfg.liveConfirmedAt = null;
        liveCfg.autoTradeEnabled = false;
      }
      await platformRepo.saveLiveSettings(liveCfg);
    }
    const deleted = await platformRepo.deleteConnection(userId, connectionId);
    await platformRepo.appendAuditLog({
      actorUserId: userId,
      actorRole: 'user',
      action: 'EXCHANGE_DISCONNECT',
      targetType: 'exchange_connection',
      targetId: connectionId,
      outcome: deleted ? 'SUCCESS' : 'ERROR',
      reason: deleted ? 'فصل وحذف مفاتيح المنصة المشفرة بأمان' : 'الاتصال غير موجود',
    });
    return { ok: deleted, liveSettings: liveCfg };
  },

  async syncOpenOrdersAndPositions(userId: string, fetchImpl?: HttpFetchLike) {
    const [liveCfg, orders, positions] = await Promise.all([
      platformRepo.getLiveSettings(userId),
      platformRepo.listLiveOrders(userId, 200),
      platformRepo.listLivePositions(userId),
    ]);

    const activeOrders = orders.filter(
      (o) =>
        o.status === 'CREATED' ||
        o.status === 'SUBMITTED' ||
        o.status === 'NEW' ||
        o.status === 'PARTIALLY_FILLED'
    );
    if (!activeOrders.length) return { updated: 0 };

    let updatedCount = 0;
    const now = Date.now();
    const credsCache = new Map<string, Awaited<ReturnType<typeof platformRepo.getConnectionWithDecryptedSecrets>>>();

    const applyOrderFillToPosition = async (
      ord: LiveOrderRecord,
      newExecQty: number,
      avgPrice: number | null,
      feeUsdt: number,
      feeUnknown: boolean,
      dec: NonNullable<Awaited<ReturnType<typeof platformRepo.getConnectionWithDecryptedSecrets>>>,
      adapter: ExchangeAdapter,
      isOrderStillOpenOnExchange: boolean
    ) => {
      if (ord.purpose !== 'ENTRY' || !(newExecQty > QTY_EPS)) return;
      const fillPx = avgPrice || ord.avgPrice || ord.price || 0;
      if (!(fillPx > 0)) return;

      const creds: ExchangeCredentials = {
        apiKey: dec.apiKey,
        apiSecret: dec.apiSecret,
        isTestnet: dec.connection.isTestnet,
      };
      const rules = await adapter.fetchSymbolRules(ord.symbol, creds);

      const existingPos = positions.find(
        (p) =>
          p.connectionId === ord.connectionId &&
          p.symbol === ord.symbol &&
          isLivePositionActive(p.status) &&
          p.meta?.entryOrderId === ord.id
      );

      if (existingPos) {
        const closedAlready = Math.max(0, existingPos.qty - existingPos.remainingQty);
        const qtyChanged = Math.abs(newExecQty - existingPos.qty) > QTY_EPS;
        const feeChanged = Math.abs(feeUsdt - existingPos.feesUsdt) > 1e-8;
        if (!qtyChanged && !feeChanged) return;

        // Weighted average entry price across previous fills and incremental fills
        const prevQty = existingPos.qty;
        const deltaExec = Math.max(0, newExecQty - prevQty);
        let nextEntryPrice = fillPx;
        if (avgPrice && avgPrice > 0) {
          // If adapter returned cumulative order avgPrice directly, prefer it when it covers all fills
          nextEntryPrice = avgPrice;
        } else if (deltaExec > QTY_EPS && newExecQty > QTY_EPS) {
          nextEntryPrice = (existingPos.entryPrice * prevQty + fillPx * deltaExec) / newExecQty;
        }

        const nextRemaining = Math.max(0, roundQty(newExecQty - closedAlready));
        const lev = Math.max(1, existingPos.leverage || 1);
        let updatedPos: LivePositionRecord = {
          ...existingPos,
          qty: roundQty(newExecQty),
          remainingQty: nextRemaining,
          entryPrice: nextEntryPrice,
          marginUsdt: roundMoney((nextRemaining * nextEntryPrice) / lev),
          feesUsdt: roundMoney(feeUsdt),
          feeUnknown: Boolean(existingPos.feeUnknown || feeUnknown),
        };
        await platformRepo.saveLivePosition(updatedPos);
        const idx = positions.findIndex((p) => p.id === existingPos.id);
        if (idx >= 0) positions[idx] = updatedPos;

        // Whenever active qty changes or protectedQty < remainingQty on Futures, upgrade SL BEFORE canceling old SL!
        if (
          dec.connection.marketType === 'futures' &&
          nextRemaining > QTY_EPS &&
          (updatedPos.protectedQty == null || updatedPos.protectedQty + qtyTolerance(updatedPos.protectedQty, nextRemaining) < nextRemaining)
        ) {
          const syncProt = await synchronizePositionProtection({
            userId,
            position: updatedPos,
            connection: dec.connection,
            adapter,
            creds,
            rules,
            fetchImpl,
            pendingEntryOrderId: isOrderStillOpenOnExchange ? ord.exchangeOrderId : null,
            pendingEntryClientOrderId: isOrderStillOpenOnExchange ? ord.clientOrderId : null,
            isAdditionalFillUpgrade: true,
          });
          if (idx >= 0) positions[idx] = syncProt.position;
        }
        return;
      }

      const planMeta = (ord.meta || {}) as Record<string, any>;
      const posSide: 'LONG' | 'SHORT' = ord.side === 'BUY' ? 'LONG' : 'SHORT';
      const lev = Number(planMeta.leverage || liveCfg.maxLeverage || 3);
      const createdPos: LivePositionRecord = {
        id: `lpos-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
        userId,
        connectionId: dec.connection.id,
        exchange: dec.connection.exchange,
        marketType: dec.connection.marketType,
        isTestnet: dec.connection.isTestnet,
        symbol: ord.symbol,
        side: posSide,
        status: 'OPEN',
        qty: roundQty(newExecQty),
        remainingQty: roundQty(newExecQty),
        entryPrice: fillPx,
        markPrice: fillPx,
        stopLoss: planMeta.stopLoss != null ? Number(planMeta.stopLoss) : null,
        takeProfit: planMeta.takeProfit != null ? Number(planMeta.takeProfit) : null,
        liqPrice: planMeta.liqPrice != null ? Number(planMeta.liqPrice) : null,
        leverage: lev,
        marginUsdt: lev > 0 ? roundMoney((newExecQty * fillPx) / lev) : roundMoney(newExecQty * fillPx),
        unrealizedPnlUsdt: 0,
        realizedPnlUsdt: 0,
        feesUsdt: roundMoney(feeUsdt),
        feeUnknown,
        protectionStatus: dec.connection.marketType === 'futures' ? 'PROTECTION_PENDING' : 'SPOT_SOFTWARE_GUARD',
        protectedQty: dec.connection.marketType === 'spot' ? roundQty(newExecQty) : 0,
        priceSource: `${dec.connection.exchange}:${dec.connection.marketType}`,
        strategyMode: String(planMeta.strategyMode || 'early'),
        score: Number(planMeta.score || 0),
        managedAfterLiveOff: liveCfg.manageOpenOnLiveOff,
        reconciliationStatus: feeUnknown ? 'NEEDS_RECONCILIATION' : 'SYNCED',
        openedAt: new Date().toISOString(),
        meta: {
          entryOrderId: ord.id,
          source: planMeta.source || 'LIMIT_FILL',
          timeframe: planMeta.timeframe || '15m',
          regime: planMeta.regime || 'range',
          confirmFactors: Array.isArray(planMeta.confirmFactors) ? planMeta.confirmFactors : [],
          missingConfirmations: Array.isArray(planMeta.missingConfirmations) ? planMeta.missingConfirmations : [],
          scoreBreakdown: planMeta.scoreBreakdown || {},
          distanceMovedPct: Number(planMeta.distanceMovedPct || 0),
          earlyReason: String(planMeta.earlyReason || ''),
          entryKind: planMeta.entryKind || 'CONFIRMED_ENTRY',
          rawScore: Number(planMeta.rawScore || planMeta.score || 0),
          signalPrice: Number(planMeta.signalPrice || fillPx),
        },
      };
      await platformRepo.saveLivePosition(createdPos);
      positions.unshift(createdPos);
      await emitLivePositionTelemetry({ pos: createdPos, isClosed: false });

      if (dec.connection.marketType === 'futures' && createdPos.stopLoss && createdPos.stopLoss > 0) {
        const protRes = await synchronizePositionProtection({
          userId,
          position: createdPos,
          connection: dec.connection,
          adapter,
          creds,
          rules,
          fetchImpl,
          pendingEntryOrderId: isOrderStillOpenOnExchange ? ord.exchangeOrderId : null,
          pendingEntryClientOrderId: isOrderStillOpenOnExchange ? ord.clientOrderId : null,
          isAdditionalFillUpgrade: false,
        });
        positions[0] = protRes.position;
      }

      await emitAlert({
        userId,
        eventType: 'TRADE_OPEN',
        severity: 'success',
        symbol: ord.symbol,
        title: `تنفيذ أمر LIMIT حقيقى LIVE — ${posSide} ${ord.symbol}`,
        body: `${dec.connection.exchange.toUpperCase()} · دخول @ ${fillPx} · الكمية ${roundQty(newExecQty)}${createdPos.stopLoss ? ` · وقف ${createdPos.stopLoss}` : ''}`,
      }).catch(() => undefined);
    };

    for (const ord of activeOrders) {
      let dec = credsCache.get(ord.connectionId);
      if (dec === undefined) {
        dec = await platformRepo.getConnectionWithDecryptedSecrets(userId, ord.connectionId);
        credsCache.set(ord.connectionId, dec);
      }
      if (!dec) continue;

      const adapter = resolveExchangeAdapter(dec.connection.exchange, dec.connection.marketType, fetchImpl);
      const creds: ExchangeCredentials = {
        apiKey: dec.apiKey,
        apiSecret: dec.apiSecret,
        isTestnet: dec.connection.isTestnet,
      };

      const snap = await adapter.getOrderStatus(creds, {
        symbol: ord.symbol,
        exchangeOrderId: ord.exchangeOrderId,
        clientOrderId: ord.clientOrderId,
      });

      if (snap) {
        const prevExec = ord.executedQty;
        const newExec = snap.executedQty;
        const avgPrice = snap.avgPrice ?? ord.avgPrice ?? null;
        const feeUsdt = snap.feeUsdt;
        const feeUnknown = Boolean(snap.feeUnknown);

        let nextStatus = snap.status;
        if (nextStatus === 'FILLED' || newExec > prevExec + QTY_EPS) {
          const stillOpenOnEx = nextStatus === 'PARTIALLY_FILLED' || nextStatus === 'NEW';
          await applyOrderFillToPosition(ord, newExec, avgPrice, feeUsdt, feeUnknown, dec, adapter, stillOpenOnEx);
        }

        const isExpiredEntry =
          ord.purpose === 'ENTRY' &&
          ord.orderType === 'LIMIT' &&
          ord.expiresAt &&
          now > new Date(ord.expiresAt).getTime() &&
          nextStatus !== 'FILLED' &&
          nextStatus !== 'CANCELED' &&
          nextStatus !== 'REJECTED' &&
          nextStatus !== 'EXPIRED';

        if (isExpiredEntry) {
          await platformRepo.saveLiveOrder({ ...ord, status: 'CANCEL_PENDING', updatedAt: new Date().toISOString() });
          const cancelRes = await adapter.cancelOrder(creds, {
            symbol: ord.symbol,
            exchangeOrderId: ord.exchangeOrderId,
            clientOrderId: ord.clientOrderId,
          });
          // Re-verify final state to guard against cancel-vs-fill race
          const postCancelSnap = await adapter.getOrderStatus(creds, {
            symbol: ord.symbol,
            exchangeOrderId: ord.exchangeOrderId,
            clientOrderId: ord.clientOrderId,
          });
          if (postCancelSnap && (postCancelSnap.status === 'FILLED' || postCancelSnap.executedQty > newExec + QTY_EPS)) {
            await applyOrderFillToPosition(
              ord,
              postCancelSnap.executedQty,
              postCancelSnap.avgPrice ?? avgPrice,
              postCancelSnap.feeUsdt,
              Boolean(postCancelSnap.feeUnknown),
              dec,
              adapter,
              postCancelSnap.status === 'PARTIALLY_FILLED'
            );
            nextStatus = postCancelSnap.status;
          } else if (cancelRes.ok || postCancelSnap?.status === 'CANCELED' || postCancelSnap?.status === 'EXPIRED') {
            nextStatus = 'EXPIRED';
            await platformRepo.appendAuditLog({
              actorUserId: userId,
              actorRole: 'user',
              action: 'LIVE_LIMIT_ORDER_EXPIRED',
              targetType: 'live_order',
              targetId: ord.id,
              outcome: 'SUCCESS',
              reason: `انتهت صلاحية أمر LIMIT المعلق لـ ${ord.symbol} وتم إلغاؤه وتأكيده على المنصة`,
            });
            await emitAlert({
              userId,
              eventType: 'INFO',
              severity: 'warning',
              symbol: ord.symbol,
              title: `انتهاء أمر معلق LIVE — ${ord.symbol}`,
              body: `انتهت صلاحية أمر LIMIT (${ord.side}) على ${dec.connection.exchange.toUpperCase()} دون تنفيذ وتم إلغاؤه.`,
            }).catch(() => undefined);
          }
        }

        const nextOrd: LiveOrderRecord = {
          ...ord,
          status: nextStatus,
          executedQty: newExec,
          avgPrice,
          filledAvgPrice: avgPrice,
          feeUsdt,
          feeUnknown,
          rawStatus: snap.rawStatus || ord.rawStatus,
          updatedAt: new Date().toISOString(),
        };
        await platformRepo.saveLiveOrder(nextOrd);
        updatedCount++;
      } else if (
        ord.purpose === 'ENTRY' &&
        ord.orderType === 'LIMIT' &&
        ord.expiresAt &&
        now > new Date(ord.expiresAt).getTime() &&
        ord.status === 'NEW'
      ) {
        const cancelRes = await adapter.cancelOrder(creds, {
          symbol: ord.symbol,
          exchangeOrderId: ord.exchangeOrderId,
          clientOrderId: ord.clientOrderId,
        });
        if (cancelRes.ok) {
          await platformRepo.saveLiveOrder({
            ...ord,
            status: 'EXPIRED',
            rawStatus: cancelRes.status,
            updatedAt: new Date().toISOString(),
          });
          updatedCount++;
        }
      }
    }

    return { updated: updatedCount };
  },

  async syncLiveAccount(userId: string, connectionId?: string | null, fetchImpl?: HttpFetchLike) {
    const liveCfg = await platformRepo.getLiveSettings(userId);
    const targetConnId = connectionId || liveCfg.activeConnectionId;
    if (!targetConnId) {
      return { ok: false, error: 'لا يوجد اتصال محدد للمزامنة', snapshot: null as LiveAccountSnapshot | null };
    }

    const dec = await platformRepo.getConnectionWithDecryptedSecrets(userId, targetConnId);
    if (!dec) return { ok: false, error: 'الاتصال غير موجود', snapshot: null };

    const adapter = resolveExchangeAdapter(dec.connection.exchange, dec.connection.marketType, fetchImpl);
    const creds: ExchangeCredentials = {
      apiKey: dec.apiKey,
      apiSecret: dec.apiSecret,
      isTestnet: dec.connection.isTestnet,
    };

    const acct = await adapter.fetchAccountBalances(creds);
    if (!acct.ok) {
      await platformRepo.updateConnectionStatus(userId, targetConnId, {
        status: acct.status || 'CONNECTION_ERROR',
        lastError: acct.error || 'فشل مزامنة الرصيد',
      });
      return { ok: false, error: acct.error, snapshot: null };
    }

    await healBinanceWithdrawPermissionIfCleared(userId, dec, adapter, creds);

    await platformRepo.updateConnectionStatus(userId, targetConnId, {
      status: 'CONNECTED',
      lastConnectedAt: new Date().toISOString(),
      lastError: null,
    });

    let unrealizedPnlUsdt = acct.unrealizedPnlUsdt;
    if (dec.connection.marketType === 'spot' && unrealizedPnlUsdt === 0) {
      const posList = await platformRepo.listLivePositions(userId);
      const activeSpot = posList.filter(
        (p) => p.connectionId === targetConnId && isLivePositionActive(p.status)
      );
      if (activeSpot.length > 0) {
        unrealizedPnlUsdt = roundMoney(
          activeSpot.reduce((s, p) => s + Number(p.unrealizedPnlUsdt || 0), 0)
        );
      }
    }

    const snapshot: LiveAccountSnapshot = {
      id: `snap-${targetConnId}`,
      userId,
      connectionId: targetConnId,
      exchange: dec.connection.exchange,
      marketType: dec.connection.marketType,
      isTestnet: dec.connection.isTestnet,
      totalBalanceUsdt: acct.totalBalanceUsdt,
      availableBalanceUsdt: acct.availableBalanceUsdt,
      marginUsedUsdt: acct.marginUsedUsdt,
      unrealizedPnlUsdt,
      realizedPnlUsdt: acct.realizedPnlUsdt,
      assets: acct.assets,
      accountStatus: acct.accountStatus,
      lastSyncAt: new Date().toISOString(),
    };
    await platformRepo.saveLiveSnapshot(snapshot);

    // Sync open orders first so fills & expirations are reflected before position reconciliation
    await this.syncOpenOrdersAndPositions(userId, fetchImpl).catch(() => undefined);

    let exchangePositionsCount = 0;
    try {
      const [exPos, ordersAll, posAll] = await Promise.all([
        adapter.fetchOpenPositions(creds),
        platformRepo.listLiveOrders(userId, 200),
        platformRepo.listLivePositions(userId),
      ]);
      exchangePositionsCount = exPos.length;
      const localPos = posAll.filter(
        (p) => p.connectionId === targetConnId && isLivePositionActive(p.status)
      );

      const knownEntryOrderIds = new Set<string>();
      for (const o of ordersAll) {
        if (o.connectionId === targetConnId && o.purpose === 'ENTRY' && o.exchangeOrderId) {
          knownEntryOrderIds.add(String(o.exchangeOrderId));
        }
      }

      for (const ep of exPos) {
        const match = localPos.find((lp) => lp.symbol === ep.symbol && lp.side === ep.side);
        if (match) {
          const tol = qtyTolerance(ep.qty, match.remainingQty);
          // Partial external close detected: exchange qty shrunk meaningfully while position stayed open
          if (dec.connection.marketType === 'futures' && ep.qty + tol < match.remainingQty && ep.qty > QTY_EPS) {
            const rules = await adapter.fetchSymbolRules(match.symbol, creds);
            await reconcileExternalClose({
              userId,
              position: match,
              adapter,
              creds,
              deltaClosedQty: roundQty(match.remainingQty - ep.qty),
              remainingOnExchange: ep.qty,
              isPartial: true,
              knownEntryOrderIds,
              rules,
              connection: dec.connection,
              fetchImpl,
            });
          } else {
            const { deltaFundingFeeUsdt, nextReconciledMap } = await fetchFundingDeltaSince({
              adapter,
              creds,
              position: match,
            });
            await platformRepo.saveLivePosition({
              ...match,
              qty: Math.max(match.qty, ep.qty),
              remainingQty: ep.qty,
              markPrice: ep.markPrice || match.markPrice,
              liqPrice: ep.liqPrice ?? match.liqPrice,
              unrealizedPnlUsdt: ep.unrealizedPnlUsdt,
              marginUsdt: ep.marginUsdt || match.marginUsdt,
              fundingFeesUsdt: roundMoney((match.fundingFeesUsdt || 0) + deltaFundingFeeUsdt),
              priceSource: `${dec.connection.exchange}:${dec.connection.marketType}`,
              meta: { ...(match.meta || {}), reconciledFundingIds: nextReconciledMap },
            });
          }
        } else {
          await platformRepo.saveLivePosition({
            id: `lpos-sync-${ep.symbol}-${ep.side}-${Date.now().toString(36)}`,
            userId,
            connectionId: targetConnId,
            exchange: dec.connection.exchange,
            marketType: dec.connection.marketType,
            isTestnet: dec.connection.isTestnet,
            symbol: ep.symbol,
            side: ep.side,
            status: 'OPEN',
            qty: ep.qty,
            remainingQty: ep.qty,
            entryPrice: ep.entryPrice,
            markPrice: ep.markPrice || ep.entryPrice,
            stopLoss: null,
            takeProfit: null,
            liqPrice: ep.liqPrice,
            leverage: ep.leverage,
            marginUsdt: ep.marginUsdt,
            unrealizedPnlUsdt: ep.unrealizedPnlUsdt,
            realizedPnlUsdt: 0,
            feesUsdt: 0,
            feeUnknown: true,
            protectionStatus: dec.connection.marketType === 'futures' ? 'UNPROTECTED' : 'SPOT_SOFTWARE_GUARD',
            protectedQty: 0,
            priceSource: `${dec.connection.exchange}:${dec.connection.marketType}`,
            strategyMode: 'synced-exchange',
            score: 0,
            managedAfterLiveOff: liveCfg.manageOpenOnLiveOff,
            reconciliationStatus: 'NEEDS_RECONCILIATION',
            openedAt: new Date().toISOString(),
            meta: { importedFromExchange: true },
          });
        }
      }

      // If local Futures position is no longer open on exchange -> reconcile full external close, fees, funding & cancel orphan SL/TP
      if (dec.connection.marketType === 'futures') {
        for (const lp of localPos) {
          if (lp.status === 'CLOSING') continue;
          const stillOnExchange = exPos.some((ep) => ep.symbol === lp.symbol && ep.side === lp.side);
          if (!stillOnExchange) {
            await reconcileExternalClose({
              userId,
              position: lp,
              adapter,
              creds,
              deltaClosedQty: lp.remainingQty,
              remainingOnExchange: 0,
              isPartial: false,
              knownEntryOrderIds,
            });
          }
        }
      }
    } catch {
      // non-fatal position fetch issue; snapshot already updated
    }

    return { ok: true, snapshot, exchangePositionsCount };
  },

  async getLivePreFlight(
    userId: string,
    connectionId?: string | null,
    fetchImpl?: HttpFetchLike
  ): Promise<LivePreFlightReport> {
    const [access, liveSettings, connections, livePositions, liveOrders] = await Promise.all([
      getUserAccessState(userId),
      platformRepo.getLiveSettings(userId),
      platformRepo.listPublicConnections(userId),
      platformRepo.listLivePositions(userId),
      platformRepo.listLiveOrders(userId, 200),
    ]);
    const targetConnId = connectionId || liveSettings.activeConnectionId;
    const connection = connections.find((c) => c.id === targetConnId) || null;
    const snapshot = targetConnId ? await platformRepo.getLiveSnapshot(userId, targetConnId) : null;

    let exchangePositionsCount: number | undefined;
    let exchangeSyncData: LivePreFlightExchangeSyncData = {
      checked: true,
      exchangeReachable: false,
      decryptionOk: false,
      positionsOk: false,
      ordersOk: false,
      priceOk: false,
      exchangeError: !connection
        ? 'لم يتم اختيار منصة تداول نشطة'
        : connection.lastError || `اتصال المنصة غير جاهز (${connection.status})`,
      lastSyncAt: snapshot?.lastSyncAt || null,
      marketTickTs: null,
    };

    if (connection && connection.status === 'CONNECTED') {
      let dec: Awaited<ReturnType<typeof platformRepo.getConnectionWithDecryptedSecrets>> = null;
      let decError: string | undefined;
      try {
        dec = await platformRepo.getConnectionWithDecryptedSecrets(userId, connection.id);
      } catch (err: any) {
        decError = String(err?.message || err || 'فشل فك تشفير مفاتيح المنصة');
      }

      if (!dec) {
        exchangeSyncData = {
          checked: true,
          exchangeReachable: false,
          decryptionOk: false,
          positionsOk: false,
          ordersOk: false,
          priceOk: false,
          exchangeError: decError || 'فشل فك تشفير مفاتيح API أو تعذر استرجاع بيانات الاتصال',
          lastSyncAt: snapshot?.lastSyncAt || null,
          marketTickTs: null,
        };
      } else {
        // ALWAYS use the resolved exchange adapter (both production default fetch & injected test fetch)
        const adapter = resolveExchangeAdapter(connection.exchange, connection.marketType, fetchImpl);
        const creds: ExchangeCredentials = {
          apiKey: dec.apiKey,
          apiSecret: dec.apiSecret,
          isTestnet: connection.isTestnet,
        };
        const activeConnPos = livePositions.filter(
          (p) => p.connectionId === connection.id && isLivePositionActive(p.status)
        );
        const refSymbol = activeConnPos[0]?.symbol || 'BTCUSDT';

        const [posRes, ordRes, tickRes] = await Promise.allSettled([
          adapter.fetchOpenPositions(creds),
          adapter.fetchOpenOrders(creds),
          adapter.fetchMarketPrice
            ? adapter.fetchMarketPrice({ isTestnet: connection.isTestnet }, refSymbol)
            : Promise.reject(new Error('جلب سعر السوق المباشر غير مدعوم في محوّل المنصة')),
        ]);

        const posOk = posRes.status === 'fulfilled' && Array.isArray(posRes.value);
        const exPositions = posOk ? posRes.value : undefined;
        if (posOk && exPositions) exchangePositionsCount = exPositions.length;
        const posErr =
          posRes.status === 'rejected'
            ? `المراكز: ${String(posRes.reason?.message || posRes.reason || 'خطأ')}`
            : !posOk
              ? 'المراكز: استجابة غير صالحة'
              : undefined;

        const ordersOk = ordRes.status === 'fulfilled' && Array.isArray(ordRes.value);
        const exOrders = ordersOk ? ordRes.value : undefined;
        const ordErr =
          ordRes.status === 'rejected'
            ? `الأوامر المفتوحة: ${String(ordRes.reason?.message || ordRes.reason || 'خطأ')}`
            : !ordersOk
              ? 'الأوامر المفتوحة: استجابة غير صالحة'
              : undefined;

        const tick = tickRes.status === 'fulfilled' ? tickRes.value : null;
        const tickPriceValid = Boolean(tick && Number.isFinite(tick.price) && tick.price > 0);
        const marketTickTs =
          tick && typeof tick.ts === 'number' && Number.isFinite(tick.ts) && tick.ts > 0
            ? tick.ts
            : null;
        const priceOk = Boolean(tickPriceValid && marketTickTs !== null);
        const priceErr =
          tickRes.status === 'rejected'
            ? `السعر: ${String(tickRes.reason?.message || tickRes.reason || 'خطأ')}`
            : !tickPriceValid
              ? 'السعر: تعذر جلب سعر سوق صالح من المنصة'
              : marketTickTs === null
                ? 'السعر: بيانات السوق تفتقد timestamp صالح'
                : undefined;

        const trackedOpenOrders = liveOrders.filter(
          (o) =>
            o.connectionId === connection.id &&
            ['CREATED', 'SUBMITTED', 'NEW', 'PARTIALLY_FILLED', 'CANCEL_PENDING'].includes(o.status)
        );

        const exchangeReachable = Boolean(posOk && ordersOk && priceOk);
        const combinedError = [posErr, ordErr, priceErr].filter(Boolean).join(' | ') || undefined;

        exchangeSyncData = {
          checked: true,
          exchangeReachable,
          decryptionOk: true,
          positionsOk: posOk,
          ordersOk,
          priceOk,
          exchangeError: combinedError,
          exchangePositions: exPositions,
          exchangeOpenOrders: exOrders,
          trackedOpenOrders,
          lastSyncAt: snapshot?.lastSyncAt || null,
          marketTickTs,
        };
      }
    }

    return verifyLiveSwitchPreFlight({
      access,
      liveSettings,
      connection,
      snapshot,
      livePositions,
      exchangePositionsCount,
      exchangeSyncData,
      distributedLockRequired: repo.isDistributedLockRequired(),
      distributedLockAvailable: repo.hasDistributedLockBackend(),
    });
  },

  async switchTradingMode(
    params: {
      userId: string;
      targetMode: 'PAPER' | 'LIVE';
      connectionId?: string | null;
      confirmLive?: boolean;
      keepOpenManaged?: boolean;
    },
    fetchImpl?: HttpFetchLike
  ) {
    const liveSettings = await platformRepo.getLiveSettings(params.userId);
    const livePositions = await platformRepo.listLivePositions(params.userId);
    const openLive = livePositions.filter((p) => isLivePositionActive(p.status));

    if (params.targetMode === 'PAPER') {
      const keepManaged =
        params.keepOpenManaged !== undefined ? Boolean(params.keepOpenManaged) : liveSettings.manageOpenOnLiveOff;
      liveSettings.tradingMode = 'PAPER';
      liveSettings.liveConfirmedAt = null;
      liveSettings.autoTradeEnabled = false;
      liveSettings.manageOpenOnLiveOff = keepManaged;
      await platformRepo.saveLiveSettings(liveSettings);

      for (const lp of openLive) {
        await platformRepo.saveLivePosition({ ...lp, managedAfterLiveOff: keepManaged });
      }

      await platformRepo.appendAuditLog({
        actorUserId: params.userId,
        actorRole: 'user',
        action: 'MODE_SWITCH_LIVE_TO_PAPER',
        targetType: 'live_settings',
        targetId: params.userId,
        outcome: 'SUCCESS',
        reason: `تم التحويل إلى PAPER بأمان (حجب الأوامر الحقيقية الجديدة؛ المراكز المفتوحة ${openLive.length} باقية كما هي).`,
        meta: { openLiveCount: openLive.length, keepManaged },
      });

      return {
        ok: true,
        liveSettings,
        openLivePositions: openLive,
        message:
          openLive.length > 0
            ? `تم التحويل إلى PAPER — تم إيقاف أي صفقات حقيقية جديدة. لديك ${openLive.length} صفقات حقيقية مفتوحة بقيت كما هي دون مساس.`
            : 'تم التحويل إلى وضع PAPER بنجاح.',
      };
    }

    if (!params.confirmLive) {
      await platformRepo.appendAuditLog({
        actorUserId: params.userId,
        actorRole: 'user',
        action: 'MODE_SWITCH_PAPER_TO_LIVE',
        targetType: 'live_settings',
        targetId: params.userId,
        outcome: 'DENIED',
        reason: 'لم يقدم المستخدم التأكيد الصريح للتحويل إلى التداول الحقيقي',
      });
      return {
        ok: false,
        error: 'يتطلب التحويل إلى LIVE تأكيداً صريحاً من المستخدم بعد مراجعة شروط الأمان الـ 12.',
      };
    }

    const targetConnId = params.connectionId || liveSettings.activeConnectionId;
    if (targetConnId) {
      liveSettings.activeConnectionId = targetConnId;
      await this.syncLiveAccount(params.userId, targetConnId, fetchImpl);
    }

    const report = await this.getLivePreFlight(params.userId, targetConnId, fetchImpl);
    if (!report.ready) {
      await platformRepo.appendAuditLog({
        actorUserId: params.userId,
        actorRole: 'user',
        action: 'MODE_SWITCH_PAPER_TO_LIVE',
        targetType: 'live_settings',
        targetId: params.userId,
        outcome: 'DENIED',
        reason: report.blockers.join(' | '),
      });
      return {
        ok: false,
        error: report.blockers[0] || 'لم تكتمل شروط الأمان لتفعيل التداول الحقيقي',
        preFlight: report,
      };
    }

    liveSettings.tradingMode = 'LIVE';
    liveSettings.activeConnectionId = targetConnId || null;
    liveSettings.liveConfirmedAt = new Date().toISOString();
    await platformRepo.saveLiveSettings(liveSettings);

    await platformRepo.appendAuditLog({
      actorUserId: params.userId,
      actorRole: 'user',
      action: 'MODE_SWITCH_PAPER_TO_LIVE',
      targetType: 'live_settings',
      targetId: params.userId,
      outcome: 'SUCCESS',
      reason: 'تم تفعيل وضع التداول الحقيقي (LIVE) بعد اجتياز الفحوصات الـ 12.',
      meta: { connectionId: targetConnId },
    });

    await emitAlert({
      userId: params.userId,
      eventType: 'INFO',
      severity: 'warning',
      title: 'تم تفعيل التداول الحقيقي (LIVE)',
      body: 'المنصة الآن في وضع LIVE — أي تنفيذ تداول سيجري على حساب المنصة المربوط وفق حدود المخاطرة المعتمدة.',
    }).catch(() => undefined);

    return { ok: true, liveSettings, preFlight: report };
  },

  async executeLiveSignal(
    params: {
      userId: string;
      symbol: string;
      evaluation: SignalEvaluation;
      markPrice: number;
      feedTs?: number;
      priceSource?: string;
      vol24h?: number;
      spreadBps?: number;
      book?: OrderBookAnalysis | null;
      atrPct?: number;
      clientOrderId?: string;
      customRiskPct?: number;
      customLeverage?: number;
      adaptiveRiskMultiplier?: number;
      trigMs?: number;
      source?: 'MANUAL' | 'AUTO';
      workerLease?: {
        lockKey: string;
        ownerId: string;
        fencingToken: number;
        ttlMs?: number;
      };
    },
    fetchImpl?: HttpFetchLike
  ): Promise<{ ok: boolean; reason?: string; position?: LivePositionRecord; order?: LiveOrderRecord }> {
    const symbol = String(params.symbol || '').toUpperCase();
    const clientOrderId =
      params.clientOrderId ||
      `cx_${symbol}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

    if (repo.isDistributedLockRequired() && !repo.hasDistributedLockBackend()) {
      return {
        ok: false,
        reason: 'بيئة الإنتاج تتطلب توفر Supabase Service Role لتشغيل القفل الموزع قبل أي تنفيذ حقيقي (Fail-Closed)',
      };
    }

    if (params.source === 'AUTO') {
      const wl = params.workerLease;
      if (!wl || !wl.lockKey?.trim() || !wl.ownerId?.trim() || !(Number(wl.fencingToken) > 0)) {
        return {
          ok: false,
          reason: 'التنفيذ الآلي مرفوض لعدم توفر عقد قفل صالح (Worker Lease & Fencing Token)',
        };
      }
    }

    if (params.workerLease) {
      const leaseValidEntry = await repo.verifyWorkerLease(
        params.workerLease.lockKey,
        params.workerLease.ownerId,
        params.workerLease.fencingToken
      );
      if (!leaseValidEntry) {
        return {
          ok: false,
          reason: 'فقدان قفل العامل الخلفي (Worker Lease) — تم إجهاض التنفيذ الحقيقي لمنع التضارب',
        };
      }
    }

    const [access, liveSettings, existingPositions, existingOrders] = await Promise.all([
      getUserAccessState(params.userId),
      platformRepo.getLiveSettings(params.userId),
      platformRepo.listLivePositions(params.userId),
      platformRepo.listLiveOrders(params.userId, 100),
    ]);

    const connection = liveSettings.activeConnectionId
      ? await platformRepo.getPublicConnection(params.userId, liveSettings.activeConnectionId)
      : null;
    const snapshot = liveSettings.activeConnectionId
      ? await platformRepo.getLiveSnapshot(params.userId, liveSettings.activeConnectionId)
      : null;

    if (!connection) {
      return { ok: false, reason: 'لا يوجد اتصال منصة محدد للتداول الحقيقي' };
    }

    const dec = await platformRepo.getConnectionWithDecryptedSecrets(params.userId, connection.id);
    if (!dec) return { ok: false, reason: 'تعذر استرجاع مفاتيح الاتصال المشفرة' };

    const adapter = resolveExchangeAdapter(connection.exchange, connection.marketType, fetchImpl);
    const creds: ExchangeCredentials = {
      apiKey: dec.apiKey,
      apiSecret: dec.apiSecret,
      isTestnet: connection.isTestnet,
    };

    const rules = await adapter.fetchSymbolRules(symbol, creds);

    let effectiveMark = params.markPrice;
    let effectiveFeedTs = params.feedTs;
    let effectivePriceSource = params.priceSource;
    if (adapter.fetchMarketPrice) {
      const tick = await adapter.fetchMarketPrice({ isTestnet: connection.isTestnet }, symbol).catch(() => null);
      if (tick && tick.price > 0) {
        effectiveMark = tick.markPrice || tick.price;
        effectiveFeedTs = tick.ts;
        effectivePriceSource = tick.source;
      }
    }

    const adaptiveMult =
      params.adaptiveRiskMultiplier != null && Number.isFinite(params.adaptiveRiskMultiplier)
        ? Math.max(0.55, Math.min(1, params.adaptiveRiskMultiplier))
        : 1;
    const baseRiskPct =
      params.customRiskPct != null && Number.isFinite(params.customRiskPct)
        ? Math.min(params.customRiskPct, liveSettings.riskPct)
        : liveSettings.riskPct;
    const effectiveCustomRiskPct = +(baseRiskPct * adaptiveMult).toFixed(4);

    const guard = evaluateLiveOrderGuard({
      access,
      liveSettings,
      connection,
      snapshot,
      existingPositions,
      existingOrders,
      symbol,
      evaluation: params.evaluation,
      rules,
      markPrice: effectiveMark,
      feedTs: effectiveFeedTs,
      priceSource: effectivePriceSource,
      vol24h: params.vol24h,
      spreadBps: params.spreadBps,
      book: params.book,
      atrPct: params.atrPct ?? params.evaluation.atrp,
      clientOrderId,
      customRiskPct: effectiveCustomRiskPct,
      customLeverage: params.customLeverage,
    });

    if (!guard.allowed || !guard.computed) {
      await platformRepo.appendAuditLog({
        actorUserId: params.userId,
        actorRole: access.profile.role,
        action: 'LIVE_ORDER_GUARD_REJECT',
        targetType: 'live_order',
        targetId: symbol,
        outcome: 'DENIED',
        reason: guard.reason || 'رفض حارس التنفيذ الحقيقي',
        meta: { source: params.source || 'MANUAL', clientOrderId },
      });
      return { ok: false, reason: guard.reason };
    }

    // Re-verify worker lease immediately before atomic DB order reservation & exchange execution
    if (params.workerLease) {
      const leaseValidBeforeExec = await repo.verifyWorkerLease(
        params.workerLease.lockKey,
        params.workerLease.ownerId,
        params.workerLease.fencingToken
      );
      if (!leaseValidBeforeExec) {
        await platformRepo.appendAuditLog({
          actorUserId: params.userId,
          actorRole: access.profile.role,
          action: 'LIVE_ORDER_LEASE_ABORT',
          targetType: 'live_order',
          targetId: symbol,
          outcome: 'DENIED',
          reason: 'فقدان قفل العامل الخلفي قبيل إرسال الأمر — تم الإجهاض بأمان قبل لمس المنصة',
          meta: {
            source: params.source || 'MANUAL',
            clientOrderId,
            lockKey: params.workerLease.lockKey,
            ownerId: params.workerLease.ownerId,
            fencingToken: params.workerLease.fencingToken,
          },
        });
        return {
          ok: false,
          reason: 'فقدان قفل العامل الخلفي (Worker Lease) قبيل الإرسال — تم إجهاض التنفيذ قبل إرسال أي أمر للمنصة',
        };
      }
    }

    const comp = guard.computed;
    if (connection.marketType === 'futures' && adapter.setLeverage) {
      await adapter.setLeverage(creds, symbol, comp.leverage).catch(() => undefined);
    }

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const orderType = params.evaluation.plan?.type === 'LIMIT' ? 'LIMIT' : 'MARKET';
    const trigMs = params.trigMs || 900_000;
    const expireBars = Math.max(1, Number(params.evaluation.plan?.expireBars || 8));
    const expiresAt = orderType === 'LIMIT' ? new Date(nowMs + expireBars * trigMs).toISOString() : null;

    const orderRecord: LiveOrderRecord = {
      id: `lord-${nowMs.toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      userId: params.userId,
      connectionId: connection.id,
      exchange: connection.exchange,
      marketType: connection.marketType,
      symbol,
      clientOrderId,
      exchangeOrderId: null,
      side: comp.side,
      orderType,
      purpose: 'ENTRY',
      status: 'CREATED',
      price: orderType === 'LIMIT' ? comp.entryPrice : null,
      stopPrice: null,
      qty: comp.qty,
      executedQty: 0,
      avgPrice: null,
      filledAvgPrice: null,
      feeUsdt: 0,
      feeUnknown: false,
      expiresAt,
      createdAt: now,
      updatedAt: now,
      meta: {
        source: params.source || 'MANUAL',
        stopLoss: comp.stopLoss,
        takeProfit: comp.takeProfit,
        liqPrice: comp.liqPrice,
        leverage: comp.leverage,
        strategyMode: params.evaluation.strategyMode || 'early',
        score: params.evaluation.score,
        rawScore: params.evaluation.rawScore,
        signalPrice: params.evaluation.price,
        timeframe: params.evaluation.tf?.trigger || '15m',
        regime: params.evaluation.regime?.type || 'range',
        confirmFactors:
          params.evaluation.earlyEntry?.confirmFactors ||
          params.evaluation.plan?.confirmBits ||
          [],
        missingConfirmations: params.evaluation.earlyEntry?.missingConfirmations || [],
        scoreBreakdown: params.evaluation.earlyEntry?.breakdown || {},
        distanceMovedPct: params.evaluation.earlyEntry?.distanceMovedPct ?? 0,
        earlyReason: params.evaluation.earlyEntry?.earlyReason || '',
        entryKind: params.evaluation.earlyEntry?.entryKind || 'CONFIRMED_ENTRY',
      },
    };
    const idempotencyRes = await platformRepo.reserveLiveOrderIdempotency(orderRecord);
    if (!idempotencyRes.reserved) {
      await platformRepo.appendAuditLog({
        actorUserId: params.userId,
        actorRole: access.profile.role,
        action: 'LIVE_ORDER_IDEMPOTENCY_BLOCKED',
        targetType: 'live_order',
        targetId: symbol,
        outcome: 'DENIED',
        reason: idempotencyRes.reason || 'طلب مكرر بنفس clientOrderId — تم الحجب ذرياً',
        meta: { source: params.source || 'MANUAL', clientOrderId },
      });
      return {
        ok: false,
        reason: idempotencyRes.reason || 'طلب مكرر بنفس clientOrderId — تم الحجب ذرياً',
        order: idempotencyRes.existing,
      };
    }

    const res = await adapter.placeOrder(creds, {
      symbol,
      side: comp.side,
      positionSide: comp.positionSide,
      orderType,
      qty: comp.qty,
      price: orderType === 'LIMIT' ? comp.entryPrice : undefined,
      clientOrderId,
      leverage: comp.leverage,
      rules,
    });

    const updatedOrder: LiveOrderRecord = {
      ...orderRecord,
      exchangeOrderId: res.exchangeOrderId ?? null,
      status: res.ok ? res.status : 'REJECTED',
      executedQty: res.executedQty,
      avgPrice: res.avgPrice,
      filledAvgPrice: res.avgPrice,
      feeUsdt: res.feeUsdt,
      feeUnknown: Boolean(res.feeUnknown),
      rawStatus: res.rawStatus ?? null,
      errorMessage: res.error ?? null,
      updatedAt: new Date().toISOString(),
    };
    await platformRepo.saveLiveOrder(updatedOrder);

    if (!res.ok) {
      await platformRepo.appendAuditLog({
        actorUserId: params.userId,
        actorRole: access.profile.role,
        action: 'LIVE_ORDER_EXCHANGE_REJECT',
        targetType: 'live_order',
        targetId: updatedOrder.id,
        outcome: 'ERROR',
        reason: res.error || 'رفض الأمر من المنصة',
        meta: { exchange: connection.exchange, symbol, clientOrderId },
      });
      await emitAlert({
        userId: params.userId,
        eventType: 'ENGINE_ERROR',
        severity: 'danger',
        symbol,
        title: `فشل إرسال أمر حقيقي ${symbol}`,
        body: res.error || 'رفض المنصة للأمر الحقيقي',
      }).catch(() => undefined);
      return { ok: false, reason: res.error || 'رفض الأمر من المنصة', order: updatedOrder };
    }

    let position: LivePositionRecord | undefined;
    if (res.status === 'FILLED' || res.executedQty > QTY_EPS) {
      const fillPrice = res.avgPrice || comp.entryPrice;
      const execQty = res.executedQty || comp.qty;
      const initialPos: LivePositionRecord = {
        id: `lpos-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
        userId: params.userId,
        connectionId: connection.id,
        exchange: connection.exchange,
        marketType: connection.marketType,
        isTestnet: connection.isTestnet,
        symbol,
        side: comp.positionSide,
        status: 'OPEN',
        qty: execQty,
        remainingQty: execQty,
        entryPrice: fillPrice,
        markPrice: effectiveMark || fillPrice,
        stopLoss: comp.stopLoss,
        takeProfit: comp.takeProfit,
        liqPrice: comp.liqPrice > 0 ? comp.liqPrice : null,
        leverage: comp.leverage,
        marginUsdt: roundMoney((execQty * fillPrice) / Math.max(1, comp.leverage)),
        unrealizedPnlUsdt: 0,
        realizedPnlUsdt: 0,
        feesUsdt: res.feeUsdt,
        feeUnknown: Boolean(res.feeUnknown),
        protectionStatus: connection.marketType === 'futures' ? 'PROTECTION_PENDING' : 'SPOT_SOFTWARE_GUARD',
        protectedQty: connection.marketType === 'spot' ? execQty : 0,
        priceSource: effectivePriceSource || `${connection.exchange}:${connection.marketType}`,
        strategyMode: params.evaluation.strategyMode || 'early',
        score: params.evaluation.score,
        managedAfterLiveOff: liveSettings.manageOpenOnLiveOff,
        reconciliationStatus: res.feeUnknown ? 'NEEDS_RECONCILIATION' : 'SYNCED',
        openedAt: new Date().toISOString(),
        meta: {
          entryOrderId: updatedOrder.id,
          source: params.source || 'MANUAL',
          timeframe: params.evaluation.tf?.trigger || '15m',
          regime: params.evaluation.regime?.type || 'range',
          confirmFactors:
            params.evaluation.earlyEntry?.confirmFactors ||
            params.evaluation.plan?.confirmBits ||
            [],
          missingConfirmations: params.evaluation.earlyEntry?.missingConfirmations || [],
          scoreBreakdown: params.evaluation.earlyEntry?.breakdown || {},
          distanceMovedPct: params.evaluation.earlyEntry?.distanceMovedPct ?? 0,
          earlyReason: params.evaluation.earlyEntry?.earlyReason || '',
          entryKind: params.evaluation.earlyEntry?.entryKind || 'CONFIRMED_ENTRY',
          rawScore: params.evaluation.rawScore,
          signalPrice: params.evaluation.price,
        },
      };
      await platformRepo.saveLivePosition(initialPos);
      await emitLivePositionTelemetry({ pos: initialPos, isClosed: false });

      const slOutcome = await synchronizePositionProtection({
        userId: params.userId,
        position: initialPos,
        connection,
        adapter,
        creds,
        rules,
        fetchImpl,
        pendingEntryOrderId: res.status === 'PARTIALLY_FILLED' ? updatedOrder.exchangeOrderId : null,
        pendingEntryClientOrderId: res.status === 'PARTIALLY_FILLED' ? updatedOrder.clientOrderId : null,
        isAdditionalFillUpgrade: false,
      });
      position = slOutcome.position;
      if (!slOutcome.protected) {
        await refreshLiveBalanceSnapshotOnly(params.userId, connection.id, fetchImpl).catch(
          () => undefined
        );
        return {
          ok: false,
          reason: slOutcome.reason || 'تعذر تأمين وقف الخسارة الحقيقي للمركز',
          position,
          order: updatedOrder,
        };
      }
    }

    await refreshLiveBalanceSnapshotOnly(params.userId, connection.id, fetchImpl).catch(
      () => undefined
    );

    await platformRepo.appendAuditLog({
      actorUserId: params.userId,
      actorRole: access.profile.role,
      action: 'LIVE_ORDER_SUBMITTED',
      targetType: 'live_order',
      targetId: updatedOrder.id,
      outcome: 'SUCCESS',
      reason: `إرسال أمر حقيقي ${comp.positionSide} ${symbol} (${connection.exchange.toUpperCase()})`,
      meta: { qty: comp.qty, leverage: comp.leverage, orderType, clientOrderId },
    });

    await emitAlert({
      userId: params.userId,
      eventType: 'TRADE_OPEN',
      severity: 'success',
      symbol,
      title:
        orderType === 'LIMIT'
          ? `أمر معلق LIVE LIMIT: ${comp.positionSide} ${symbol}`
          : `صفقة حقيقية LIVE: ${comp.positionSide} ${symbol}`,
      body: `${connection.exchange.toUpperCase()} · ${
        position ? `دخول ${position.entryPrice}` : `سعر الأمر ${comp.entryPrice}`
      } · الكمية ${comp.qty} · رافعة ×${comp.leverage} · وقف ${comp.stopLoss}`,
    }).catch(() => undefined);

    return { ok: true, position, order: updatedOrder };
  },

  async closeLivePosition(
    params: { userId: string; positionId: string; reason?: string },
    fetchImpl?: HttpFetchLike
  ) {
    const positions = await platformRepo.listLivePositions(params.userId);
    const pos = positions.find((p) => p.id === params.positionId && p.userId === params.userId);
    if (!pos || !isLivePositionActive(pos.status)) {
      return { ok: false, error: 'المركز الحقيقي غير موجود أو مغلق بالفعل' };
    }

    const res = await executeVerifiedClose(
      {
        userId: params.userId,
        position: pos,
        reason: params.reason || 'إغلاق يدوي متحقق على المنصة',
        isEmergency: false,
        maxAttempts: 1,
      },
      fetchImpl
    );

    if (res.ok) {
      await this.syncLiveAccount(params.userId, pos.connectionId, fetchImpl).catch(() => undefined);
    }

    return res;
  },

  async cancelLiveOrder(userId: string, orderId: string, fetchImpl?: HttpFetchLike) {
    const orders = await platformRepo.listLiveOrders(userId, 200);
    const ord = orders.find((o) => o.id === orderId && o.userId === userId);
    if (!ord) return { ok: false, error: 'الأمر غير موجود' };
    if (ord.status === 'FILLED' || ord.status === 'CANCELED' || ord.status === 'EXPIRED') {
      return { ok: false, error: `لا يمكن إلغاء أمر في الحالة ${ord.status}` };
    }
    const dec = await platformRepo.getConnectionWithDecryptedSecrets(userId, ord.connectionId);
    if (!dec) return { ok: false, error: 'الاتصال غير موجود' };
    const adapter = resolveExchangeAdapter(dec.connection.exchange, dec.connection.marketType, fetchImpl);
    const creds = { apiKey: dec.apiKey, apiSecret: dec.apiSecret, isTestnet: dec.connection.isTestnet };

    const curSnap = await adapter.getOrderStatus(creds, {
      symbol: ord.symbol,
      exchangeOrderId: ord.exchangeOrderId,
      clientOrderId: ord.clientOrderId,
    });
    if (curSnap && curSnap.status === 'FILLED') {
      await platformRepo.saveLiveOrder({
        ...ord,
        status: 'FILLED',
        executedQty: curSnap.executedQty,
        avgPrice: curSnap.avgPrice,
        filledAvgPrice: curSnap.avgPrice,
        feeUsdt: curSnap.feeUsdt,
        feeUnknown: Boolean(curSnap.feeUnknown),
        rawStatus: curSnap.rawStatus,
        updatedAt: new Date().toISOString(),
      });
      await this.syncOpenOrdersAndPositions(userId, fetchImpl).catch(() => undefined);
      return { ok: false, status: 'FILLED', error: 'تم تنفيذ الأمر بالفعل على المنصة ولا يمكن إلغاؤه' };
    }

    await platformRepo.saveLiveOrder({ ...ord, status: 'CANCEL_PENDING', updatedAt: new Date().toISOString() });
    const res = await adapter.cancelOrder(creds, {
      symbol: ord.symbol,
      exchangeOrderId: ord.exchangeOrderId,
      clientOrderId: ord.clientOrderId,
    });
    if (res.ok) {
      await platformRepo.saveLiveOrder({
        ...ord,
        status: 'CANCELED',
        rawStatus: res.status,
        updatedAt: new Date().toISOString(),
      });
      await refreshLiveBalanceSnapshotOnly(userId, ord.connectionId, fetchImpl).catch(
        () => undefined
      );
      await emitAlert({
        userId,
        eventType: 'INFO',
        severity: 'warning',
        symbol: ord.symbol,
        title: `إلغاء أمر LIVE — ${ord.symbol}`,
        body: `تم إلغاء أمر ${ord.orderType} (${ord.side}) على ${dec.connection.exchange.toUpperCase()}.`,
      }).catch(() => undefined);
    } else {
      await platformRepo.saveLiveOrder({
        ...ord,
        status: ord.status,
        errorMessage: res.error || 'فشل إلغاء الأمر',
        updatedAt: new Date().toISOString(),
      });
    }
    return res;
  },

  async triggerLiveEmergencyStop(
    params: { userId: string; reason?: string; closeOpenPositions?: boolean },
    fetchImpl?: HttpFetchLike
  ) {
    const liveCfg = await platformRepo.getLiveSettings(params.userId);
    const now = new Date().toISOString();
    liveCfg.liveEmergencyStopped = true;
    liveCfg.autoTradeEnabled = false;
    liveCfg.liveEmergencyReason = params.reason || 'تفعيل الإيقاف الطارئ الحقيقي (LIVE EMERGENCY STOP)';
    liveCfg.liveEmergencyAt = now;
    await platformRepo.saveLiveSettings(liveCfg);

    await this.syncOpenOrdersAndPositions(params.userId, fetchImpl).catch(() => undefined);

    const orders = await platformRepo.listLiveOrders(params.userId, 200);
    const pendingEntries = orders.filter(
      (o) =>
        o.purpose === 'ENTRY' &&
        (o.status === 'NEW' || o.status === 'SUBMITTED' || o.status === 'PARTIALLY_FILLED')
    );
    let cancelledOrdersCount = 0;
    for (const o of pendingEntries) {
      const r = await this.cancelLiveOrder(params.userId, o.id, fetchImpl).catch(() => ({ ok: false }));
      if (r.ok) cancelledOrdersCount++;
    }

    let closedPositionsCount = 0;
    const failedEmergencyPositions: Array<{ id: string; symbol: string; remainingQty: number; error?: string }> = [];

    if (params.closeOpenPositions) {
      const openPos = (await platformRepo.listLivePositions(params.userId)).filter((p) =>
        isLivePositionActive(p.status)
      );
      for (const p of openPos) {
        const closed = await executeVerifiedClose(
          {
            userId: params.userId,
            position: p,
            reason: 'LIVE EMERGENCY STOP',
            isEmergency: true,
            maxAttempts: 3,
          },
          fetchImpl
        ).catch((e: any) => ({ ok: false, error: String(e?.message || e), position: p }));

        if (closed.ok && closed.position?.status === 'CLOSED') {
          closedPositionsCount++;
        } else {
          const unresolved = closed.position || p;
          await lockLiveAccountEmergency({
            userId: params.userId,
            reason: `EMERGENCY_CLOSE_INCOMPLETE (${p.symbol}): ${closed.error || 'بقيت كمية مفتوحة على المنصة'}`,
            position: unresolved,
          });
          failedEmergencyPositions.push({
            id: p.id,
            symbol: p.symbol,
            remainingQty: unresolved.remainingQty,
            error: closed.error,
          });
        }
      }
    }

    const allResolved = failedEmergencyPositions.length === 0;

    if (liveCfg.activeConnectionId) {
      await this.syncLiveAccount(params.userId, liveCfg.activeConnectionId, fetchImpl).catch(
        () => undefined
      );
    }

    await platformRepo.appendAuditLog({
      actorUserId: params.userId,
      actorRole: 'user',
      action: 'LIVE_EMERGENCY_STOP',
      targetType: 'live_settings',
      targetId: params.userId,
      outcome: allResolved ? 'SUCCESS' : 'ERROR',
      reason: allResolved
        ? liveCfg.liveEmergencyReason
        : `${liveCfg.liveEmergencyReason} — تحذير: ${failedEmergencyPositions.length} مراكز بقيت مفتوحة!`,
      meta: {
        cancelledOrdersCount,
        closedPositionsCount,
        failedEmergencyPositions,
        closeOpenPositions: Boolean(params.closeOpenPositions),
      },
    });

    await emitAlert({
      userId: params.userId,
      eventType: 'EMERGENCY_STOP',
      severity: 'danger',
      title: allResolved
        ? 'LIVE EMERGENCY STOP مفعّل'
        : 'LIVE EMERGENCY STOP — تحذير حرج: مراكز لم تُغلق بالكامل!',
      body: allResolved
        ? `تم حجب جميع الصفقات الحقيقية وإلغاء ${cancelledOrdersCount} أوامر دخول معلقة${
            closedPositionsCount > 0 ? ` وإغلاق ${closedPositionsCount} مراكز بالكامل` : ' (بقيت المراكز المفتوحة تحت المراقبة)'
          }.`
        : `تم قفل التداول الحقيقي لكن تعذر الإغلاق الكامل لـ: ${failedEmergencyPositions
            .map((f) => `${f.symbol}(${f.remainingQty})`)
            .join(', ')}. يرجى التدخل فوراً على المنصة!`,
    }).catch(() => undefined);

    return {
      ok: allResolved,
      error: allResolved
        ? undefined
        : `تعذر إغلاق جميع المراكز بالكامل: ${failedEmergencyPositions.map((f) => f.symbol).join(', ')}`,
      liveSettings: liveCfg,
      cancelledOrdersCount,
      closedPositionsCount,
      failedEmergencyPositions,
    };
  },

  async monitorLivePositions(
    userId: string,
    latestPrices: Record<string, IsolatedLivePriceEntry>,
    fetchImpl?: HttpFetchLike
  ) {
    const [liveCfg, positions] = await Promise.all([
      platformRepo.getLiveSettings(userId),
      platformRepo.listLivePositions(userId),
    ]);
    const openPos = positions.filter((p) => p.status === 'OPEN' || p.status === 'PARTIALLY_CLOSED');
    if (!openPos.length) return;

    const updatedByConn = new Map<string, LivePositionRecord[]>();
    for (const pos of openPos) {
      const shouldManage = liveCfg.tradingMode === 'LIVE' || (pos.managedAfterLiveOff && liveCfg.manageOpenOnLiveOff);

      const exactKey = `${pos.exchange}:${pos.marketType}:${pos.symbol}`;
      const exKey = `${pos.exchange}:${pos.symbol}`;
      const genericEntry = latestPrices[pos.symbol];
      const tick =
        latestPrices[exactKey] ||
        latestPrices[exKey] ||
        (genericEntry &&
        (!genericEntry.source || genericEntry.source.startsWith(`${pos.exchange}:`)) &&
        (!genericEntry.source && pos.exchange !== 'binance' ? false : true)
          ? genericEntry
          : undefined);

      const px = tick?.mark ?? tick?.price;
      let latestPos = pos;
      if (px && px > 0 && !(tick?.ts && Date.now() - tick.ts > 20_000)) {
        const dir = pos.side === 'LONG' ? 1 : -1;
        const unreal = roundMoney(dir * (px - pos.entryPrice) * pos.remainingQty);
        latestPos = {
          ...pos,
          markPrice: px,
          unrealizedPnlUsdt: unreal,
          priceSource: tick?.source || pos.priceSource || `${pos.exchange}:${pos.marketType}`,
        };
        await platformRepo.saveLivePosition(latestPos);
      }
      const list = updatedByConn.get(pos.connectionId) || [];
      list.push(latestPos);
      updatedByConn.set(pos.connectionId, list);

      if (!px || !(px > 0) || (tick?.ts && Date.now() - tick.ts > 20_000)) continue;
      if (!shouldManage) continue;
      const slHit = pos.stopLoss != null && (pos.side === 'LONG' ? px <= pos.stopLoss : px >= pos.stopLoss);
      const tpHit = pos.takeProfit != null && (pos.side === 'LONG' ? px >= pos.takeProfit : px <= pos.takeProfit);
      if (slHit || tpHit) {
        await this.closeLivePosition(
          {
            userId,
            positionId: pos.id,
            reason: slHit ? 'تنفيذ حماية وقف الخسارة الحقيقي (SL)' : 'تحقيق هدف جني الربح الحقيقي (TP)',
          },
          fetchImpl
        ).catch(() => undefined);
      }
    }

    // Keep cached LiveAccountSnapshot unrealizedPnlUsdt & Futures equity synchronized between REST account polls
    for (const [connId, connPositions] of updatedByConn.entries()) {
      const snap = await platformRepo.getLiveSnapshot(userId, connId);
      if (!snap) continue;
      const nextUnreal = roundMoney(
        connPositions.reduce((s, p) => s + Number(p.unrealizedPnlUsdt || 0), 0)
      );
      const prevUnreal = Number(snap.unrealizedPnlUsdt || 0);
      const deltaUnreal = nextUnreal - prevUnreal;
      if (Math.abs(deltaUnreal) > 0.0001) {
        const nextTotal =
          snap.marketType === 'futures'
            ? Math.max(0, roundMoney(snap.totalBalanceUsdt + deltaUnreal))
            : snap.totalBalanceUsdt;
        await platformRepo
          .saveLiveSnapshot({
            ...snap,
            unrealizedPnlUsdt: nextUnreal,
            totalBalanceUsdt: nextTotal,
          })
          .catch(() => undefined);
      }
    }
  },
};
