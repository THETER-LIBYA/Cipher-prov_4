import type {
  Candle,
  DerivData,
  ExchangeId,
  ExchangeMarketType,
  OrderBookAnalysis,
  SymbolMeta,
} from '../../shared/cx-engine/types';
import { resolveExchangeAdapter } from './adapters';
import { binanceServer } from './binance-client';
import type { ExchangeOrderBookSnapshot, ExchangeSymbolRules, HttpFetchLike } from './exchange-adapter';

export function analyzeOrderBookSnapshot(
  dp: ExchangeOrderBookSnapshot | { bids: [number, number][]; asks: [number, number][] } | null
): OrderBookAnalysis | null {
  if (!dp || !dp.bids.length || !dp.asks.length) return null;
  const mid = (dp.bids[0][0] + dp.asks[0][0]) / 2;
  if (!(mid > 0)) return null;
  const spreadBps = ((dp.asks[0][0] - dp.bids[0][0]) / mid) * 1e4;
  const maxP = dp.bids[dp.bids.length - 1][0];
  const minP = dp.asks[dp.asks.length - 1][0];
  const band = Math.max(0.0005, Math.min(0.005, ((mid - maxP) / mid + (minP - mid) / mid) / 2));
  const bandLo = mid * (1 - band);
  const bandHi = mid * (1 + band);
  let bid05 = 0;
  let ask05 = 0;
  let maxBid = { p: 0, usd: 0 };
  let maxAsk = { p: 0, usd: 0 };
  for (const [p, q] of dp.bids) {
    const usd = p * q;
    if (p >= bandLo) bid05 += usd;
    if (usd > maxBid.usd) maxBid = { p, usd };
  }
  for (const [p, q] of dp.asks) {
    const usd = p * q;
    if (p <= bandHi) ask05 += usd;
    if (usd > maxAsk.usd) maxAsk = { p, usd };
  }
  const imb05 = bid05 + ask05 > 0 ? (bid05 - ask05) / (bid05 + ask05) : 0;
  return {
    imb05,
    bandPct: band * 100,
    spreadBps,
    bid05,
    ask05,
    bidWall: maxBid.usd > 5e4 ? maxBid : null,
    askWall: maxAsk.usd > 5e4 ? maxAsk : null,
    bids: dp.bids,
    asks: dp.asks,
    mid,
    t: 'ts' in dp && typeof dp.ts === 'number' ? dp.ts : Date.now(),
  };
}

export interface ExchangeMarketContextResult {
  ok: boolean;
  error?: string;
  exchange: ExchangeId;
  marketType: ExchangeMarketType;
  symbol: string;
  markPrice: number;
  lastPrice: number;
  feedTs: number;
  priceSource: string;
  meta: Partial<SymbolMeta>;
  rules: ExchangeSymbolRules;
  candlesMap: Record<string, Candle[]>;
  microCandles: Record<string, Candle[]>;
  book: OrderBookAnalysis | null;
  vol24h?: number;
  spreadBps?: number;
  deriv: DerivData;
}

const MAX_CANDLE_STALENESS_MS = 6 * 3600_000;

export async function fetchExchangeMarketContext(params: {
  exchange: ExchangeId;
  marketType: ExchangeMarketType;
  isTestnet: boolean;
  symbol: string;
  tfList: string[];
  htfTf?: string;
  maxPriceStalenessMs?: number;
  fetchImpl?: HttpFetchLike;
}): Promise<ExchangeMarketContextResult> {
  const { exchange, marketType, isTestnet, tfList, htfTf, fetchImpl } = params;
  const symbol = String(params.symbol || '').toUpperCase();
  const adapter = resolveExchangeAdapter(exchange, marketType, fetchImpl);
  const maxStale = params.maxPriceStalenessMs ?? 20_000;

  const [rules, tick, meta] = await Promise.all([
    adapter.fetchSymbolRules(symbol),
    adapter.fetchMarketPrice
      ? adapter.fetchMarketPrice({ isTestnet }, symbol).catch(() => null)
      : Promise.resolve(null),
    adapter.fetchSymbolMeta ? adapter.fetchSymbolMeta(symbol, { isTestnet }).catch(() => null) : Promise.resolve(null),
  ]);

  if (rules.symbolExists === false) {
    return {
      ok: false,
      error: `الزوج ${symbol} غير مدعوم أو غير متاح للتداول على ${exchange.toUpperCase()} (${marketType.toUpperCase()})`,
      exchange,
      marketType,
      symbol,
      markPrice: 0,
      lastPrice: 0,
      feedTs: 0,
      priceSource: `${exchange}:${marketType}`,
      meta: {},
      rules,
      candlesMap: {},
      microCandles: {},
      book: null,
      deriv: {},
    };
  }

  if (!tick || !(tick.price > 0)) {
    return {
      ok: false,
      error: `تعذر جلب السعر الحقيقي المباشر لـ ${symbol} من ${exchange.toUpperCase()} (${marketType})`,
      exchange,
      marketType,
      symbol,
      markPrice: 0,
      lastPrice: 0,
      feedTs: 0,
      priceSource: `${exchange}:${marketType}`,
      meta: meta || {},
      rules,
      candlesMap: {},
      microCandles: {},
      book: null,
      deriv: {},
    };
  }

  if (tick.ts > 0 && Date.now() - tick.ts > maxStale) {
    return {
      ok: false,
      error: `بيانات السعر من ${exchange.toUpperCase()} قديمة (${Math.round((Date.now() - tick.ts) / 1000)}ث) — تم حجب التنفيذ لحماية الحساب`,
      exchange,
      marketType,
      symbol,
      markPrice: tick.markPrice ?? tick.price,
      lastPrice: tick.price,
      feedTs: tick.ts,
      priceSource: tick.source,
      meta: meta || {},
      rules,
      candlesMap: {},
      microCandles: {},
      book: null,
      deriv: {},
    };
  }

  if (!adapter.fetchCandles) {
    return {
      ok: false,
      error: `محوّل ${exchange.toUpperCase()} لا يدعم جلب الشموع المعزولة`,
      exchange,
      marketType,
      symbol,
      markPrice: 0,
      lastPrice: 0,
      feedTs: 0,
      priceSource: tick.source,
      meta: meta || {},
      rules,
      candlesMap: {},
      microCandles: {},
      book: null,
      deriv: {},
    };
  }

  const candlesMap: Record<string, Candle[]> = {};
  try {
    const klineResults = await Promise.all(
      tfList.map((tf) => adapter.fetchCandles!({ isTestnet }, symbol, tf, tf === htfTf ? 120 : 400))
    );
    tfList.forEach((tf, idx) => {
      candlesMap[tf] = (klineResults[idx] || []).filter((c) => c.x !== false);
    });
  } catch (err: any) {
    return {
      ok: false,
      error: `فشل جلب شموع ${symbol} من ${exchange.toUpperCase()}: ${String(err?.message || err)}`,
      exchange,
      marketType,
      symbol,
      markPrice: tick.markPrice ?? tick.price,
      lastPrice: tick.price,
      feedTs: tick.ts,
      priceSource: tick.source,
      meta: meta || {},
      rules,
      candlesMap: {},
      microCandles: {},
      book: null,
      deriv: {},
    };
  }

  const trigTf = tfList[0];
  const trigCandles = candlesMap[trigTf] || [];
  if (!trigCandles.length) {
    return {
      ok: false,
      error: `بيانات شموع ${symbol} غير متوفرة من ${exchange.toUpperCase()}`,
      exchange,
      marketType,
      symbol,
      markPrice: tick.markPrice ?? tick.price,
      lastPrice: tick.price,
      feedTs: tick.ts,
      priceSource: tick.source,
      meta: meta || {},
      rules,
      candlesMap,
      microCandles: {},
      book: null,
      deriv: {},
    };
  }
  const latestCandleTs = trigCandles[trigCandles.length - 1].t;
  if (Date.now() - latestCandleTs > MAX_CANDLE_STALENESS_MS) {
    return {
      ok: false,
      error: `شموع ${symbol} على ${exchange.toUpperCase()} قديمة أو متوقفة`,
      exchange,
      marketType,
      symbol,
      markPrice: tick.markPrice ?? tick.price,
      lastPrice: tick.price,
      feedTs: tick.ts,
      priceSource: tick.source,
      meta: meta || {},
      rules,
      candlesMap,
      microCandles: {},
      book: null,
      deriv: {},
    };
  }

  // Strictly isolated orderbook, 24h volume, funding & micro candles from the target exchange ONLY
  const microCandles: Record<string, Candle[]> = {};
  if (candlesMap['5m']?.length) microCandles['5m'] = candlesMap['5m'].slice(-90);

  const [c1mRes, c5mRes, dpRes, tk24Res, fundRes] = await Promise.allSettled([
    adapter.fetchCandles({ isTestnet }, symbol, '1m', 90),
    microCandles['5m'] ? Promise.resolve(microCandles['5m']) : adapter.fetchCandles({ isTestnet }, symbol, '5m', 90),
    adapter.fetchOrderBook ? adapter.fetchOrderBook({ isTestnet }, symbol, 100) : Promise.resolve(null),
    adapter.fetch24hStats ? adapter.fetch24hStats({ isTestnet }, symbol) : Promise.resolve(null),
    adapter.fetchFundingInfo ? adapter.fetchFundingInfo({ isTestnet }, symbol) : Promise.resolve(null),
  ]);

  if (c1mRes.status === 'fulfilled' && Array.isArray(c1mRes.value)) microCandles['1m'] = c1mRes.value;
  if (c5mRes.status === 'fulfilled' && Array.isArray(c5mRes.value) && !microCandles['5m']) {
    microCandles['5m'] = c5mRes.value;
  }

  const book = dpRes.status === 'fulfilled' ? analyzeOrderBookSnapshot(dpRes.value) : null;
  const vol24h = tk24Res.status === 'fulfilled' && tk24Res.value ? tk24Res.value.vol24h : undefined;
  const spreadBps = book?.spreadBps;

  const deriv: DerivData = {};
  if (fundRes.status === 'fulfilled' && fundRes.value) {
    deriv.funding = fundRes.value.fundingRate;
    deriv.fundingMs = fundRes.value.nextFundingMs;
    const idxPx = fundRes.value.indexPrice ?? 0;
    const mkPx = fundRes.value.markPrice ?? 0;
    if (idxPx > 0 && mkPx > 0) {
      deriv.basisBps = (1e4 * (mkPx - idxPx)) / idxPx;
    }
  }

  // Binance-specific derivatives telemetry ONLY when active exchange is Binance Futures mainnet/testnet
  if (exchange === 'binance' && marketType === 'futures' && !fetchImpl) {
    try {
      const [oi, ls, top, tk] = await Promise.allSettled([
        binanceServer.oiHist(symbol, '15m', 20),
        binanceServer.lsGlobal(symbol, '15m', 1),
        binanceServer.lsTop(symbol, '15m', 1),
        binanceServer.taker(symbol, '15m', 4),
      ]);
      if (oi.status === 'fulfilled' && Array.isArray(oi.value) && oi.value.length >= 17) {
        const arr = oi.value.map((x: any) => Number(x.sumOpenInterestValue || x.sumOpenInterest));
        const n = arr.length;
        deriv.oiChg1h = 100 * (arr[n - 1] / arr[n - 5] - 1);
        deriv.oiChg4h = 100 * (arr[n - 1] / arr[n - 17] - 1);
        deriv.oiUsd = arr[n - 1];
      }
      if (ls.status === 'fulfilled' && ls.value?.[0]) {
        deriv.lsRatio = Number(ls.value[0].longShortRatio);
        deriv.lsLongPct = Number(ls.value[0].longAccount) * 100;
      }
      if (top.status === 'fulfilled' && top.value?.[0]) {
        deriv.topLongPct = Number(top.value[0].longAccount) * 100;
      }
      if (tk.status === 'fulfilled' && Array.isArray(tk.value) && tk.value.length) {
        let b = 0;
        let s = 0;
        for (const x of tk.value) {
          b += Number(x.buyVol);
          s += Number(x.sellVol);
        }
        if (s > 0) deriv.takerRatio = b / s;
      }
    } catch {
      // partial Binance derivatives ok
    }
  }

  const effectiveMeta: Partial<SymbolMeta> = {
    sym: rules.symbol,
    base: rules.symbol.replace(/(USDT|USDC)$/, ''),
    tick: rules.tickSize,
    step: rules.stepSize * (rules.contractSize || 1),
    minQty: rules.minQty * (rules.contractSize || 1),
    minNotional: rules.minNotional,
    maxLeverage: rules.maxLeverage,
    leverageBrackets: rules.leverageBrackets,
    marketType: rules.marketType ?? marketType,
    exchange,
    takerFee: rules.takerFee,
    makerFee: rules.makerFee,
    contractSize: rules.contractSize,
    ...(meta || {}),
  };

  return {
    ok: true,
    exchange,
    marketType,
    symbol,
    markPrice: tick.markPrice ?? tick.price,
    lastPrice: tick.price,
    feedTs: tick.ts,
    priceSource: tick.source,
    meta: effectiveMeta,
    rules,
    candlesMap,
    microCandles,
    book,
    vol24h,
    spreadBps,
    deriv,
  };
}
