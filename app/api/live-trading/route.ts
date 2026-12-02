import { NextRequest, NextResponse } from 'next/server';
import { prepare, resolveModeConfig } from '@/shared/cx-engine/analyzer';
import { TF_MS } from '@/shared/cx-engine/indicators';
import { evaluate } from '@/shared/cx-engine/planner';
import { resolveAuthenticatedUser } from '@/backend/server/auth-guard';
import { fetchExchangeMarketContext } from '@/backend/server/exchange-market-data';
import { liveEngine } from '@/backend/server/live-engine';
import { platformRepo } from '@/backend/server/platform-repo';
import { repo } from '@/backend/server/repository';
import { getUserAccessState } from '@/backend/server/subscription-service';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const auth = await resolveAuthenticatedUser(req, req.nextUrl.searchParams.get('userId'));
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 401 });
    }
    const userId = auth.userId;
    const [access, liveSettings, connections, positions, orders, preFlight] = await Promise.all([
      getUserAccessState(userId),
      platformRepo.getLiveSettings(userId),
      platformRepo.listPublicConnections(userId),
      platformRepo.listLivePositions(userId),
      platformRepo.listLiveOrders(userId, 120),
      liveEngine.getLivePreFlight(userId),
    ]);

    const shouldSync =
      req.nextUrl.searchParams.get('sync') === '1' &&
      liveSettings.tradingMode === 'LIVE' &&
      Boolean(liveSettings.activeConnectionId);

    let snapshot = liveSettings.activeConnectionId
      ? await platformRepo.getLiveSnapshot(userId, liveSettings.activeConnectionId)
      : null;

    if (shouldSync && liveSettings.activeConnectionId) {
      const lastSyncMs = snapshot?.lastSyncAt ? new Date(snapshot.lastSyncAt).getTime() : 0;
      if (!Number.isFinite(lastSyncMs) || Date.now() - lastSyncMs >= 8_000) {
        const syncRes = await liveEngine
          .syncLiveAccount(userId, liveSettings.activeConnectionId)
          .catch(() => null);
        if (syncRes?.ok && syncRes.snapshot) {
          snapshot = syncRes.snapshot;
        } else {
          snapshot = await platformRepo.getLiveSnapshot(userId, liveSettings.activeConnectionId);
        }
        const [freshConns, freshPos, freshOrders] = await Promise.all([
          platformRepo.listPublicConnections(userId),
          platformRepo.listLivePositions(userId),
          platformRepo.listLiveOrders(userId, 120),
        ]);
        return NextResponse.json({
          ok: true,
          access,
          liveSettings,
          connections: freshConns,
          snapshot,
          positions: freshPos,
          orders: freshOrders,
          preFlight,
        });
      }
    }

    return NextResponse.json({
      ok: true,
      access,
      liveSettings,
      connections,
      snapshot,
      positions,
      orders,
      preFlight,
    });
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    let body: Record<string, any>;
    try {
      body = (await req.json()) || {};
    } catch {
      return NextResponse.json({ ok: false, error: 'Invalid JSON payload' }, { status: 400 });
    }
    const auth = await resolveAuthenticatedUser(req, body.userId);
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 401 });
    }
    const userId = auth.userId;
    const action = String(body.action || '');

    if (action === 'switch_mode') {
      const targetMode = body.targetMode === 'LIVE' ? 'LIVE' : 'PAPER';
      const result = await liveEngine.switchTradingMode({
        userId,
        targetMode,
        connectionId: body.connectionId ? String(body.connectionId) : undefined,
        confirmLive: Boolean(body.confirmLive),
        keepOpenManaged: body.keepOpenManaged !== undefined ? Boolean(body.keepOpenManaged) : undefined,
      });
      const [connections, snapshot, positions, preFlight] = await Promise.all([
        platformRepo.listPublicConnections(userId),
        platformRepo.getLiveSnapshot(userId, result.liveSettings?.activeConnectionId),
        platformRepo.listLivePositions(userId),
        liveEngine.getLivePreFlight(userId),
      ]);
      return NextResponse.json(
        { ...result, connections, snapshot, positions, preFlight },
        { status: result.ok ? 200 : 400 }
      );
    }

    if (action === 'sync_account') {
      const connectionId = body.connectionId ? String(body.connectionId) : undefined;
      if (connectionId) {
        const cfg = await platformRepo.getLiveSettings(userId);
        cfg.activeConnectionId = connectionId;
        await platformRepo.saveLiveSettings(cfg);
      }
      const syncRes = await liveEngine.syncLiveAccount(userId, connectionId);
      const [liveSettings, connections, positions, orders, preFlight] = await Promise.all([
        platformRepo.getLiveSettings(userId),
        platformRepo.listPublicConnections(userId),
        platformRepo.listLivePositions(userId),
        platformRepo.listLiveOrders(userId, 120),
        liveEngine.getLivePreFlight(userId, connectionId),
      ]);
      return NextResponse.json(
        { ...syncRes, liveSettings, connections, positions, orders, preFlight },
        { status: syncRes.ok ? 200 : 400 }
      );
    }

    if (action === 'update_live_settings') {
      const access = await getUserAccessState(userId);
      if (!access.hasAccess) {
        return NextResponse.json({ ok: false, error: 'Active subscription required' }, { status: 403 });
      }
      const current = await platformRepo.getLiveSettings(userId);
      const patch = body.settings || {};
      const next = {
        ...current,
        activeConnectionId:
          patch.activeConnectionId !== undefined
            ? patch.activeConnectionId || null
            : current.activeConnectionId,
        manageOpenOnLiveOff:
          patch.manageOpenOnLiveOff !== undefined
            ? Boolean(patch.manageOpenOnLiveOff)
            : current.manageOpenOnLiveOff,
        liveEmergencyCloseOnStop:
          patch.liveEmergencyCloseOnStop !== undefined
            ? Boolean(patch.liveEmergencyCloseOnStop)
            : current.liveEmergencyCloseOnStop,
        autoTradeEnabled:
          patch.autoTradeEnabled !== undefined
            ? Boolean(patch.autoTradeEnabled) && current.tradingMode === 'LIVE' && access.capabilities.allowAutoTrade
            : current.autoTradeEnabled,
        riskPct: Math.max(0.1, Math.min(5, Number(patch.riskPct ?? current.riskPct))),
        maxLeverage: Math.max(1, Math.min(25, Math.round(Number(patch.maxLeverage ?? current.maxLeverage)))),
        maxOpenPositions: Math.max(1, Math.min(10, Math.round(Number(patch.maxOpenPositions ?? current.maxOpenPositions)))),
        maxPortfolioHeatPct: Math.max(0.5, Math.min(15, Number(patch.maxPortfolioHeatPct ?? current.maxPortfolioHeatPct))),
        maxPositionSizeUsdt: Math.max(5, Number(patch.maxPositionSizeUsdt ?? current.maxPositionSizeUsdt)),
        maxAssetExposurePct: Math.max(5, Math.min(100, Number(patch.maxAssetExposurePct ?? current.maxAssetExposurePct))),
        maxSameSidePositions: Math.max(1, Math.min(6, Math.round(Number(patch.maxSameSidePositions ?? current.maxSameSidePositions)))),
        dailyLossLimitUsdt: Math.max(5, Number(patch.dailyLossLimitUsdt ?? current.dailyLossLimitUsdt)),
        maxSpreadBps: Math.max(1, Math.min(30, Number(patch.maxSpreadBps ?? current.maxSpreadBps))),
        minVolumeUsdt: Math.max(0, Number(patch.minVolumeUsdt ?? current.minVolumeUsdt)),
        minLiqSafetyPct: Math.max(15, Math.min(70, Number(patch.minLiqSafetyPct ?? current.minLiqSafetyPct))),
        cooldownSec: Math.max(10, Math.min(3600, Math.round(Number(patch.cooldownSec ?? current.cooldownSec)))),
        allowedSymbols: Array.isArray(patch.allowedSymbols)
          ? [...new Set<string>(patch.allowedSymbols.map((s: any) => String(s).trim().toUpperCase()).filter(Boolean))]
          : current.allowedSymbols,
      };
      const saved = await platformRepo.saveLiveSettings(next);
      const preFlight = await liveEngine.getLivePreFlight(userId);
      return NextResponse.json({ ok: true, liveSettings: saved, preFlight });
    }

    if (action === 'emergency_stop') {
      const res = await liveEngine.triggerLiveEmergencyStop({
        userId,
        reason: body.reason ? String(body.reason) : undefined,
        closeOpenPositions: Boolean(body.closeOpenPositions),
      });
      const [positions, orders, snapshot] = await Promise.all([
        platformRepo.listLivePositions(userId),
        platformRepo.listLiveOrders(userId, 120),
        platformRepo.getLiveSnapshot(userId),
      ]);
      return NextResponse.json({ ...res, positions, orders, snapshot }, { status: res.ok ? 200 : 400 });
    }

    if (action === 'clear_emergency') {
      const cfg = await platformRepo.getLiveSettings(userId);
      cfg.liveEmergencyStopped = false;
      cfg.liveEmergencyReason = null;
      await platformRepo.saveLiveSettings(cfg);
      await platformRepo.appendAuditLog({
        actorUserId: userId,
        actorRole: 'user',
        action: 'LIVE_EMERGENCY_CLEARED',
        targetType: 'live_settings',
        targetId: userId,
        outcome: 'SUCCESS',
        reason: 'Live emergency stop state cleared',
      });
      const preFlight = await liveEngine.getLivePreFlight(userId);
      return NextResponse.json({ ok: true, liveSettings: cfg, preFlight });
    }

    if (action === 'close_live_position') {
      const res = await liveEngine.closeLivePosition({
        userId,
        positionId: String(body.positionId || ''),
        reason: body.reason ? String(body.reason) : 'Manual close from Live Wallet',
      });
      const [positions, orders, snapshot] = await Promise.all([
        platformRepo.listLivePositions(userId),
        platformRepo.listLiveOrders(userId, 120),
        platformRepo.getLiveSnapshot(userId),
      ]);
      return NextResponse.json({ ...res, positions, orders, snapshot }, { status: res.ok ? 200 : 400 });
    }

    if (action === 'cancel_live_order') {
      const res = await liveEngine.cancelLiveOrder(userId, String(body.orderId || ''));
      const [orders, snapshot] = await Promise.all([
        platformRepo.listLiveOrders(userId, 120),
        platformRepo.getLiveSnapshot(userId),
      ]);
      return NextResponse.json({ ...res, orders, snapshot }, { status: res.ok ? 200 : 400 });
    }

    if (action === 'execute_live') {
      const symbol = String(body.symbol || '').toUpperCase();
      if (!symbol || !/^[A-Z0-9]+$/.test(symbol)) {
        return NextResponse.json({ ok: false, error: 'Invalid symbol format' }, { status: 400 });
      }
      const [settings, liveCfg, userTelemetry] = await Promise.all([
        repo.getBotSettings(userId),
        platformRepo.getLiveSettings(userId),
        repo.getSignalAnalytics(userId, 200).catch(() => []),
      ]);
      const { buildAdaptiveIntelligenceProfile, DEFAULT_CLASSIC_WEIGHTS } = await import('@/shared/cx-engine/analytics');
      const adaptiveProfile = buildAdaptiveIntelligenceProfile(
        userTelemetry,
        settings.earlyWeights,
        settings.classicWeights || DEFAULT_CLASSIC_WEIGHTS
      );
      const conn = liveCfg.activeConnectionId
        ? await platformRepo.getPublicConnection(userId, liveCfg.activeConnectionId)
        : null;
      if (!conn) {
        return NextResponse.json({ ok: false, error: 'No active exchange connection for Live Trading' }, { status: 400 });
      }

      const snap = await platformRepo.getLiveSnapshot(userId, conn.id);
      const tfs = resolveModeConfig(settings.mode, settings.earlyTriggerTf);
      const trigMs = TF_MS[tfs.trigger] || 900e3;
      const tfList = [...new Set([tfs.trigger, tfs.setup, tfs.trend, tfs.htf].filter(Boolean) as string[])];

      // Strictly isolate market data (candles, tick, orderbook, 24h volume, funding, symbol metadata) to the active exchange
      const exCtx = await fetchExchangeMarketContext({
        exchange: conn.exchange,
        marketType: conn.marketType,
        isTestnet: conn.isTestnet,
        symbol,
        tfList,
        htfTf: tfs.htf ?? undefined,
      });

      if (!exCtx.ok || !(exCtx.lastPrice > 0)) {
        return NextResponse.json(
          {
            ok: false,
            error: exCtx.error || `Failed to fetch live market data from ${conn.exchange.toUpperCase()} (${conn.marketType})`,
          },
          { status: 400 }
        );
      }

      const ctx = prepare(exCtx.candlesMap, tfs, exCtx.meta, {
        mode: settings.mode,
        earlyTriggerTf: settings.earlyTriggerTf,
        minScore: settings.minScore,
        strongScore: settings.strongScore,
        watchScore: settings.watchScore,
        equity: snap?.totalBalanceUsdt || 100,
        riskPct: liveCfg.riskPct,
        maxLev: liveCfg.maxLeverage,
        takerFee: settings.takerFee,
        makerFee: settings.makerFee,
        slip: settings.slippage,
        minLiqSafetyPct: liveCfg.minLiqSafetyPct,
        minVolumeUsdt: liveCfg.minVolumeUsdt,
        maxSpreadBps: liveCfg.maxSpreadBps,
        tpPcts: settings.tpPcts,
        limitExpireBars: settings.limitExpireBars,
        cancelChasedAtr: settings.cancelChasedAtr,
        useFvgFilter: settings.filterFlags?.useFvg ?? true,
        useObFilter: settings.filterFlags?.useOb ?? true,
        useChochBosFilter: settings.filterFlags?.useChochBos ?? true,
        useMomentumFilter: settings.filterFlags?.useMomentum ?? true,
        useOrderFlowFilter: settings.filterFlags?.useOrderFlow ?? true,
        btcFilterEnabled: settings.btcFilterEnabled !== false,
        btcShockBlock: settings.filterFlags?.btcShockBlock ?? true,
        liquidityRadarGate: settings.liquidityRadarGate ?? settings.filterFlags?.liquidityRadarGate ?? true,
        earlyWeights: settings.earlyWeights,
        classicWeights: settings.classicWeights || DEFAULT_CLASSIC_WEIGHTS,
        adaptiveProfile,
      });
      const T = ctx.B.trigger;
      if (!T || T.n < 80) {
        return NextResponse.json(
          { ok: false, error: `Insufficient candle history from ${conn.exchange.toUpperCase()} for live execution` },
          { status: 400 }
        );
      }

      const bookArg = exCtx.book;
      const spreadBps = exCtx.spreadBps ?? bookArg?.spreadBps;
      const vol24h = exCtx.vol24h;

      const evaluation = evaluate(ctx, T.n - 1, {
        sym: symbol,
        price: exCtx.lastPrice,
        deriv: exCtx.deriv,
        book: bookArg,
        microCandles: exCtx.microCandles,
        vol24h,
        minVolumeUsdt: liveCfg.minVolumeUsdt,
        maxSpreadBps: liveCfg.maxSpreadBps,
        now: Date.now(),
      });

      if (!evaluation || !evaluation.dir || !evaluation.plan?.ok) {
        return NextResponse.json(
          {
            ok: false,
            reason: evaluation?.plan?.why || 'No valid execution setup per current server evaluation',
          },
          { status: 400 }
        );
      }

      const res = await liveEngine.executeLiveSignal({
        userId,
        symbol,
        evaluation,
        markPrice: exCtx.markPrice || exCtx.lastPrice,
        feedTs: exCtx.feedTs,
        priceSource: exCtx.priceSource,
        vol24h,
        spreadBps,
        adaptiveRiskMultiplier: adaptiveProfile.riskMultiplier,
        clientOrderId: body.clientOrderId ? String(body.clientOrderId) : undefined,
        customRiskPct: body.riskPct != null ? Number(body.riskPct) : undefined,
        customLeverage: body.leverage != null ? Number(body.leverage) : undefined,
        trigMs,
        source: 'MANUAL',
      });

      const [positions, orders, updatedSnap] = await Promise.all([
        platformRepo.listLivePositions(userId),
        platformRepo.listLiveOrders(userId, 120),
        platformRepo.getLiveSnapshot(userId, conn.id),
      ]);

      return NextResponse.json(
        {
          ok: res.ok,
          reason: res.reason,
          position: res.position,
          order: res.order,
          positions,
          orders,
          snapshot: updatedSnap,
        },
        { status: res.ok ? 200 : 400 }
      );
    }

    return NextResponse.json({ ok: false, error: 'Unknown action' }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}
