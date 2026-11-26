import type { ExchangeId, ExchangeMarketType } from '../../../shared/cx-engine/types';
import type { ExchangeAdapter, HttpFetchLike } from '../exchange-adapter';
import { BinanceExchangeAdapter } from './binance-adapter';
import { MexcExchangeAdapter } from './mexc-adapter';

export function resolveExchangeAdapter(
  exchange: ExchangeId,
  marketType: ExchangeMarketType = 'futures',
  fetchImpl?: HttpFetchLike
): ExchangeAdapter {
  if (exchange === 'mexc') {
    return new MexcExchangeAdapter(marketType, fetchImpl);
  }
  return new BinanceExchangeAdapter(marketType, fetchImpl);
}
