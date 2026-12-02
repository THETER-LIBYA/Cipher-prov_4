import {
  isLivePositionActive,
  type ExchangeConnectionPublic,
  type LiveAccountSnapshot,
  type LiveOrderRecord,
  type LivePositionRecord,
  type LiveTradingSettings,
  type OrderBookAnalysis,
  type SignalEvaluation,
} from '../../shared/cx-engine/types';
import {
  calcLiquidationPrice,
  calcMaintenanceMarginRate,
  estimateExecutionSlippageBps,
  resolveSymbolMaxLeverage,
  validateStopBeforeLiquidation,
} from '../../shared/cx-engine/planner';
import {
  quantizeStep,
  quantizeTick,
  type ExchangeOrderSnapshot,
  type ExchangePositionSnapshot,
  type ExchangeSymbolRules,
} from './exchange-adapter';
import type { ResolvedAccessState } from './subscription-service';

export interface PreFlightCheckItem {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
  severity?: 'info' | 'warning' | 'danger';
}

export interface LivePreFlightExchangeSyncData {
  checked: boolean;
  exchangeReachable: boolean;
  decryptionOk?: boolean;
  positionsOk?: boolean;
  ordersOk?: boolean;
  priceOk?: boolean;
  exchangeError?: string;
  exchangePositions?: ExchangePositionSnapshot[];
  exchangeOpenOrders?: ExchangeOrderSnapshot[];
  trackedOpenOrders?: LiveOrderRecord[];
  lastSyncAt?: string | null;
  marketTickTs?: number | null;
  maxSnapshotAgeMs?: number;
  maxTickAgeMs?: number;
  maxFutureSkewMs?: number;
}

export interface LivePreFlightReport {
  ready: boolean;
  checks: PreFlightCheckItem[];
  warnings: string[];
  blockers: string[];
}

export function verifyLiveSwitchPreFlight(params: {
  access: ResolvedAccessState;
  liveSettings: LiveTradingSettings;
  connection: ExchangeConnectionPublic | null;
  snapshot: LiveAccountSnapshot | null;
  livePositions: LivePositionRecord[];
  exchangePositionsCount?: number;
  exchangeSyncData?: LivePreFlightExchangeSyncData;
  distributedLockRequired?: boolean;
  distributedLockAvailable?: boolean;
}): LivePreFlightReport {
  const { access, liveSettings, connection, snapshot, livePositions, exchangePositionsCount, exchangeSyncData } = params;
  const checks: PreFlightCheckItem[] = [];
  const warnings: string[] = [];
  const blockers: string[] = [];

  const pushCheck = (c: PreFlightCheckItem) => {
    checks.push(c);
    if (!c.ok) blockers.push(`${c.label}: ${c.detail}`);
    else if (c.severity === 'warning') warnings.push(c.detail);
  };

  // 1. Account Status
  pushCheck({
    key: 'account_status',
    label: 'حالة الحساب',
    ok: access.profile.status === 'active',
    detail: access.profile.status === 'active' ? 'حساب نشط' : `الحساب (${access.profile.status})`,
  });

  // 2. Subscription & Plan allowLive
  pushCheck({
    key: 'subscription_live',
    label: 'صلاحية الباقة للتداول الحقيقي',
    ok: access.hasAccess && access.capabilities.allowLive,
    detail: !access.hasAccess
      ? 'لا يوجد اشتراك نشط'
      : access.capabilities.allowLive
        ? `مسموح ضمن باقة ${access.plan?.name || 'Admin'}`
        : 'الباقة الحالية للتداول التجريبي (Paper) فقط ولا تشمل التداول الحقيقي (LIVE)',
  });

  // 3. Exchange Connection Selected
  pushCheck({
    key: 'connection_selected',
    label: 'اختيار منصة التداول',
    ok: Boolean(connection),
    detail: connection
      ? `${connection.exchange.toUpperCase()} (${connection.marketType.toUpperCase()})${connection.isTestnet ? ' · TESTNET' : ''}`
      : 'لم يتم ربط أو تحديد منصة تداول',
  });

  // 3b. Production Distributed Lock Readiness (Fail-Closed)
  const distLockRequired =
    params.distributedLockRequired ??
    (process.env.NODE_ENV === 'production' || process.env.REQUIRE_DISTRIBUTED_LOCK === 'true');
  const distLockAvailable = params.distributedLockAvailable ?? true;
  if (distLockRequired) {
    pushCheck({
      key: 'distributed_lock',
      label: 'القفل الموزع المركزي (Distributed Lock)',
      ok: Boolean(distLockAvailable),
      detail: distLockAvailable
        ? 'متاح ومؤمّن عبر Supabase Service Role'
        : 'بيئة الإنتاج تتطلب Supabase Service Role لتشغيل القفل الموزع ذرياً (Fail-Closed)',
    });
  }

  // 4. Connection Status & Mandatory Live API Reachability (Fail-Closed)
  const syncChecked = Boolean(exchangeSyncData?.checked);
  const decryptionOk = exchangeSyncData?.decryptionOk !== false;
  const positionsOk =
    exchangeSyncData?.positionsOk !== false &&
    (!syncChecked || !exchangeSyncData?.exchangeReachable || Array.isArray(exchangeSyncData?.exchangePositions));
  const ordersOk =
    exchangeSyncData?.ordersOk !== false &&
    (!syncChecked || !exchangeSyncData?.exchangeReachable || Array.isArray(exchangeSyncData?.exchangeOpenOrders));
  const priceOk = exchangeSyncData?.priceOk !== false;
  const apiReachableOk = Boolean(
    syncChecked &&
      exchangeSyncData?.exchangeReachable &&
      decryptionOk &&
      positionsOk &&
      ordersOk &&
      priceOk
  );

  pushCheck({
    key: 'connection_status',
    label: 'حالة الاتصال المباشر بالمنصة',
    ok: connection?.status === 'CONNECTED' && apiReachableOk,
    detail:
      connection?.status !== 'CONNECTED'
        ? connection?.lastError || `الحالة الحالية: ${connection?.status || 'NOT_CONNECTED'}`
        : !syncChecked
          ? 'لم يُنفَّذ الفحص المباشر الإلزامي للمنصة (checked=false أو غياب بيانات المزامنة)'
          : !decryptionOk
            ? exchangeSyncData?.exchangeError || 'فشل فك تشفير مفاتيح المنصة'
            : !apiReachableOk
              ? `فشل التحقق الفوري من واجهة المنصة: ${exchangeSyncData?.exchangeError || 'بيانات المراكز/الأوامر/السعر غير مكتملة'}`
              : `متصل ومُتحقَّق لحظياً (${connection.apiKeyMasked})`,
  });

  // 5. Allowed Exchange by Plan
  const exAllowed = connection ? access.capabilities.allowedExchanges.includes(connection.exchange) : false;
  pushCheck({
    key: 'plan_exchange',
    label: 'دعم المنصة في الاشتراك',
    ok: !connection ? false : exAllowed,
    detail: exAllowed ? 'المنصة مدعومة في باقتك' : 'هذه المنصة غير مفعلة في اشتراكك',
  });

  // 6. Permissions Check
  const permsOk = Boolean(connection?.permissions?.canRead && connection?.permissions?.canTrade);
  pushCheck({
    key: 'api_permissions',
    label: 'صلاحيات API',
    ok: permsOk,
    detail: permsOk
      ? connection?.permissions?.canWithdraw
        ? 'تعمل، لكن يُنصح بتعطيل صلاحية السحب (Withdraw) للأمان!'
        : 'قراءة + تداول فقط (آمن)'
      : 'مفتاح API يفتقر إلى صلاحية التداول',
    severity: permsOk && connection?.permissions?.canWithdraw ? 'warning' : undefined,
  });

  // 7. Testnet Notice / MEXC Unsupported Testnet Block
  if (connection?.exchange === 'mexc' && connection.isTestnet) {
    pushCheck({
      key: 'testnet_notice',
      label: 'بيئة Testnet للمنصة',
      ok: false,
      detail: 'منصة MEXC لا توفر بيئة Testnet رسمية — البيانات العامة للقراءة فقط ولا تدعم التداول التجريبي أو الأوامر.',
    });
  } else if (connection?.isTestnet) {
    checks.push({
      key: 'testnet_notice',
      label: 'بيئة الاختبار (Testnet)',
      ok: true,
      severity: 'warning',
      detail: 'هذا الاتصال على Testnet وليس أموالاً حقيقية فعلية.',
    });
    warnings.push('الاتصال المحدد هو Testnet وليس أموالاً حقيقية.');
  }

  // 8. Account Snapshot, Available Balance & Strict Non-Missing / Non-Future Timestamp Freshness
  const now = Date.now();
  const maxFutureSkew = exchangeSyncData?.maxFutureSkewMs ?? 30_000;
  const maxSnapAge = exchangeSyncData?.maxSnapshotAgeMs ?? 120_000;
  const snapRaw = snapshot?.lastSyncAt ?? exchangeSyncData?.lastSyncAt ?? null;
  const snapTs = snapRaw ? new Date(snapRaw).getTime() : NaN;
  const snapHasValidTs = Boolean(snapRaw) && Number.isFinite(snapTs) && snapTs > 0;
  const snapNotFuture = snapHasValidTs && snapTs <= now + maxFutureSkew;
  const snapFresh = snapHasValidTs && snapNotFuture && now - snapTs <= maxSnapAge;

  const maxTickAge = exchangeSyncData?.maxTickAgeMs ?? 30_000;
  const tickTs = exchangeSyncData?.marketTickTs;
  const tickHasValidTs = typeof tickTs === 'number' && Number.isFinite(tickTs) && tickTs > 0;
  const tickNotFuture = tickHasValidTs && tickTs <= now + maxFutureSkew;
  const tickFresh = tickHasValidTs && tickNotFuture && now - tickTs <= maxTickAge;

  const balOk = Boolean(
    snapshot &&
      snapshot.accountStatus === 'ACTIVE' &&
      snapshot.availableBalanceUsdt > 0 &&
      snapFresh &&
      tickFresh
  );
  pushCheck({
    key: 'account_balance',
    label: 'مزامنة الرصيد وحداثة البيانات',
    ok: balOk,
    detail: !snapshot
      ? 'يلزم مزامنة رصيد المنصة قبل التفعيل'
      : !snapHasValidTs
        ? 'بيانات الرصيد تفتقد timestamp المزامنة (lastSyncAt مفقود أو غير صالح)'
        : !snapNotFuture
          ? 'توقيت مزامنة الرصيد غير منطقي (في المستقبل)'
          : !snapFresh
            ? `بيانات الرصيد قديمة (${Math.round((now - snapTs) / 1000)}ث) — يرجى المزامنة الفورية`
            : !tickHasValidTs
              ? 'بيانات سعر السوق تفتقد timestamp صالح من المنصة'
              : !tickNotFuture
                ? 'توقيت سعر السوق غير منطقي (في المستقبل)'
                : !tickFresh
                  ? `بيانات الأسعار الحية من المنصة قديمة (${Math.round((now - Number(tickTs)) / 1000)}ث)`
                  : `المتاح: ${snapshot.availableBalanceUsdt.toFixed(2)} USDT · الإجمالي: ${snapshot.totalBalanceUsdt.toFixed(2)} USDT`,
  });

  // 9. Emergency Stop Inactive & No Unresolved Emergency/CloseFailed Positions
  const openLocal = livePositions.filter(
    (p) => isLivePositionActive(p.status) && (!connection || p.connectionId === connection.id)
  );
  const stuckPos = openLocal.filter((p) => p.status === 'EMERGENCY' || p.status === 'CLOSE_FAILED');
  pushCheck({
    key: 'emergency_clear',
    label: 'عدم وجود إيقاف طارئ أو مراكز عالقة',
    ok: !liveSettings.liveEmergencyStopped && stuckPos.length === 0,
    detail: liveSettings.liveEmergencyStopped
      ? `الإيقاف الطارئ مفعّل: ${liveSettings.liveEmergencyReason || 'غير محدد'}`
      : stuckPos.length > 0
        ? `توجد مراكز حرجة تتطلب معالجة (${stuckPos.map((s) => `${s.symbol}:${s.status}`).join(', ')})`
        : 'المحرك جاهز (لا يوجد إيقاف طارئ)',
  });

  // 10. Risk Settings Configured
  const riskCfgOk =
    liveSettings.riskPct > 0 &&
    liveSettings.riskPct <= 5 &&
    liveSettings.maxLeverage >= 1 &&
    liveSettings.dailyLossLimitUsdt > 0 &&
    liveSettings.maxPositionSizeUsdt >= 5;
  pushCheck({
    key: 'risk_config',
    label: 'حدود المخاطرة الحقيقية',
    ok: riskCfgOk,
    detail: `مخاطرة ${liveSettings.riskPct}% · رافعة ×${liveSettings.maxLeverage} · حد يومي -${liveSettings.dailyLossLimitUsdt}$`,
  });

  // 11. Daily Loss Limit Not Breached
  const todayPrefix = new Date().toISOString().slice(0, 10);
  const todayPnl = livePositions
    .filter((p) => p.closedAt && p.closedAt.startsWith(todayPrefix))
    .reduce((acc, p) => acc + p.realizedPnlUsdt, 0);
  pushCheck({
    key: 'daily_loss_ok',
    label: 'حالة حد الخسارة اليومي',
    ok: todayPnl > -Math.abs(liveSettings.dailyLossLimitUsdt),
    detail: `صافي اليوم: ${todayPnl.toFixed(2)}$ (الحد -${liveSettings.dailyLossLimitUsdt}$)`,
  });

  // 12. Full Deep Reconciliation (Fail-Closed: NO permissive fallback when live sync data is absent)
  if (
    apiReachableOk &&
    connection &&
    Array.isArray(exchangeSyncData?.exchangePositions) &&
    Array.isArray(exchangeSyncData?.exchangeOpenOrders)
  ) {
    const exPositions = exchangeSyncData.exchangePositions;
    const exOrders = exchangeSyncData.exchangeOpenOrders;
    const trackedOrders = exchangeSyncData.trackedOpenOrders || [];
    const posDiscrepancies: string[] = [];

    if (connection.marketType === 'futures') {
      for (const ep of exPositions) {
        const local = openLocal.find(
          (lp) => lp.symbol === ep.symbol && lp.side === ep.side && lp.marketType === connection.marketType
        );
        if (!local) {
          posDiscrepancies.push(`مركز زائد على المنصة غير مسجل في النظام: ${ep.symbol} (${ep.side} ${ep.qty})`);
        } else {
          const tol = Math.max(1e-6, Math.max(ep.qty, local.remainingQty) * 0.002);
          if (Math.abs(ep.qty - local.remainingQty) > tol) {
            posDiscrepancies.push(`تعارض كمية ${ep.symbol}: المنصة=${ep.qty} مقابل النظام=${local.remainingQty}`);
          }
        }
      }
      for (const lp of openLocal) {
        const onEx = exPositions.find((ep) => ep.symbol === lp.symbol && ep.side === lp.side);
        if (!onEx) {
          posDiscrepancies.push(`مركز وهمي في النظام غير موجود على المنصة: ${lp.symbol} (${lp.side})`);
        }
      }
    } else if (typeof exchangePositionsCount === 'number' && Math.abs(exchangePositionsCount - openLocal.length) > 0) {
      posDiscrepancies.push(`عدم تطابق: المنصة (${exchangePositionsCount}) مقابل النظام (${openLocal.length})`);
    }

    pushCheck({
      key: 'position_reconcile',
      label: 'مطابقة المراكز (الكمية والاتجاه والمنصة)',
      ok: posDiscrepancies.length === 0,
      detail:
        posDiscrepancies.length > 0
          ? posDiscrepancies.join(' | ')
          : `مطابق بالكامل (${openLocal.length} مراكز مفتوحة)`,
    });

    // Strict SL/TP verification (Futures & exchange-tracked Spot SL)
    const slIssues: string[] = [];
    const tpNotes: string[] = [];
    const VALID_FUTURES_SL_TYPES = new Set(['STOP_MARKET', 'STOP', 'TRAILING_STOP_MARKET']);
    const VALID_SPOT_SL_TYPES = new Set(['STOP_LOSS', 'STOP_LOSS_LIMIT', 'OCO']);
    const ACTIVE_SL_STATUSES = new Set(['NEW', 'PARTIALLY_FILLED']);

    for (const lp of openLocal) {
      if (connection.marketType === 'spot' && lp.protectionStatus === 'SPOT_SOFTWARE_GUARD' && !lp.slOrderId) {
        continue;
      }

      if (lp.protectionStatus !== 'ACTIVE_PROTECTED' || !lp.slOrderId) {
        slIssues.push(`${lp.symbol}: وقف الخسارة غير مؤكد (${lp.protectionStatus || 'UNKNOWN'})`);
        continue;
      }
      if (!(typeof lp.stopLoss === 'number' && Number.isFinite(lp.stopLoss) && lp.stopLoss > 0)) {
        slIssues.push(`${lp.symbol}: سعر وقف الخسارة المرجعي غير صالح (${lp.stopLoss ?? 'null'})`);
        continue;
      }
      if (lp.protectedQty != null && lp.protectedQty + 1e-6 < lp.remainingQty) {
        slIssues.push(`${lp.symbol}: تغطية SL (${lp.protectedQty}) أقل من الكمية المفتوحة (${lp.remainingQty})`);
      }

      const exSl = exOrders.find(
        (o) => o.symbol === lp.symbol && String(o.exchangeOrderId || '') === String(lp.slOrderId)
      );
      if (!exSl) {
        slIssues.push(`${lp.symbol}: أمر SL (${lp.slOrderId}) غير موجود فعلياً ضمن الأوامر المفتوحة على المنصة`);
      } else {
        const orderStatus = String(exSl.status || '').toUpperCase();
        if (!ACTIVE_SL_STATUSES.has(orderStatus)) {
          slIssues.push(`${lp.symbol}: حالة أمر SL (${orderStatus || 'UNKNOWN'}) غير نشطة`);
        }

        const orderType = String(exSl.orderType || '').toUpperCase();
        const allowedTypes = connection.marketType === 'futures' ? VALID_FUTURES_SL_TYPES : VALID_SPOT_SL_TYPES;
        if (!allowedTypes.has(orderType)) {
          slIssues.push(
            `${lp.symbol}: نوع أمر SL (${orderType || 'UNKNOWN'}) غير صالح للحماية في سوق ${connection.marketType.toUpperCase()}`
          );
        }

        const expectedSide = lp.side === 'LONG' ? 'SELL' : 'BUY';
        if (exSl.side !== expectedSide) {
          slIssues.push(`${lp.symbol}: اتجاه أمر SL (${exSl.side}) لا يطابق إغلاق المركز (${expectedSide})`);
        }

        const stopPx = Number(exSl.stopPrice);
        if (!Number.isFinite(stopPx) || stopPx <= 0) {
          slIssues.push(`${lp.symbol}: سعر التفعيل stopPrice في أمر SL غير صالح (${exSl.stopPrice ?? 'null'})`);
        } else {
          const relDiff = Math.abs(stopPx - lp.stopLoss) / Math.max(lp.stopLoss, 1e-8);
          if (relDiff > 0.01) {
            slIssues.push(
              `${lp.symbol}: سعر تفعيل SL على المنصة (${stopPx}) يختلف عن وقف الخسارة المسجل (${lp.stopLoss})`
            );
          }
        }

        if (exSl.closePosition !== true) {
          if (!Number.isFinite(exSl.qty) || exSl.qty <= 0) {
            slIssues.push(`${lp.symbol}: كمية أمر SL على المنصة غير صالحة (${exSl.qty})`);
          } else {
            const slRemaining = exSl.qty - Math.max(0, Number(exSl.executedQty || 0));
            if (slRemaining + 1e-6 < lp.remainingQty) {
              slIssues.push(`${lp.symbol}: حجم SL المتبقي (${slRemaining}) أقل من المركز (${lp.remainingQty})`);
            }
          }
        }

        if (connection.marketType === 'futures') {
          if (exSl.positionSide === 'LONG' || exSl.positionSide === 'SHORT') {
            if (exSl.positionSide !== lp.side) {
              slIssues.push(
                `${lp.symbol}: positionSide لأمر SL (${exSl.positionSide}) لا يطابق المركز (${lp.side})`
              );
            }
            if (connection.exchange !== 'binance' && exSl.reduceOnly !== true) {
              slIssues.push(`${lp.symbol}: أمر SL في Hedge Mode يتطلب reduceOnly=true`);
            }
          } else if (exSl.closePosition !== true && exSl.reduceOnly !== true) {
            slIssues.push(`${lp.symbol}: أمر SL في One-Way Mode يجب أن يكون reduceOnly=true`);
          }
        }
      }

      if (lp.takeProfit && lp.takeProfit > 0) {
        const hasTp = lp.tpOrderId || (lp.tpOrderIds && lp.tpOrderIds.length > 0);
        if (!hasTp) tpNotes.push(`${lp.symbol}: دون أمر TP على المنصة (يُراقب برمجياً)`);
      }
    }

    pushCheck({
      key: 'sl_tp_protection',
      label: 'حماية وقف الخسارة والأهداف على المنصة',
      ok: slIssues.length === 0,
      detail:
        slIssues.length > 0
          ? slIssues.join(' | ')
          : tpNotes.length > 0
            ? `SL مؤكد 100% (${tpNotes.join('، ')})`
            : 'جميع المراكز محمية بأوامر SL مطابقة للكمية الفعلية والاتجاه والحماية',
      severity: slIssues.length === 0 && tpNotes.length > 0 ? 'warning' : undefined,
    });

    // Unknown exchange open orders detection
    const knownExchangeOrderIds = new Set<string>();
    const knownClientOrderIds = new Set<string>();
    for (const o of trackedOrders) {
      if (o.exchangeOrderId) knownExchangeOrderIds.add(String(o.exchangeOrderId));
      if (o.clientOrderId) knownClientOrderIds.add(String(o.clientOrderId));
    }
    for (const lp of openLocal) {
      if (lp.slOrderId) knownExchangeOrderIds.add(String(lp.slOrderId));
      if (lp.tpOrderId) knownExchangeOrderIds.add(String(lp.tpOrderId));
      for (const tid of lp.tpOrderIds || []) knownExchangeOrderIds.add(String(tid));
    }

    const unknownOrders = exOrders.filter(
      (eo) =>
        (!eo.exchangeOrderId || !knownExchangeOrderIds.has(String(eo.exchangeOrderId))) &&
        (!eo.clientOrderId || !knownClientOrderIds.has(String(eo.clientOrderId)))
    );

    pushCheck({
      key: 'unknown_open_orders',
      label: 'خلو المنصة من أوامر مفتوحة مجهولة',
      ok: unknownOrders.length === 0,
      detail:
        unknownOrders.length > 0
          ? `تم اكتشاف ${unknownOrders.length} أمر مفتوح غير متتبع في النظام: ${unknownOrders
              .slice(0, 3)
              .map((o) => `${o.symbol}:${o.orderType}(${o.exchangeOrderId})`)
              .join(', ')}`
          : 'لا توجد أوامر مفتوحة مجهولة المصدر على المنصة',
    });
  } else {
    pushCheck({
      key: 'position_reconcile',
      label: 'مطابقة المراكز (الكمية والاتجاه والمنصة)',
      ok: false,
      detail: 'تعذر التحقق المباشر من المراكز لعدم اكتمال بيانات الفحص الحي للمنصة',
    });
    pushCheck({
      key: 'sl_tp_protection',
      label: 'حماية وقف الخسارة والأهداف على المنصة',
      ok: false,
      detail: 'تعذر التحقق الفعلي من أوامر حماية SL/TP لعدم توفر سجل الأوامر المفتوحة من المنصة',
    });
    pushCheck({
      key: 'unknown_open_orders',
      label: 'خلو المنصة من أوامر مفتوحة مجهولة',
      ok: false,
      detail: 'تعذر فحص الأوامر المفتوحة المجهولة لعدم توفر استجابة كاملة من المنصة',
    });
  }

  return {
    ready: blockers.length === 0,
    checks,
    warnings,
    blockers,
  };
}

export interface LiveOrderGuardInput {
  access: ResolvedAccessState;
  liveSettings: LiveTradingSettings;
  connection: ExchangeConnectionPublic | null;
  snapshot: LiveAccountSnapshot | null;
  existingPositions: LivePositionRecord[];
  existingOrders: LiveOrderRecord[];
  symbol: string;
  evaluation: SignalEvaluation;
  rules: ExchangeSymbolRules;
  markPrice: number;
  feedTs?: number;
  maxFeedStalenessMs?: number;
  priceSource?: string;
  vol24h?: number;
  spreadBps?: number;
  book?: OrderBookAnalysis | null;
  atrPct?: number;
  clientOrderId: string;
  customRiskPct?: number;
  customLeverage?: number;
  maxSignalAgeMs?: number;
}

export interface LiveOrderGuardResult {
  allowed: boolean;
  reason?: string;
  computed?: {
    side: 'BUY' | 'SELL';
    positionSide: 'LONG' | 'SHORT';
    qty: number;
    entryPrice: number;
    stopLoss: number;
    takeProfit: number | null;
    leverage: number;
    notionalUsdt: number;
    marginUsdt: number;
    riskUsd: number;
    liqPrice: number;
    safetyBufferPct: number;
    slippageBps?: number;
    estFeeUsd?: number;
    takerFeeRate?: number;
  };
}

export function evaluateLiveOrderGuard(input: LiveOrderGuardInput): LiveOrderGuardResult {
  const {
    access,
    liveSettings,
    connection,
    snapshot,
    existingPositions,
    existingOrders,
    symbol,
    evaluation,
    rules,
    markPrice,
    vol24h,
    spreadBps,
    clientOrderId,
  } = input;

  // 1. Account & Subscription
  if (access.profile.status !== 'active') {
    return { allowed: false, reason: 'الحساب غير نشط أو موقوف' };
  }
  if (!access.hasAccess || !access.capabilities.allowLive) {
    return { allowed: false, reason: 'الاشتراك لا يسمح بالتداول الحقيقي (LIVE)' };
  }

  // 2. Trading Mode & Explicit Confirmation
  if (liveSettings.tradingMode !== 'LIVE') {
    return { allowed: false, reason: 'النظام ليس في وضع LIVE — مرفوض لمنع التنفيذ الحقيقي غير المقصود' };
  }
  if (!liveSettings.liveConfirmedAt) {
    return { allowed: false, reason: 'لم يتم تأكيد التحويل إلى التداول الحقيقي صراحةً' };
  }

  // 3. Emergency Stop & Unprotected Active Position Safety Lock
  if (liveSettings.liveEmergencyStopped) {
    return {
      allowed: false,
      reason: `تم إيقاف التداول الحقيقي طارئاً: ${liveSettings.liveEmergencyReason || 'بأمر المستخدم'}`,
    };
  }

  // 4. Connection Status & Permissions
  if (!connection || connection.id !== liveSettings.activeConnectionId) {
    return { allowed: false, reason: 'لا يوجد اتصال منصة نشط ومطابق لإعدادات Live' };
  }
  if (!access.capabilities.allowedExchanges.includes(connection.exchange)) {
    return { allowed: false, reason: `المنصة ${connection.exchange} غير مسموحة في باقتك` };
  }
  if (connection.exchange === 'mexc' && connection.isTestnet) {
    return {
      allowed: false,
      reason: 'منصة MEXC لا تدعم بيئة Testnet للتداول — البيانات العامة للقراءة فقط (Read-Only Public Feed)',
    };
  }
  if (connection.status !== 'CONNECTED') {
    return { allowed: false, reason: `اتصال المنصة غير جاهز (${connection.status})` };
  }
  if (!connection.permissions.canTrade) {
    return { allowed: false, reason: 'مفتاح API لا يمتلك صلاحية التداول' };
  }
  if (rules.symbolExists === false) {
    return { allowed: false, reason: `الرمز ${symbol} غير مدعوم على ${connection.exchange.toUpperCase()}` };
  }

  const openPos = existingPositions.filter((p) => isLivePositionActive(p.status));
  const unsafeConnPos = openPos.find(
    (p) =>
      p.connectionId === connection.id &&
      (p.status === 'EMERGENCY' ||
        p.status === 'CLOSE_FAILED' ||
        p.status === 'CLOSING' ||
        (connection.marketType === 'futures' &&
          (p.protectionStatus === 'UNPROTECTED' ||
            p.protectionStatus === 'PARTIAL_PROTECTION' ||
            (p.protectedQty != null && p.protectedQty + 1e-6 < p.remainingQty))))
  );
  if (unsafeConnPos) {
    return {
      allowed: false,
      reason: `يوجد مركز حرج أو غير محمي بالكامل (${unsafeConnPos.symbol}: ${unsafeConnPos.status} / ${unsafeConnPos.protectionStatus}) — يُحظر فتح صفقات جديدة حتى تأمينه`,
    };
  }

  // 4b. Price Integrity, Source Isolation & Feed Staleness Guard
  if (!Number.isFinite(markPrice) || markPrice <= 0) {
    return { allowed: false, reason: 'السعر اللحظي غير صالح أو غير متاح على المنصة المستهدفة' };
  }
  if (typeof input.feedTs === 'number') {
    if (!Number.isFinite(input.feedTs) || input.feedTs <= 0) {
      return { allowed: false, reason: 'توقيت تغذية الأسعار غير صالح' };
    }
    if (input.feedTs > Date.now() + 30_000) {
      return { allowed: false, reason: 'توقيت تغذية الأسعار غير منطقي (في المستقبل)' };
    }
    const maxStale = input.maxFeedStalenessMs ?? 15_000;
    if (Date.now() - input.feedTs > maxStale) {
      return {
        allowed: false,
        reason: `تغذية الأسعار متوقفة أو قديمة (${Math.round((Date.now() - input.feedTs) / 1000)}ث) — تم إيقاف التنفيذ الحقيقي للأمان`,
      };
    }
  }
  if (input.priceSource) {
    const expectedPrefix = `${connection.exchange}:`;
    if (!input.priceSource.startsWith(expectedPrefix)) {
      return {
        allowed: false,
        reason: `مصدر السعر (${input.priceSource}) لا يطابق المنصة النشطة (${connection.exchange})`,
      };
    }
  }

  // 5. Account Snapshot & Available Balance
  if (!snapshot || snapshot.connectionId !== connection.id || snapshot.accountStatus === 'ERROR') {
    return { allowed: false, reason: 'حالة رصيد المنصة غير متزامنة — يرجى المزامنة أولاً' };
  }
  if (snapshot.availableBalanceUsdt <= 0) {
    return { allowed: false, reason: 'الرصيد المتاح في المنصة يساوي صفراً' };
  }

  // 6. Signal & Strategy Validity
  if (!evaluation || !evaluation.plan || !evaluation.plan.ok || !evaluation.dir) {
    return { allowed: false, reason: 'إشارة أو خطة التداول غير صالحة' };
  }
  if (evaluation.earlyEntry && (!evaluation.earlyEntry.stillValid || evaluation.earlyEntry.fomoChasing)) {
    return { allowed: false, reason: 'تم رفض الإشارة لأنها أصبحت متأخرة (Anti-FOMO)' };
  }

  const maxAge = input.maxSignalAgeMs ?? 20 * 60_000;
  if (evaluation.tClose && Date.now() - evaluation.tClose > maxAge) {
    return { allowed: false, reason: 'الإشارة قديمة ومنتهية الصلاحية للتنفيذ الحقيقي' };
  }

  // 7. Spread & Liquidity Protection
  if (typeof vol24h === 'number' && vol24h < liveSettings.minVolumeUsdt) {
    return {
      allowed: false,
      reason: `سيولة العملة (${(vol24h / 1e6).toFixed(1)}M) أقل من حد الأمان (${(liveSettings.minVolumeUsdt / 1e6).toFixed(1)}M)`,
    };
  }
  if (typeof spreadBps === 'number' && spreadBps > liveSettings.maxSpreadBps) {
    return {
      allowed: false,
      reason: `السبريد مرتفع (${spreadBps.toFixed(1)} bps > ${liveSettings.maxSpreadBps} bps)`,
    };
  }

  // 8. Duplicate Client Order ID Guard
  if (existingOrders.some((o) => o.clientOrderId === clientOrderId)) {
    return { allowed: false, reason: 'طلب مكرر بنفس clientOrderId — تم الحجب لمنع التكرار' };
  }

  // 9. Daily Loss Limit Guard
  const todayPrefix = new Date().toISOString().slice(0, 10);
  const todayRealized = existingPositions
    .filter((p) => p.closedAt && p.closedAt.startsWith(todayPrefix))
    .reduce((acc, p) => acc + p.realizedPnlUsdt, 0);
  if (todayRealized <= -Math.abs(liveSettings.dailyLossLimitUsdt)) {
    return {
      allowed: false,
      reason: `تم بلوغ حد الخسارة اليومي الحقيقي (${todayRealized.toFixed(2)}$ / -${liveSettings.dailyLossLimitUsdt}$)`,
    };
  }

  // 10. Open Positions / Duplicate Symbol / Cooldown / Directional Caps
  const positionSide: 'LONG' | 'SHORT' = evaluation.dir > 0 ? 'LONG' : 'SHORT';

  if (connection.marketType === 'spot' && positionSide === 'SHORT') {
    return { allowed: false, reason: 'التداول الفوري (Spot) لا يدعم صفقات البيع على المكشوف (SHORT)' };
  }

  if (openPos.length >= liveSettings.maxOpenPositions) {
    return {
      allowed: false,
      reason: `تم بلوغ الحد الأقصى للصفقات الحقيقية المفتوحة (${liveSettings.maxOpenPositions})`,
    };
  }

  if (openPos.some((p) => p.symbol === symbol)) {
    return { allowed: false, reason: `يوجد مركز حقيقي مفتوح بالفعل على ${symbol}` };
  }

  const sameSideCount = openPos.filter((p) => p.side === positionSide).length;
  if (sameSideCount >= liveSettings.maxSameSidePositions) {
    return {
      allowed: false,
      reason: `تجاوز حد التعرض الاتجاهي ${positionSide} (${sameSideCount}/${liveSettings.maxSameSidePositions})`,
    };
  }

  const lastOrderForSym = existingOrders.find(
    (o) => o.symbol === symbol && o.purpose === 'ENTRY' && o.status !== 'REJECTED'
  );
  if (lastOrderForSym) {
    const elapsedSec = (Date.now() - new Date(lastOrderForSym.createdAt).getTime()) / 1000;
    if (elapsedSec < liveSettings.cooldownSec) {
      return {
        allowed: false,
        reason: `فترة تهدئة نشطة لـ ${symbol} (متبقي ${Math.ceil(liveSettings.cooldownSec - elapsedSec)} ثانية)`,
      };
    }
  }

  // 11. Sizing & Stop/Liquidation Validation
  const equity = Math.max(0, snapshot.totalBalanceUsdt);
  const avail = Math.max(0, snapshot.availableBalanceUsdt);
  const riskPct = Math.min(liveSettings.riskPct, Number(input.customRiskPct ?? liveSettings.riskPct));
  const riskUsd = Math.max(0, equity * (riskPct / 100));

  const currentHeatPct = openPos.reduce((acc, p) => {
    const rDist = p.stopLoss ? Math.abs(p.entryPrice - p.stopLoss) : p.entryPrice * 0.02;
    const riskP = rDist * p.remainingQty;
    return acc + (equity > 0 ? (riskP / equity) * 100 : 0);
  }, 0);
  if (currentHeatPct + riskPct > liveSettings.maxPortfolioHeatPct) {
    return {
      allowed: false,
      reason: `مخاطرة المحفظة الإجمالية (${(currentHeatPct + riskPct).toFixed(2)}%) تتجاوز الحد (${liveSettings.maxPortfolioHeatPct}%)`,
    };
  }

  if (connection.marketType === 'spot' && positionSide === 'SHORT') {
    return { allowed: false, reason: 'حسابات Spot لا تدعم صفقات البيع على المكشوف (SHORT)' };
  }

  const rawEntry = Number(evaluation.plan.entry || markPrice || evaluation.price);
  const rawStop = Number(evaluation.plan.stop || 0);
  if (!(rawEntry > 0) || !(rawStop > 0)) {
    return { allowed: false, reason: 'سعر الدخول أو وقف الخسارة غير محدد' };
  }
  const riskDist = Math.abs(rawEntry - rawStop);
  if (riskDist <= 0) {
    return { allowed: false, reason: 'مسافة وقف الخسارة غير صالحة (صفر)' };
  }

  const entryPrice = quantizeTick(rawEntry, rules.tickSize);
  const stopLoss = quantizeTick(rawStop, rules.tickSize);
  const tpRaw = evaluation.plan.tps?.[0]?.p || null;
  const takeProfit = tpRaw ? quantizeTick(tpRaw, rules.tickSize) : null;

  const requestedLev = Math.max(1, Math.min(liveSettings.maxLeverage, Number(input.customLeverage ?? liveSettings.maxLeverage)));
  const maxByRiskQty = riskUsd / riskDist;
  const maxAssetMarginUsd = equity * (liveSettings.maxAssetExposurePct / 100);

  let leverage = resolveSymbolMaxLeverage({
    userMaxLev: requestedLev,
    symbolMaxLev: rules.maxLeverage,
    marketType: connection.marketType,
    brackets: rules.leverageBrackets,
    notional: maxByRiskQty * entryPrice,
  }).effectiveMaxLev;

  // Converge leverage against notional brackets and margin caps (3 passes)
  let qty = 0;
  let notionalUsdt = 0;
  for (let pass = 0; pass < 3; pass++) {
    const exposureLev = connection.marketType === 'spot' ? 1 : leverage;
    const maxAssetNotionalUsd =
      maxAssetMarginUsd > 0 ? maxAssetMarginUsd * exposureLev : liveSettings.maxPositionSizeUsdt;
    const maxNotionalAllowed = Math.min(
      liveSettings.maxPositionSizeUsdt,
      maxAssetNotionalUsd,
      avail * leverage * 0.92
    );
    const maxByCapQty = maxNotionalAllowed / entryPrice;
    const targetQty = Math.min(maxByRiskQty, maxByCapQty);
    qty = quantizeStep(targetQty, rules.stepSize);
    notionalUsdt = qty * entryPrice;
    const nextLev = resolveSymbolMaxLeverage({
      userMaxLev: requestedLev,
      symbolMaxLev: rules.maxLeverage,
      marketType: connection.marketType,
      brackets: rules.leverageBrackets,
      notional: notionalUsdt,
    }).effectiveMaxLev;
    if (nextLev === leverage) break;
    leverage = nextLev;
  }

  if (qty < rules.minQty || qty <= 0) {
    return {
      allowed: false,
      reason: `الكمية المحسوبة (${qty}) أقل من الحد الأدنى في المنصة (${rules.minQty})`,
    };
  }

  if (notionalUsdt < rules.minNotional) {
    return {
      allowed: false,
      reason: `قيمة الصفقة (${notionalUsdt.toFixed(2)}$) أقل من الحد الأدنى (${rules.minNotional}$)`,
    };
  }

  const effTakerFee = rules.takerFee ?? (connection.marketType === 'spot' ? 0.001 : 0.0005);
  const effMakerFee = rules.makerFee ?? (connection.marketType === 'spot' ? 0.001 : 0.0002);
  const orderType = evaluation.plan?.type === 'LIMIT' ? 'LIMIT' : 'MARKET';
  const dynSlipBps = estimateExecutionSlippageBps({
    side: positionSide,
    notionalUsd: notionalUsdt,
    price: entryPrice,
    book: input.book || null,
    spreadBps: spreadBps ?? input.book?.spreadBps,
    atrPct: input.atrPct ?? evaluation.atrp ?? 0,
    orderType,
  });
  const entryFeeRate = orderType === 'LIMIT' ? effMakerFee : effTakerFee;
  const roundTripCostRatio = entryFeeRate + effTakerFee + dynSlipBps / 1e4;
  const riskRatio = riskDist / entryPrice;
  const dynCostR = riskRatio > 0 ? roundTripCostRatio / riskRatio : 0;
  const tp1R = Number(evaluation.plan?.tps?.[0]?.r || 0);
  if (tp1R > 0 && tp1R - dynCostR < 0.7) {
    return {
      allowed: false,
      reason: `العائد الصافي للهدف الأول (${(tp1R - dynCostR).toFixed(2)}R) بعد العمولة والانزلاق (${dynSlipBps} bps) غير مجدٍ`,
    };
  }

  const marginUsdt = notionalUsdt / leverage;
  if (marginUsdt > avail) {
    return {
      allowed: false,
      reason: `الهامش المطلوب (${marginUsdt.toFixed(2)}$) يتجاوز الرصيد المتاح (${avail.toFixed(2)}$)`,
    };
  }

  let liqPrice = 0;
  let safetyBufferPct = 100;
  if (connection.marketType === 'futures') {
    const effMmr = calcMaintenanceMarginRate(notionalUsdt, 0.005, rules.leverageBrackets);
    liqPrice = calcLiquidationPrice({
      entry: entryPrice,
      lev: leverage,
      mmr: effMmr,
      long: positionSide === 'LONG',
      takerFee: effTakerFee,
    });
    const safety = validateStopBeforeLiquidation({
      entry: entryPrice,
      stop: stopLoss,
      liq: liqPrice,
      long: positionSide === 'LONG',
      minSafetyPct: liveSettings.minLiqSafetyPct,
    });
    safetyBufferPct = safety.safetyBufferPct;
    if (!safety.safetyOk) {
      return {
        allowed: false,
        reason: `وقف الخسارة لا يسبق التصفية بهامش أمان كافٍ (${safety.safetyBufferPct.toFixed(1)}% < ${liveSettings.minLiqSafetyPct}%)`,
      };
    }
  }

  return {
    allowed: true,
    computed: {
      side: positionSide === 'LONG' ? 'BUY' : 'SELL',
      positionSide,
      qty,
      entryPrice,
      stopLoss,
      takeProfit,
      leverage,
      notionalUsdt,
      marginUsdt,
      riskUsd: qty * riskDist,
      liqPrice,
      safetyBufferPct,
      slippageBps: dynSlipBps,
      estFeeUsd: +(notionalUsdt * (entryFeeRate + effTakerFee)).toFixed(4),
      takerFeeRate: effTakerFee,
    },
  };
}
