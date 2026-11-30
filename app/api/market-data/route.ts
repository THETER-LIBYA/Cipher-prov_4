import { NextRequest, NextResponse } from 'next/server';
import { resolveModeConfig } from '@/shared/cx-engine/analyzer';
import type { ExchangeId, ExchangeMarketType, TradingModeKey } from '@/shared/cx-engine/types';
import { resolveAuthenticatedUser } from '@/backend/server/auth-guard';
import { fetchExchangeMarketContext } from '@/backend/server/exchange-market-data';
import { platformRepo } from '@/backend/server/platform-repo';

export const dynamic = 'force-dynamic';

const VALID_MODES = new Set<TradingModeKey>(['early', 'scalp', 'intraday', 'swing']);
const VALID_EARLY_TFS = new Set(['5m', '15m', '1h']);

export async function GET(req: NextRequest) {
  try {
    const auth = await resolveAuthenticatedUser(req, req.nextUrl.searchParams.get('userId'));
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 403 });
    }

    const rawSym = String(req.nextUrl.searchParams.get('symbol') || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{2,20}$/.test(rawSym)) {
      return NextResponse.json({ ok: false, error: 'Invalid symbol parameter' }, { status: 400 });
    }

    const rawMode = String(req.nextUrl.searchParams.get('mode') || 'early').trim() as TradingModeKey;
    const mode: TradingModeKey = VALID_MODES.has(rawMode) ? rawMode : 'early';
    const rawEarlyTf = String(req.nextUrl.searchParams.get('earlyTriggerTf') || '15m').trim();
    const earlyTriggerTf = VALID_EARLY_TFS.has(rawEarlyTf) ? rawEarlyTf : '15m';
    const requestedConnId = String(req.nextUrl.searchParams.get('connectionId') || '').trim();

    const liveCfg = await platformRepo.getLiveSettings(auth.userId);
    const connId =
      requestedConnId ||
      (liveCfg.tradingMode === 'LIVE' && liveCfg.activeConnectionId ? liveCfg.activeConnectionId : '');
    const conn = connId ? await platformRepo.getPublicConnection(auth.userId, connId) : null;

    const exchange: ExchangeId = conn?.exchange || 'binance';
    const marketType: ExchangeMarketType = conn?.marketType || 'futures';
    const isTestnet = Boolean(conn?.isTestnet);

    const tfs = resolveModeConfig(mode, earlyTriggerTf);
    const tfList = [...new Set([tfs.trigger, tfs.setup, tfs.trend, tfs.htf].filter(Boolean) as string[])];

    const ctx = await fetchExchangeMarketContext({
      exchange,
      marketType,
      isTestnet,
      symbol: rawSym,
      tfList,
      htfTf: tfs.htf ?? undefined,
    });

    if (!ctx.ok) {
      return NextResponse.json(
        { ok: false, exchange, marketType, isTestnet, error: ctx.error || 'Failed to fetch market context' },
        { status: 502 }
      );
    }

    return NextResponse.json({
      ok: true,
      exchange: ctx.exchange,
      marketType: ctx.marketType,
      isTestnet,
      symbol: ctx.symbol,
      markPrice: ctx.markPrice,
      lastPrice: ctx.lastPrice,
      feedTs: ctx.feedTs,
      priceSource: ctx.priceSource,
      meta: ctx.meta,
      rules: ctx.rules,
      candlesMap: ctx.candlesMap,
      microCandles: ctx.microCandles,
      book: ctx.book,
      deriv: ctx.deriv,
      vol24h: ctx.vol24h,
      spreadBps: ctx.spreadBps,
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: String(err?.message || err) },
      { status: 500 }
    );
  }
}
