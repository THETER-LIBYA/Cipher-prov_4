import type { ExchangeId, ExchangeMarketType } from '../../../shared/cx-engine/types';
import type { ExchangeAdapter, HttpFetchLike } from '../exchange-adapter';
import { BinanceAlgoExchangeAdapter } from './binance-algo-adapter';
import { MexcExchangeAdapter } from './mexc-adapter';

export function resolveExchangeAdapter(
  exchange: ExchangeId,
  marketType: ExchangeMarketType = 'futures',
  fetchImpl?: HttpFetchLike
): ExchangeAdapter {
  if (exchange === 'mexc') {
    return new MexcExchangeAdapter(marketType, fetchImpl);
  }
  return new BinanceAlgoExchangeAdapter(marketType, fetchImpl);
}
