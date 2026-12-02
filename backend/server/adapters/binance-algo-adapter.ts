import crypto from 'crypto';
import type { ExchangeMarketType } from '../../../shared/cx-engine/types';
import {
  quantizeStep,
  quantizeTick,
  type ExchangeCredentials,
  type ExchangeFillSummary,
  type ExchangeOrderSnapshot,
  type ExchangePlaceOrderInput,
  type ExchangePlaceOrderResult,
  type HttpFetchLike,
} from '../exchange-adapter';
import { BinanceExchangeAdapter } from './binance-adapter';

/**
 * Binance USDⓈ-M Futures moved conditional orders (STOP_MARKET, TAKE_PROFIT_MARKET, ...)
 * to the Algo Order service. POST /fapi/v1/order now rejects them with error -4120.
 *
 * This adapter extends the base Binance adapter and routes ONLY those order types through
 * /fapi/v1/algoOrder. Everything else (MARKET / LIMIT / spot) is delegated to the base class.
 *
 * Algo order ids are stored as `algo:<algoId>` so they can never be confused with regular
 * order ids; plain ids (positions protected before this change) still use the regular endpoints.
 */

export const ALGO_ID_PREFIX = 'algo:';

const FUTURES_BASE = {
  live: 'https://fapi.binance.com',
  testnet: 'https://testnet.binancefuture.com',
};
const ALGO_ORDER_TYPES = new Set<string>(['STOP_MARKET', 'TAKE_PROFIT_MARKET']);
const CLIENT_ALGO_ID_RE = /^[.A-Z:/a-z0-9_-]{1,36}$/;
const TIME_SYNC_TTL_MS = 60_000;

export function isAlgoOrderId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(ALGO_ID_PREFIX);
}

function rawAlgoId(id: string): string {
  return id.slice(ALGO_ID_PREFIX.length);
}

function mapAlgoStatus(raw: unknown): ExchangeOrderSnapshot['status'] {
  const s = String(raw || '').toUpperCase();
  if (s === 'CANCELED' || s === 'CANCELLED') return 'CANCELED';
  if (s === 'EXPIRED') return 'EXPIRED';
  if (s === 'REJECTED') return 'REJECTED';
  if (s === 'FINISHED') return 'FILLED';
  return 'NEW';
}

function parseOptionalBool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return undefined;
}

function rejected(input: ExchangePlaceOrderInput, error: string, errorCode?: string): ExchangePlaceOrderResult {
  return {
    ok: false,
    clientOrderId: input.clientOrderId,
    status: 'REJECTED',
    executedQty: 0,
    avgPrice: null,
    feeUsdt: 0,
    feeUnknown: false,
    error,
    errorCode,
  };
}

export class BinanceAlgoExchangeAdapter extends BinanceExchangeAdapter {
  private readonly http: HttpFetchLike;
  private algoTimeOffsetMs = 0;
  private algoTimeSyncedAt = 0;

  constructor(marketType: ExchangeMarketType = 'futures', fetchImpl?: HttpFetchLike) {
    super(marketType, fetchImpl);
    this.http = fetchImpl || ((url, init) => fetch(url, init));
  }

  private algoBase(isTestnet: boolean): string {
    return isTestnet ? FUTURES_BASE.testnet : FUTURES_BASE.live;
  }

  private async algoSyncTime(isTestnet: boolean): Promise<void> {
    if (Date.now() - this.algoTimeSyncedAt < TIME_SYNC_TTL_MS) return;
    try {
      const res = await this.http(`${this.algoBase(isTestnet)}/fapi/v1/time`, { cache: 'no-store' });
      if (!res.ok) return;
      const body = JSON.parse(await res.text());
      if (typeof body?.serverTime === 'number') {
        this.algoTimeOffsetMs = body.serverTime - Date.now();
        this.algoTimeSyncedAt = Date.now();
      }
    } catch {
      // keep previous offset
    }
  }

  private async algoRequest(
    creds: ExchangeCredentials,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    params: Record<string, string | number | boolean | undefined> = {}
  ): Promise<any> {
    await this.algoSyncTime(creds.isTestnet);
    const qs = new URLSearchParams();
    const all: Record<string, string | number | boolean | undefined> = {
      ...params,
      recvWindow: 5000,
      timestamp: Date.now() + this.algoTimeOffsetMs,
    };
    for (const [k, v] of Object.entries(all)) {
      if (v !== undefined && v !== null && v !== '') qs.append(k, String(v));
    }
    const query = qs.toString();
    const signature = crypto.createHmac('sha256', creds.apiSecret).update(query).digest('hex');
    const res = await this.http(`${this.algoBase(creds.isTestnet)}${path}?${query}&signature=${signature}`, {
      method,
      headers: {
        'X-MBX-APIKEY': creds.apiKey,
        'Content-Type': 'application/json',
      },
      cache: 'no-store',
    });
    const raw = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(raw);
    } catch {
      json = { msg: raw };
    }
    if (!res.ok) {
      throw Object.assign(new Error(json?.msg || `HTTP ${res.status}`), {
        httpStatus: res.status,
        code: json?.code,
      });
    }
    return json;
  }

  private snapshotFromAlgo(o: any): ExchangeOrderSnapshot {
    const symbol = String(o?.symbol || '');
    const ps = String(o?.positionSide || '').toUpperCase();
    const status = mapAlgoStatus(o?.algoStatus);
    const qty = Number(o?.quantity || 0);
    const actualPrice = Number(o?.actualPrice || o?.avgPrice || 0);
    const execQty = Number(o?.executedQty || 0);
    return {
      symbol: this.normalizeSymbol(symbol),
      exchangeSymbol: symbol,
      exchangeOrderId: `${ALGO_ID_PREFIX}${o?.algoId}`,
      clientOrderId: String(o?.clientAlgoId || ''),
      side: String(o?.side || '').toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
      orderType: String(o?.orderType || o?.type || ''),
      status,
      price: Number(o?.price || 0) > 0 ? Number(o.price) : null,
      stopPrice: Number(o?.triggerPrice || 0) > 0 ? Number(o.triggerPrice) : null,
      qty,
      executedQty: execQty > 0 ? execQty : status === 'FILLED' ? qty : 0,
      avgPrice: actualPrice > 0 ? actualPrice : null,
      feeUsdt: 0,
      feeUnknown: status === 'FILLED',
      positionSide: ps === 'LONG' || ps === 'SHORT' || ps === 'BOTH' ? ps : undefined,
      reduceOnly: parseOptionalBool(o?.reduceOnly),
      closePosition: parseOptionalBool(o?.closePosition),
      rawStatus: String(o?.algoStatus || ''),
    };
  }

  async placeOrder(creds: ExchangeCredentials, input: ExchangePlaceOrderInput): Promise<ExchangePlaceOrderResult> {
    if (this.marketType !== 'futures' || !ALGO_ORDER_TYPES.has(input.orderType)) {
      return super.placeOrder(creds, input);
    }
    try {
      const rules = input.rules || (await this.fetchSymbolRules(input.symbol, creds));
      const qty = quantizeStep(input.qty, rules.stepSize);
      if (qty < rules.minQty || qty <= 0) {
        return rejected(input, `الكمية (${qty}) أقل من الحد الأدنى في Binance (${rules.minQty})`);
      }
      if (!(input.stopPrice && input.stopPrice > 0)) {
        return rejected(input, 'سعر التفعيل (triggerPrice) مفقود للأمر الشرطي');
      }
      const cid = String(input.clientOrderId || '').slice(0, 32);
      const data = await this.algoRequest(creds, 'POST', '/fapi/v1/algoOrder', {
        algoType: 'CONDITIONAL',
        symbol: this.formatSymbol(input.symbol),
        side: input.side,
        type: input.orderType,
        quantity: qty,
        triggerPrice: quantizeTick(input.stopPrice, rules.tickSize),
        workingType: 'MARK_PRICE',
        reduceOnly: input.reduceOnly ? 'true' : undefined,
        clientAlgoId: CLIENT_ALGO_ID_RE.test(cid) ? cid : undefined,
      });
      if (data?.algoId == null) {
        return rejected(input, data?.msg || 'لم تُرجع Binance رقم أمر شرطي (algoId)');
      }
      return {
        ok: true,
        exchangeOrderId: `${ALGO_ID_PREFIX}${data.algoId}`,
        clientOrderId: String(data?.clientAlgoId || input.clientOrderId),
        status: mapAlgoStatus(data?.algoStatus || 'NEW'),
        executedQty: 0,
        avgPrice: null,
        feeUsdt: 0,
        feeUnknown: false,
        rawStatus: String(data?.algoStatus || ''),
      };
    } catch (err: any) {
      return rejected(input, err?.message || 'رفض الأمر الشرطي من Binance', String(err?.code || ''));
    }
  }

  async cancelOrder(
    creds: ExchangeCredentials,
    params: { symbol: string; exchangeOrderId?: string | null; clientOrderId?: string | null }
  ): Promise<{ ok: boolean; status: string; error?: string }> {
    if (this.marketType === 'futures') {
      const id = params.exchangeOrderId ? String(params.exchangeOrderId) : '';
      const cid = params.clientOrderId ? String(params.clientOrderId).slice(0, 36) : '';
      const byAlgoId = isAlgoOrderId(id);
      const byClientId = !id && /^(sl|tp)_/.test(cid) && CLIENT_ALGO_ID_RE.test(cid);
      if (byAlgoId || byClientId) {
        try {
          const data = await this.algoRequest(creds, 'DELETE', '/fapi/v1/algoOrder', {
            symbol: this.formatSymbol(params.symbol),
            ...(byAlgoId ? { algoId: rawAlgoId(id) } : { clientAlgoId: cid }),
          });
          return { ok: true, status: String(data?.algoStatus || 'CANCELED') };
        } catch (err: any) {
          return { ok: false, status: 'ERROR', error: err?.message || 'فشل إلغاء الأمر الشرطي' };
        }
      }
    }
    return super.cancelOrder(creds, params);
  }

  async fetchOpenOrders(creds: ExchangeCredentials, symbol?: string): Promise<ExchangeOrderSnapshot[]> {
    const regular = await super.fetchOpenOrders(creds, symbol);
    if (this.marketType !== 'futures') return regular;
    // Fail closed on purpose: if the algo list cannot be read, throw so that pre-flight and
    // reconciliation treat the open-orders view as unavailable instead of believing that the
    // stop-loss orders are missing.
    const data = await this.algoRequest(
      creds,
      'GET',
      '/fapi/v1/openAlgoOrders',
      symbol ? { symbol: this.formatSymbol(symbol) } : {}
    );
    const rows: any[] = Array.isArray(data) ? data : Array.isArray(data?.orders) ? data.orders : [];
    return [...regular, ...rows.filter((o) => o?.algoId != null).map((o) => this.snapshotFromAlgo(o))];
  }

  async getOrderStatus(
    creds: ExchangeCredentials,
    params: { symbol: string; exchangeOrderId?: string | null; clientOrderId?: string | null }
  ): Promise<ExchangeOrderSnapshot | null> {
    if (this.marketType !== 'futures') return super.getOrderStatus(creds, params);
    const id = params.exchangeOrderId ? String(params.exchangeOrderId) : '';
    const cid = params.clientOrderId ? String(params.clientOrderId).slice(0, 36) : '';
    const byAlgoId = isAlgoOrderId(id);
    // Conditional orders created by the engine use client ids that start with sl_ / tp_.
    const byClientId = !id && /^(sl|tp)_/.test(cid) && CLIENT_ALGO_ID_RE.test(cid);
    if (!byAlgoId && !byClientId) return super.getOrderStatus(creds, params);

    try {
      const o = await this.algoRequest(creds, 'GET', '/fapi/v1/algoOrder', {
        symbol: this.formatSymbol(params.symbol),
        ...(byAlgoId ? { algoId: rawAlgoId(id) } : { clientAlgoId: cid }),
      });
      if (!o || o.algoId == null) {
        return byAlgoId ? null : super.getOrderStatus(creds, params);
      }
      const snap = this.snapshotFromAlgo(o);
      const st = String(o.algoStatus || '').toUpperCase();
      const actual = o.actualOrderId ? String(o.actualOrderId) : '';
      if ((st === 'TRIGGERING' || st === 'TRIGGERED' || st === 'FINISHED') && actual) {
        const real = await super.getOrderStatus(creds, { symbol: params.symbol, exchangeOrderId: actual });
        if (real) {
          return {
            ...real,
            exchangeOrderId: snap.exchangeOrderId,
            clientOrderId: snap.clientOrderId || real.clientOrderId,
            orderType: snap.orderType || real.orderType,
            stopPrice: snap.stopPrice ?? real.stopPrice,
          };
        }
      }
      return snap;
    } catch {
      return byAlgoId ? null : super.getOrderStatus(creds, params);
    }
  }

  async fetchOrderFills(
    creds: ExchangeCredentials,
    params: { symbol: string; exchangeOrderId?: string | null }
  ): Promise<ExchangeFillSummary | null> {
    if (this.marketType === 'futures' && isAlgoOrderId(params.exchangeOrderId)) {
      try {
        const o = await this.algoRequest(creds, 'GET', '/fapi/v1/algoOrder', {
          symbol: this.formatSymbol(params.symbol),
          algoId: rawAlgoId(String(params.exchangeOrderId)),
        });
        const actual = o?.actualOrderId ? String(o.actualOrderId) : '';
        if (!actual) return null;
        return super.fetchOrderFills(creds, { symbol: params.symbol, exchangeOrderId: actual });
      } catch {
        return null;
      }
    }
    return super.fetchOrderFills(creds, params);
  }
}
