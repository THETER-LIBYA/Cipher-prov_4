import { describe, expect, test } from 'bun:test';
import { resolveExchangeAdapter } from '../backend/server/adapters';
import { BinanceAlgoExchangeAdapter } from '../backend/server/adapters/binance-algo-adapter';
import type { ExchangeCredentials, ExchangeSymbolRules } from '../backend/server/exchange-adapter';

const creds: ExchangeCredentials = {
  apiKey: 'test-api-key-0000',
  apiSecret: 'test-api-secret-0000',
  isTestnet: true,
};

const rules: ExchangeSymbolRules = {
  symbol: 'BTCUSDT',
  exchangeSymbol: 'BTCUSDT',
  symbolExists: true,
  tickSize: 0.1,
  stepSize: 0.001,
  minQty: 0.001,
  minNotional: 5,
  contractSize: 1,
  maxLeverage: 20,
};

type Call = { url: string; method: string };

function makeFetch(handler: (url: string, method: string) => unknown) {
  const calls: Call[] = [];
  const fn = async (url: string, init?: RequestInit) => {
    const method = String(init?.method || 'GET');
    calls.push({ url, method });
    const body = url.includes('/fapi/v1/time') ? { serverTime: Date.now() } : handler(url, method);
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return { fn, calls };
}

describe('BinanceAlgoExchangeAdapter (conditional orders via /fapi/v1/algoOrder)', () => {
  test('resolveExchangeAdapter returns the algo-aware adapter for Binance', () => {
    expect(resolveExchangeAdapter('binance', 'futures')).toBeInstanceOf(BinanceAlgoExchangeAdapter);
  });

  test('STOP_MARKET is sent to /fapi/v1/algoOrder as a CONDITIONAL algo order', async () => {
    const { fn, calls } = makeFetch(() => ({ algoId: 3000000000000123, clientAlgoId: 'sl_test', algoStatus: 'NEW' }));
    const adapter = new BinanceAlgoExchangeAdapter('futures', fn);
    const res = await adapter.placeOrder(creds, {
      symbol: 'BTCUSDT',
      side: 'SELL',
      orderType: 'STOP_MARKET',
      qty: 0.0123,
      stopPrice: 59999.97,
      reduceOnly: true,
      clientOrderId: 'sl_test',
      rules,
    });
    expect(res.ok).toBe(true);
    expect(String(res.exchangeOrderId).startsWith('algo:')).toBe(true);
    expect(res.status).toBe('NEW');
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url).toContain('/fapi/v1/algoOrder');
    expect(post?.url).toContain('algoType=CONDITIONAL');
    expect(post?.url).toContain('type=STOP_MARKET');
    expect(post?.url).toContain('reduceOnly=true');
  });

  test('MARKET orders still use the regular /fapi/v1/order endpoint', async () => {
    const { fn, calls } = makeFetch(() => ({ orderId: 42, status: 'FILLED', executedQty: '0.01', avgPrice: '60000', cumQuote: '600' }));
    const adapter = new BinanceAlgoExchangeAdapter('futures', fn);
    await adapter.placeOrder(creds, {
      symbol: 'BTCUSDT',
      side: 'BUY',
      orderType: 'MARKET',
      qty: 0.01,
      clientOrderId: 'entry_test',
      rules,
    });
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url).toContain('/fapi/v1/order?');
    expect(post?.url).not.toContain('algoOrder');
  });

  test('cancelOrder with an algo id uses DELETE /fapi/v1/algoOrder; plain ids use the regular endpoint', async () => {
    const { fn, calls } = makeFetch(() => ({ algoStatus: 'CANCELED', status: 'CANCELED' }));
    const adapter = new BinanceAlgoExchangeAdapter('futures', fn);
    const a = await adapter.cancelOrder(creds, { symbol: 'BTCUSDT', exchangeOrderId: 'algo:777' });
    expect(a.ok).toBe(true);
    const del = calls.filter((c) => c.method === 'DELETE');
    expect(del[0]?.url).toContain('/fapi/v1/algoOrder');
    expect(del[0]?.url).toContain('algoId=777');

    const b = await adapter.cancelOrder(creds, { symbol: 'BTCUSDT', exchangeOrderId: '555' });
    expect(b.ok).toBe(true);
    const del2 = calls.filter((c) => c.method === 'DELETE');
    expect(del2[1]?.url).toContain('/fapi/v1/order?');
    expect(del2[1]?.url).toContain('orderId=555');
  });

  test('fetchOpenOrders merges regular orders with open algo orders', async () => {
    const { fn } = makeFetch((url) => {
      if (url.includes('/fapi/v1/openAlgoOrders')) {
        return [
          {
            algoId: 9001,
            clientAlgoId: 'sl_abc',
            orderType: 'STOP_MARKET',
            symbol: 'BTCUSDT',
            side: 'SELL',
            positionSide: 'BOTH',
            quantity: '0.01',
            algoStatus: 'NEW',
            triggerPrice: '59000.0',
            reduceOnly: true,
          },
        ];
      }
      return [];
    });
    const adapter = new BinanceAlgoExchangeAdapter('futures', fn);
    const orders = await adapter.fetchOpenOrders(creds, 'BTCUSDT');
    expect(orders).toHaveLength(1);
    expect(orders[0].exchangeOrderId).toBe('algo:9001');
    expect(orders[0].orderType).toBe('STOP_MARKET');
    expect(orders[0].stopPrice).toBe(59000);
    expect(orders[0].reduceOnly).toBe(true);
  });
});
