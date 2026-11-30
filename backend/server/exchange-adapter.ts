import type {
  Candle,
  ConnectionStatus,
  ExchangeId,
  ExchangeMarketType,
  ExchangePermissions,
  LeverageBracket,
  LiveAssetBalance,
  SymbolMeta,
} from '../../shared/cx-engine/types';

export interface ExchangeCredentials {
  apiKey: string;
  apiSecret: string;
  isTestnet: boolean;
}

export interface ExchangeSymbolRules {
  symbol: string;
  exchangeSymbol: string;
  symbolExists?: boolean;
  tickSize: number;
  stepSize: number;
  minQty: number;
  minNotional: number;
  contractSize: number; // 1 for Binance & Spot; contract val (e.g. 0.0001 BTC) for MEXC Futures
  maxLeverage: number;
  leverageBrackets?: LeverageBracket[];
  takerFee?: number;
  makerFee?: number;
  marketType?: ExchangeMarketType;
}

const MAJOR_HIGH_LEV_BASES = new Set(['BTC', 'ETH']);
const LARGE_ALT_LEV_BASES = new Set([
  'SOL', 'BNB', 'XRP', 'ADA', 'DOGE', 'AVAX', 'LINK', 'SUI', 'TON', 'DOT', 'LTC', 'BCH', 'TRX', 'NEAR', 'APT', 'ARB', 'OP',
]);

export function buildDefaultExchangeBrackets(params: {
  symbol: string;
  marketType: ExchangeMarketType;
  exchangeMaxLev?: number;
  baseMmr?: number;
}): { maxLeverage: number; leverageBrackets: LeverageBracket[] } {
  const { symbol, marketType } = params;
  if (marketType === 'spot') {
    return {
      maxLeverage: 1,
      leverageBrackets: [{ notionalFloor: 0, notionalCap: 100_000_000, initialLeverage: 1, maintMarginRatio: 0 }],
    };
  }

  const sym = String(symbol || '').toUpperCase().replace(/_/g, '');
  const base = sym.replace(/(USDT|USDC|USD)$/, '');
  let topLev = Number(params.exchangeMaxLev || 0);
  if (!(topLev > 0)) {
    if (base === 'BTC') topLev = 125;
    else if (base === 'ETH') topLev = 100;
    else if (LARGE_ALT_LEV_BASES.has(base)) topLev = 50;
    else topLev = 25;
  }
  topLev = Math.max(1, Math.min(200, Math.round(topLev)));

  const mmr0 = Math.max(
    0.004,
    Math.min(0.025, Number(params.baseMmr || (MAJOR_HIGH_LEV_BASES.has(base) ? 0.004 : topLev >= 50 ? 0.005 : 0.01)))
  );

  const leverageBrackets: LeverageBracket[] =
    topLev >= 100
      ? [
          { notionalFloor: 0, notionalCap: 50_000, initialLeverage: topLev, maintMarginRatio: mmr0 },
          { notionalFloor: 50_000, notionalCap: 250_000, initialLeverage: Math.min(topLev, 75), maintMarginRatio: Math.max(mmr0, 0.005) },
          { notionalFloor: 250_000, notionalCap: 1_000_000, initialLeverage: 50, maintMarginRatio: 0.01 },
          { notionalFloor: 1_000_000, notionalCap: 5_000_000, initialLeverage: 25, maintMarginRatio: 0.025 },
          { notionalFloor: 5_000_000, notionalCap: 20_000_000, initialLeverage: 10, maintMarginRatio: 0.05 },
          { notionalFloor: 20_000_000, notionalCap: 100_000_000, initialLeverage: 5, maintMarginRatio: 0.1 },
        ]
      : topLev >= 50
        ? [
            { notionalFloor: 0, notionalCap: 25_000, initialLeverage: topLev, maintMarginRatio: mmr0 },
            { notionalFloor: 25_000, notionalCap: 150_000, initialLeverage: Math.min(topLev, 35), maintMarginRatio: Math.max(mmr0, 0.0065) },
            { notionalFloor: 150_000, notionalCap: 500_000, initialLeverage: 20, maintMarginRatio: 0.0125 },
            { notionalFloor: 500_000, notionalCap: 2_500_000, initialLeverage: 10, maintMarginRatio: 0.025 },
            { notionalFloor: 2_500_000, notionalCap: 15_000_000, initialLeverage: 5, maintMarginRatio: 0.05 },
          ]
        : [
            { notionalFloor: 0, notionalCap: 20_000, initialLeverage: topLev, maintMarginRatio: mmr0 },
            { notionalFloor: 20_000, notionalCap: 100_000, initialLeverage: Math.max(1, Math.min(topLev, 15)), maintMarginRatio: Math.max(mmr0, 0.015) },
            { notionalFloor: 100_000, notionalCap: 500_000, initialLeverage: Math.max(1, Math.min(topLev, 10)), maintMarginRatio: 0.025 },
            { notionalFloor: 500_000, notionalCap: 2_500_000, initialLeverage: Math.max(1, Math.min(topLev, 5)), maintMarginRatio: 0.05 },
          ];

  return { maxLeverage: topLev, leverageBrackets };
}

export interface ExchangeTestResult {
  ok: boolean;
  status: ConnectionStatus;
  permissions: ExchangePermissions;
  accountStatus: string;
  canPlaceOrders: boolean;
  error?: string;
  errorCode?: string;
  accountMeta?: Record<string, any>;
}

export interface ExchangeAccountResult {
  ok: boolean;
  totalBalanceUsdt: number;
  availableBalanceUsdt: number;
  marginUsedUsdt: number;
  unrealizedPnlUsdt: number;
  realizedPnlUsdt: number;
  assets: LiveAssetBalance[];
  accountStatus: string;
  error?: string;
  status?: ConnectionStatus;
}

export interface ExchangePositionSnapshot {
  symbol: string;
  exchangeSymbol: string;
  side: 'LONG' | 'SHORT';
  qty: number;
  entryPrice: number;
  markPrice: number;
  liqPrice: number | null;
  leverage: number;
  marginUsdt: number;
  unrealizedPnlUsdt: number;
}

export interface ExchangeOrderSnapshot {
  symbol: string;
  exchangeSymbol: string;
  exchangeOrderId: string;
  clientOrderId: string;
  side: 'BUY' | 'SELL';
  orderType: string;
  status:
    | 'CREATED'
    | 'SUBMITTED'
    | 'NEW'
    | 'PARTIALLY_FILLED'
    | 'FILLED'
    | 'CANCEL_PENDING'
    | 'CANCELED'
    | 'REJECTED'
    | 'EXPIRED';
  price: number | null;
  stopPrice: number | null;
  qty: number;
  executedQty: number;
  avgPrice: number | null;
  feeUsdt: number;
  feeUnknown?: boolean;
  positionSide?: 'LONG' | 'SHORT' | 'BOTH' | null;
  reduceOnly?: boolean | null;
  closePosition?: boolean | null;
  rawStatus: string;
}

export interface ExchangePlaceOrderInput {
  symbol: string;
  side: 'BUY' | 'SELL';
  positionSide?: 'LONG' | 'SHORT';
  orderType: 'MARKET' | 'LIMIT' | 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';
  qty: number;
  price?: number;
  stopPrice?: number;
  reduceOnly?: boolean;
  clientOrderId: string;
  leverage?: number;
  rules?: ExchangeSymbolRules;
}

export interface ExchangePlaceOrderResult {
  ok: boolean;
  exchangeOrderId?: string | null;
  clientOrderId: string;
  status: ExchangeOrderSnapshot['status'];
  executedQty: number;
  avgPrice: number | null;
  feeUsdt: number;
  feeUnknown?: boolean;
  rawStatus?: string;
  error?: string;
  errorCode?: string;
}

export interface ExchangeFillSummary {
  executedQty: number;
  avgPrice: number | null;
  feeUsdt: number;
  feeUnknown: boolean;
  realizedPnlUsdt: number;
  tradesCount: number;
}

export interface ExchangeRecentTrade {
  tradeId?: string;
  orderId: string;
  side?: 'BUY' | 'SELL';
  positionSide?: 'LONG' | 'SHORT';
  isClosing?: boolean;
  price: number;
  qty: number;
  feeUsdt: number;
  feeUnknown: boolean;
  realizedPnlUsdt: number;
  time: number;
}

export interface ExchangeMarketPriceTick {
  symbol: string;
  price: number;
  markPrice?: number;
  ts: number;
  source: string;
}

export interface ExchangeOrderBookSnapshot {
  bids: [number, number][];
  asks: [number, number][];
  ts: number;
  source: string;
}

export interface ExchangeTicker24h {
  symbol: string;
  price: number;
  vol24h: number;
  ts: number;
  source: string;
}

export interface ExchangeFundingSnapshot {
  symbol: string;
  fundingRate: number;
  nextFundingMs?: number;
  indexPrice?: number;
  markPrice?: number;
  ts: number;
  source: string;
}

export type HttpFetchLike = (
  url: string,
  init?: RequestInit
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

export interface ExchangeAdapter {
  readonly exchange: ExchangeId;
  readonly marketType: ExchangeMarketType;
  formatSymbol(symbol: string): string;
  normalizeSymbol(exchangeSymbol: string): string;
  testConnection(creds: ExchangeCredentials): Promise<ExchangeTestResult>;
  fetchAccountBalances(creds: ExchangeCredentials): Promise<ExchangeAccountResult>;
  fetchOpenPositions(creds: ExchangeCredentials): Promise<ExchangePositionSnapshot[]>;
  fetchOpenOrders(creds: ExchangeCredentials, symbol?: string): Promise<ExchangeOrderSnapshot[]>;
  fetchSymbolRules(symbol: string, creds?: ExchangeCredentials): Promise<ExchangeSymbolRules>;
  fetchSymbolMeta?(symbol: string, creds?: { isTestnet?: boolean }): Promise<Partial<SymbolMeta> | null>;
  fetchCandles?(
    creds: { isTestnet?: boolean },
    symbol: string,
    timeframe: string,
    limit?: number
  ): Promise<Candle[]>;
  fetchOrderBook?(
    creds: { isTestnet?: boolean },
    symbol: string,
    limit?: number
  ): Promise<ExchangeOrderBookSnapshot | null>;
  fetch24hStats?(
    creds: { isTestnet?: boolean },
    symbol: string
  ): Promise<ExchangeTicker24h | null>;
  fetchFundingInfo?(
    creds: { isTestnet?: boolean },
    symbol: string
  ): Promise<ExchangeFundingSnapshot | null>;
  fetchFundingFees?(creds: ExchangeCredentials, symbol: string, sinceMs?: number): Promise<number | null>;
  setLeverage?(creds: ExchangeCredentials, symbol: string, leverage: number): Promise<{ ok: boolean; error?: string }>;
  placeOrder(creds: ExchangeCredentials, input: ExchangePlaceOrderInput): Promise<ExchangePlaceOrderResult>;
  cancelOrder(
    creds: ExchangeCredentials,
    params: { symbol: string; exchangeOrderId?: string | null; clientOrderId?: string | null }
  ): Promise<{ ok: boolean; status: string; error?: string }>;
  getOrderStatus(
    creds: ExchangeCredentials,
    params: { symbol: string; exchangeOrderId?: string | null; clientOrderId?: string | null }
  ): Promise<ExchangeOrderSnapshot | null>;
  fetchOrderFills?(
    creds: ExchangeCredentials,
    params: { symbol: string; exchangeOrderId?: string | null }
  ): Promise<ExchangeFillSummary | null>;
  fetchRecentSymbolTrades?(
    creds: ExchangeCredentials,
    symbol: string,
    sinceMs?: number
  ): Promise<ExchangeRecentTrade[]>;
  fetchMarketPrice?(creds: { isTestnet?: boolean }, symbol: string): Promise<ExchangeMarketPriceTick | null>;
}

export function quantizeStep(val: number, step: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0;
  if (!Number.isFinite(step) || step <= 0) return Number(val.toFixed(6));
  const precision = Math.max(0, Math.round(-Math.log10(step)));
  const floored = Math.floor(val / step + 1e-12) * step;
  return Number(floored.toFixed(Math.min(10, precision)));
}

export function quantizeTick(price: number, tick: number): number {
  if (!Number.isFinite(price) || price <= 0) return 0;
  if (!Number.isFinite(tick) || tick <= 0) return Number(price.toFixed(6));
  const precision = Math.max(0, Math.round(-Math.log10(tick)));
  const rounded = Math.round(price / tick) * tick;
  return Number(rounded.toFixed(Math.min(10, precision)));
}

export function normalizeExchangeError(status: number, code: string | number | undefined, msg: string): {
  status: ConnectionStatus;
  cleanMessage: string;
} {
  const m = String(msg || '').trim();
  const c = String(code ?? '');
  if (
    status === 401 ||
    c === '-2014' ||
    c === '-2015' ||
    c === '400' ||
    c === '401' ||
    /invalid api-key|signature|apikey|api key|invalid signature/i.test(m)
  ) {
    return {
      status: /permission|ip|scope|withdraw/i.test(m) ? 'PERMISSION_ERROR' : 'API_INVALID',
      cleanMessage: m || 'مفتاح API أو التوقيع غير صالح',
    };
  }
  if (
    status === 403 ||
    /permission|authorized|scope|not allowed|forbidden|restricted|maintenance/i.test(m)
  ) {
    return {
      status: 'PERMISSION_ERROR',
      cleanMessage: m || 'صلاحيات مفتاح API غير كافية أو مقيدة',
    };
  }
  return {
    status: 'CONNECTION_ERROR',
    cleanMessage: m || `خطأ اتصال بالمنصة (HTTP ${status})`,
  };
}
