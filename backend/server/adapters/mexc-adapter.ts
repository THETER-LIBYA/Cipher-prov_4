import crypto from 'crypto';
import type { Candle, ExchangeMarketType, LiveAssetBalance, SymbolMeta } from '../../../shared/cx-engine/types';
import {
  buildDefaultExchangeBrackets,
  normalizeExchangeError,
  quantizeStep,
  quantizeTick,
  type ExchangeAccountResult,
  type ExchangeAdapter,
  type ExchangeCredentials,
  type ExchangeFillSummary,
  type ExchangeFundingSnapshot,
  type ExchangeMarketPriceTick,
  type ExchangeOrderBookSnapshot,
  type ExchangeOrderSnapshot,
  type ExchangePlaceOrderInput,
  type ExchangePlaceOrderResult,
  type ExchangePositionSnapshot,
  type ExchangeRecentTrade,
  type ExchangeSymbolRules,
  type ExchangeTestResult,
  type ExchangeTicker24h,
  type HttpFetchLike,
} from '../exchange-adapter';

const MEXC_SPOT_BASE = 'https://api.mexc.com';
const MEXC_FUTURES_BASE = 'https://contract.mexc.com';
const STABLE_QUOTE_ASSETS = new Set(['USDT', 'USDC', 'BUSD']);

function mapMexcSpotStatus(raw: string): ExchangeOrderSnapshot['status'] {
  const s = String(raw || '').toUpperCase();
  if (s === 'FILLED') return 'FILLED';
  if (s === 'PARTIALLY_FILLED') return 'PARTIALLY_FILLED';
  if (s === 'CANCELED' || s === 'PARTIALLY_CANCELED') return 'CANCELED';
  if (s === 'EXPIRED') return 'EXPIRED';
  if (s === 'REJECTED') return 'REJECTED';
  return 'NEW';
}

function mapMexcFuturesState(state: number): ExchangeOrderSnapshot['status'] {
  // MEXC Contract state: 1 unconfirmed, 2 uncompleted, 3 completed(filled), 4 cancelled, 5 invalid
  if (state === 3) return 'FILLED';
  if (state === 4) return 'CANCELED';
  if (state === 5) return 'REJECTED';
  return 'NEW';
}

function mapMexcSpotInterval(tf: string): string {
  const map: Record<string, string> = {
    '1m': '1m',
    '5m': '5m',
    '15m': '15m',
    '30m': '30m',
    '1h': '60m',
    '4h': '4h',
    '1d': '1d',
  };
  return map[tf] || '15m';
}

function mapMexcFuturesInterval(tf: string): string {
  const map: Record<string, string> = {
    '1m': 'Min1',
    '5m': 'Min5',
    '15m': 'Min15',
    '30m': 'Min30',
    '1h': 'Min60',
    '4h': 'Hour4',
    '8h': 'Hour8',
    '1d': 'Day1',
  };
  return map[tf] || 'Min15';
}

function tfToMs(tf: string): number {
  const map: Record<string, number> = {
    '1m': 60_000,
    '5m': 300_000,
    '15m': 900_000,
    '30m': 1_800_000,
    '1h': 3_600_000,
    '4h': 14_400_000,
    '8h': 28_800_000,
    '1d': 86_400_000,
  };
  return map[tf] || 900_000;
}

export class MexcExchangeAdapter implements ExchangeAdapter {
  readonly exchange = 'mexc' as const;
  readonly marketType: ExchangeMarketType;
  private fetchImpl: HttpFetchLike;
  private rulesCache: Record<string, { rules: ExchangeSymbolRules; at: number }> = {};

  constructor(marketType: ExchangeMarketType = 'futures', fetchImpl?: HttpFetchLike) {
    this.marketType = marketType;
    this.fetchImpl = fetchImpl || ((url, init) => fetch(url, init));
  }

  formatSymbol(symbol: string): string {
    const clean = String(symbol || '').toUpperCase().replace(/[^A-Z0-9_]/g, '');
    if (this.marketType === 'spot') {
      return clean.replace(/_/g, '');
    }
    if (clean.includes('_')) return clean;
    if (clean.endsWith('USDT')) return `${clean.slice(0, -4)}_USDT`;
    if (clean.endsWith('USDC')) return `${clean.slice(0, -4)}_USDC`;
    return clean;
  }

  normalizeSymbol(exchangeSymbol: string): string {
    return String(exchangeSymbol || '').toUpperCase().replace(/_/g, '');
  }

  // ---------------- MEXC Signing ----------------
  signSpotQuery(params: Record<string, string | number | boolean | undefined>, secret: string): string {
    const clean = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') clean.append(k, String(v));
    }
    const qs = clean.toString();
    const sig = crypto.createHmac('sha256', secret).update(qs).digest('hex');
    return `${qs}&signature=${sig}`;
  }

  signFuturesRequest(
    apiKey: string,
    secret: string,
    reqTime: string,
    method: 'GET' | 'POST',
    queryParams?: Record<string, string | number | undefined>,
    jsonBody?: Record<string, any> | any[]
  ): { signature: string; queryStr: string; bodyStr?: string } {
    let paramStr = '';
    let queryStr = '';
    let bodyStr: string | undefined;

    if (method === 'GET') {
      const keys = Object.keys(queryParams || {})
        .filter((k) => queryParams?.[k] !== undefined && queryParams?.[k] !== '')
        .sort();
      paramStr = keys.map((k) => `${k}=${encodeURIComponent(String(queryParams![k]))}`).join('&');
      queryStr = paramStr ? `?${paramStr}` : '';
    } else {
      bodyStr = JSON.stringify(jsonBody ?? {});
      paramStr = bodyStr;
    }

    const signTarget = `${apiKey}${reqTime}${paramStr}`;
    const signature = crypto.createHmac('sha256', secret).update(signTarget).digest('hex');
    return { signature, queryStr, bodyStr };
  }

  private async spotSigned(
    creds: ExchangeCredentials,
    method: 'GET' | 'POST' | 'DELETE',
    endpoint: string,
    params: Record<string, string | number | boolean | undefined> = {}
  ): Promise<any> {
    if (creds.isTestnet) {
      throw Object.assign(
        new Error('منصة MEXC لا توفر بيئة Testnet رسمية — استخدم مفاتيح حقيقية أو Binance Testnet للاختبار.'),
        { httpStatus: 400, code: 'NO_TESTNET' }
      );
    }
    const timestamp = Date.now();
    const signedQs = this.signSpotQuery({ ...params, recvWindow: 5000, timestamp }, creds.apiSecret);
    const res = await this.fetchImpl(`${MEXC_SPOT_BASE}${endpoint}?${signedQs}`, {
      method,
      headers: {
        'X-MEXC-APIKEY': creds.apiKey,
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
    if (
      !res.ok ||
      (json && typeof json.code === 'number' && json.code !== 200 && json.code !== 0 && !json.balances && !json.orderId)
    ) {
      throw Object.assign(new Error(json?.msg || `MEXC HTTP ${res.status}`), {
        httpStatus: res.status,
        code: json?.code,
      });
    }
    return json;
  }

  private async futuresSigned(
    creds: ExchangeCredentials,
    method: 'GET' | 'POST',
    endpoint: string,
    params?: Record<string, string | number | undefined>,
    body?: Record<string, any> | any[]
  ): Promise<any> {
    if (creds.isTestnet) {
      throw Object.assign(
        new Error('منصة MEXC العقود الآجلة لا توفر بيئة Testnet رسمية — يُمنع إرسال أي أوامر خاصة عبر Testnet.'),
        { httpStatus: 400, code: 'NO_TESTNET' }
      );
    }
    const reqTime = String(Date.now());
    const { signature, queryStr, bodyStr } = this.signFuturesRequest(
      creds.apiKey,
      creds.apiSecret,
      reqTime,
      method,
      params,
      body
    );
    const res = await this.fetchImpl(`${MEXC_FUTURES_BASE}${endpoint}${queryStr}`, {
      method,
      headers: {
        ApiKey: creds.apiKey,
        'Request-Time': reqTime,
        Signature: signature,
        'Content-Type': 'application/json',
      },
      body: method === 'POST' ? bodyStr : undefined,
      cache: 'no-store',
    });
    const raw = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(raw);
    } catch {
      json = { message: raw };
    }
    if (!res.ok || json?.success === false) {
      throw Object.assign(new Error(json?.message || json?.msg || `MEXC Futures HTTP ${res.status}`), {
        httpStatus: res.status,
        code: json?.code,
      });
    }
    return json?.data ?? json;
  }

  async testConnection(creds: ExchangeCredentials): Promise<ExchangeTestResult> {
    if (creds.isTestnet) {
      return {
        ok: false,
        status: 'CONNECTION_ERROR',
        permissions: { canRead: false, canTrade: false, canWithdraw: false, canFutures: false, canSpot: false },
        accountStatus: 'UNSUPPORTED_TESTNET',
        canPlaceOrders: false,
        error: 'MEXC لا تدعم وضع Testnet رسمياً لتنفيذ الأوامر — عطّل Testnet أو استخدم Binance Futures Testnet للتجارب الآمنة.',
      };
    }

    try {
      if (this.marketType === 'spot') {
        const acct = await this.spotSigned(creds, 'GET', '/api/v3/account');
        const canTrade = acct?.canTrade !== false;
        const canWithdraw = Boolean(acct?.canWithdraw);
        const warning = canWithdraw
          ? 'تحذير: مفتاح MEXC يملك صلاحية السحب. عطّل صلاحية Withdraw في لوحة MEXC للأمان.'
          : null;
        if (!canTrade) {
          return {
            ok: false,
            status: 'PERMISSION_ERROR',
            permissions: { canRead: true, canTrade: false, canWithdraw, canFutures: false, canSpot: false, warning },
            accountStatus: 'READ_ONLY',
            canPlaceOrders: false,
            error: 'صلاحية التداول الفوري (Spot Trade) غير مفعلة في مفتاح MEXC',
          };
        }
        return {
          ok: true,
          status: 'CONNECTED',
          permissions: { canRead: true, canTrade: true, canWithdraw, canFutures: false, canSpot: true, warning },
          accountStatus: 'ACTIVE',
          canPlaceOrders: true,
          accountMeta: { accountType: acct?.accountType || 'SPOT' },
        };
      }

      const assets = await this.futuresSigned(creds, 'GET', '/api/v1/private/account/assets');
      const openOrders = await this.futuresSigned(creds, 'GET', '/api/v1/private/order/list/open_orders', {
        page_num: 1,
        page_size: 10,
      }).catch(() => []);

      return {
        ok: true,
        status: 'CONNECTED',
        permissions: {
          canRead: true,
          canTrade: true,
          canWithdraw: false,
          canFutures: true,
          canSpot: false,
          warning:
            'ملاحظة MEXC Futures: تدعم القراءة والمزامنة، وقد تفرض MEXC قيوداً على أوامر العقود لبعض المفاتيح الفردية؛ يُتحقق من ذلك عند إرسال الأمر.',
        },
        accountStatus: 'ACTIVE',
        canPlaceOrders: true,
        accountMeta: {
          assetsCount: Array.isArray(assets) ? assets.length : 0,
          openOrdersCount: Array.isArray(openOrders) ? openOrders.length : 0,
        },
      };
    } catch (err: any) {
      const norm = normalizeExchangeError(
        Number(err?.httpStatus || 0),
        err?.code,
        err?.message || String(err)
      );
      return {
        ok: false,
        status: norm.status,
        permissions: { canRead: false, canTrade: false, canWithdraw: false, canFutures: false, canSpot: false },
        accountStatus: 'ERROR',
        canPlaceOrders: false,
        error: norm.cleanMessage,
        errorCode: String(err?.code || ''),
      };
    }
  }

  async fetchAccountBalances(creds: ExchangeCredentials): Promise<ExchangeAccountResult> {
    try {
      if (this.marketType === 'spot') {
        const acct = await this.spotSigned(creds, 'GET', '/api/v3/account');
        const assets: LiveAssetBalance[] = (Array.isArray(acct?.balances) ? acct.balances : [])
          .map((b: any) => {
            const free = Number(b.free || 0);
            const locked = Number(b.locked || 0);
            return { asset: String(b.asset), free, locked, walletBalance: free + locked };
          })
          .filter((a: LiveAssetBalance) => a.walletBalance > 0);
        const usdt = assets.find((a) => a.asset === 'USDT');
        return {
          ok: true,
          totalBalanceUsdt: usdt?.walletBalance || 0,
          availableBalanceUsdt: usdt?.free || 0,
          marginUsedUsdt: usdt?.locked || 0,
          unrealizedPnlUsdt: 0,
          realizedPnlUsdt: 0,
          assets,
          accountStatus: acct?.canTrade !== false ? 'ACTIVE' : 'READ_ONLY',
        };
      }

      const data = await this.futuresSigned(creds, 'GET', '/api/v1/private/account/assets');
      const list = Array.isArray(data) ? data : [];
      const assets: LiveAssetBalance[] = list
        .map((a: any) => ({
          asset: String(a.currency || 'USDT'),
          free: Number(a.availableBalance || 0),
          locked: Number(a.frozenBalance || 0) + Number(a.positionMargin || 0),
          walletBalance: Number(a.equity || a.availableBalance || 0),
          unrealizedPnl: Number(a.unrealized || 0),
        }))
        .filter((a: LiveAssetBalance) => a.walletBalance > 0 || a.free > 0 || Math.abs(a.unrealizedPnl || 0) > 0);

      const usdt = list.find((a: any) => String(a.currency).toUpperCase() === 'USDT');
      return {
        ok: true,
        totalBalanceUsdt: Number(usdt?.equity || usdt?.availableBalance || 0),
        availableBalanceUsdt: Number(usdt?.availableBalance || 0),
        marginUsedUsdt: Number(usdt?.positionMargin || 0) + Number(usdt?.frozenBalance || 0),
        unrealizedPnlUsdt: Number(usdt?.unrealized || 0),
        realizedPnlUsdt: 0,
        assets,
        accountStatus: 'ACTIVE',
      };
    } catch (err: any) {
      const norm = normalizeExchangeError(Number(err?.httpStatus || 0), err?.code, err?.message || String(err));
      return {
        ok: false,
        totalBalanceUsdt: 0,
        availableBalanceUsdt: 0,
        marginUsedUsdt: 0,
        unrealizedPnlUsdt: 0,
        realizedPnlUsdt: 0,
        assets: [],
        accountStatus: 'ERROR',
        error: norm.cleanMessage,
        status: norm.status,
      };
    }
  }

  async fetchOpenPositions(creds: ExchangeCredentials): Promise<ExchangePositionSnapshot[]> {
    if (creds.isTestnet) {
      throw Object.assign(
        new Error('منصة MEXC لا توفر بيئة Testnet رسمية — البيانات العامة للقراءة فقط ولا تدعم جلب مراكز Testnet.'),
        { httpStatus: 400, code: 'NO_TESTNET' }
      );
    }
    if (this.marketType === 'spot') return [];
    const data = await this.futuresSigned(creds, 'GET', '/api/v1/private/position/open_positions');
    const list = (Array.isArray(data) ? data : []).filter((p: any) => Number(p.holdVol || 0) > 0);
    const out: ExchangePositionSnapshot[] = [];
    for (const p of list) {
      const sym = this.normalizeSymbol(p.symbol);
      const rules = await this.fetchSymbolRules(sym).catch(() => null);
      const contractSize = rules?.contractSize && rules.contractSize > 0 ? rules.contractSize : 1;
      const side: 'LONG' | 'SHORT' = Number(p.positionType) === 2 ? 'SHORT' : 'LONG';
      out.push({
        symbol: sym,
        exchangeSymbol: String(p.symbol),
        side,
        qty: +(Number(p.holdVol || 0) * contractSize).toFixed(8),
        entryPrice: Number(p.openAvgPrice || p.holdAvgPrice || 0),
        markPrice: Number(p.holdAvgPrice || p.openAvgPrice || 0),
        liqPrice: Number(p.liquidatePrice || 0) > 0 ? Number(p.liquidatePrice) : null,
        leverage: Number(p.leverage || 1),
        marginUsdt: Number(p.im || 0),
        unrealizedPnlUsdt: Number(p.unrealisedPnl || 0),
      });
    }
    return out;
  }

  async fetchOpenOrders(creds: ExchangeCredentials, symbol?: string): Promise<ExchangeOrderSnapshot[]> {
    if (creds.isTestnet) {
      throw Object.assign(
        new Error('منصة MEXC لا توفر بيئة Testnet رسمية — البيانات العامة للقراءة فقط ولا تدعم أوامر Testnet.'),
        { httpStatus: 400, code: 'NO_TESTNET' }
      );
    }
    if (this.marketType === 'spot') {
      if (!symbol) return [];
      const list = await this.spotSigned(creds, 'GET', '/api/v3/openOrders', {
        symbol: this.formatSymbol(symbol),
      });
      if (!Array.isArray(list)) return [];
      return list.map((o: any) => ({
        symbol: this.normalizeSymbol(o.symbol),
        exchangeSymbol: String(o.symbol),
        exchangeOrderId: String(o.orderId),
        clientOrderId: String(o.clientOrderId || ''),
        side: o.side === 'SELL' ? 'SELL' : 'BUY',
        orderType: String(o.type || 'LIMIT'),
        status: mapMexcSpotStatus(o.status),
        price: Number(o.price || 0) > 0 ? Number(o.price) : null,
        stopPrice: Number(o.stopPrice || 0) > 0 ? Number(o.stopPrice) : null,
        qty: Number(o.origQty || 0),
        executedQty: Number(o.executedQty || 0),
        avgPrice: null,
        feeUsdt: 0,
        feeUnknown: Number(o.executedQty || 0) > 0,
        rawStatus: String(o.status || ''),
      }));
    }

    const ordersPath = symbol
      ? `/api/v1/private/order/list/open_orders/${this.formatSymbol(symbol)}`
      : '/api/v1/private/order/list/open_orders';
    const [regularRaw, planRaw] = await Promise.all([
      this.futuresSigned(creds, 'GET', ordersPath, { page_num: 1, page_size: 50 }),
      this.futuresSigned(creds, 'GET', '/api/v1/private/planorder/list/orders', {
        ...(symbol ? { symbol: this.formatSymbol(symbol) } : {}),
        states: '1',
        page_num: 1,
        page_size: 50,
      }),
    ]);

    const regularList = Array.isArray(regularRaw) ? regularRaw : [];
    const planList = Array.isArray(planRaw) ? planRaw : [];
    const out: ExchangeOrderSnapshot[] = [];

    for (const o of regularList) {
      const sym = this.normalizeSymbol(o.symbol);
      const rules = await this.fetchSymbolRules(sym).catch(() => null);
      const cs = rules?.contractSize && rules.contractSize > 0 ? rules.contractSize : 1;
      const sideNum = Number(o.side);
      const isCloseSide = sideNum === 2 || sideNum === 4;
      out.push({
        symbol: sym,
        exchangeSymbol: String(o.symbol),
        exchangeOrderId: String(o.orderId || o.id),
        clientOrderId: String(o.externalOid || ''),
        side: sideNum === 3 || sideNum === 4 ? 'SELL' : 'BUY',
        orderType: Number(o.orderType) === 5 ? 'MARKET' : 'LIMIT',
        status: mapMexcFuturesState(Number(o.state)),
        price: Number(o.price || 0) > 0 ? Number(o.price) : null,
        stopPrice: null,
        qty: +(Number(o.vol || 0) * cs).toFixed(8),
        executedQty: +(Number(o.dealVol || 0) * cs).toFixed(8),
        avgPrice: Number(o.dealAvgPrice || 0) > 0 ? Number(o.dealAvgPrice) : null,
        feeUsdt: Number(o.totalFee || 0),
        feeUnknown: Number(o.dealVol || 0) > 0 && o.totalFee == null,
        positionSide: sideNum === 1 || sideNum === 4 ? 'LONG' : sideNum === 2 || sideNum === 3 ? 'SHORT' : undefined,
        reduceOnly: typeof o.reduceOnly === 'boolean' ? o.reduceOnly : isCloseSide,
        rawStatus: String(o.state || ''),
      });
    }

    for (const p of planList) {
      const st = Number(p.state || 1);
      if (st === 3 || st === 4 || st === 5) continue;
      const sym = this.normalizeSymbol(p.symbol);
      const rules = await this.fetchSymbolRules(sym).catch(() => null);
      const cs = rules?.contractSize && rules.contractSize > 0 ? rules.contractSize : 1;
      const sideNum = Number(p.side);
      const isCloseLong = sideNum === 4;
      const isCloseShort = sideNum === 2;
      const isCloseSide = isCloseLong || isCloseShort;
      const trend = Number(p.trend || 2);
      const inferredType =
        (isCloseLong && trend === 2) || (isCloseShort && trend === 1)
          ? 'STOP_MARKET'
          : 'TAKE_PROFIT_MARKET';
      out.push({
        symbol: sym,
        exchangeSymbol: String(p.symbol),
        exchangeOrderId: String(p.id || p.orderId),
        clientOrderId: String(p.externalOid || ''),
        side: sideNum === 3 || sideNum === 4 ? 'SELL' : 'BUY',
        orderType: inferredType,
        status: 'NEW',
        price: Number(p.price || 0) > 0 ? Number(p.price) : null,
        stopPrice: Number(p.triggerPrice || 0) > 0 ? Number(p.triggerPrice) : null,
        qty: +(Number(p.vol || 0) * cs).toFixed(8),
        executedQty: 0,
        avgPrice: null,
        feeUsdt: 0,
        feeUnknown: false,
        positionSide: sideNum === 1 || sideNum === 4 ? 'LONG' : sideNum === 2 || sideNum === 3 ? 'SHORT' : undefined,
        reduceOnly: typeof p.reduceOnly === 'boolean' ? p.reduceOnly : isCloseSide,
        rawStatus: `PLAN_${st}`,
      });
    }

    return out;
  }

  async fetchOrderFills(
    creds: ExchangeCredentials,
    params: { symbol: string; exchangeOrderId?: string | null }
  ): Promise<ExchangeFillSummary | null> {
    if (!params.exchangeOrderId) return null;
    try {
      if (this.marketType === 'spot') {
        const data = await this.spotSigned(creds, 'GET', '/api/v3/myTrades', {
          symbol: this.formatSymbol(params.symbol),
          orderId: params.exchangeOrderId,
        });
        if (!Array.isArray(data) || !data.length) return null;
        let executedQty = 0;
        let quoteSum = 0;
        let feeUsdt = 0;
        let feeUnknown = false;
        for (const t of data) {
          const qty = Number(t?.qty || 0);
          const px = Number(t?.price || 0);
          if (qty > 0) {
            executedQty += qty;
            if (px > 0) quoteSum += qty * px;
          }
          const comm = Number(t?.commission);
          const asset = String(t?.commissionAsset || '').toUpperCase();
          if (Number.isFinite(comm)) {
            if (comm === 0 || STABLE_QUOTE_ASSETS.has(asset)) feeUsdt += comm;
            else if (asset && px > 0 && this.normalizeSymbol(params.symbol).startsWith(asset)) feeUsdt += comm * px;
            else feeUnknown = true;
          } else {
            feeUnknown = true;
          }
        }
        return {
          executedQty,
          avgPrice: executedQty > 0 && quoteSum > 0 ? quoteSum / executedQty : null,
          feeUsdt: +feeUsdt.toFixed(8),
          feeUnknown,
          realizedPnlUsdt: 0,
          tradesCount: data.length,
        };
      }

      const rules = await this.fetchSymbolRules(params.symbol);
      const raw = await this.futuresSigned(
        creds,
        'GET',
        `/api/v1/private/order/deal_details/${encodeURIComponent(params.exchangeOrderId)}`
      );
      const rows = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && raw.vol != null ? [raw] : [];
      if (!rows.length) return null;
      let executedQty = 0;
      let quoteSum = 0;
      let feeUsdt = 0;
      let feeUnknown = false;
      let realizedPnlUsdt = 0;
      for (const d of rows) {
        const vol = Number(d?.vol || 0);
        const qty = vol * (rules.contractSize || 1);
        const px = Number(d?.price || 0);
        if (qty > 0) {
          executedQty += qty;
          if (px > 0) quoteSum += qty * px;
        }
        const fee = Number(d?.fee);
        const fc = String(d?.feeCurrency || 'USDT').toUpperCase();
        if (Number.isFinite(fee)) {
          if (fee === 0 || STABLE_QUOTE_ASSETS.has(fc)) feeUsdt += fee;
          else feeUnknown = true;
        } else {
          feeUnknown = true;
        }
        const pnl = Number(d?.profit || 0);
        if (Number.isFinite(pnl)) realizedPnlUsdt += pnl;
      }
      return {
        executedQty,
        avgPrice: executedQty > 0 && quoteSum > 0 ? quoteSum / executedQty : null,
        feeUsdt: +feeUsdt.toFixed(8),
        feeUnknown,
        realizedPnlUsdt: +realizedPnlUsdt.toFixed(8),
        tradesCount: rows.length,
      };
    } catch {
      return null;
    }
  }

  async fetchRecentSymbolTrades(
    creds: ExchangeCredentials,
    symbol: string,
    sinceMs?: number
  ): Promise<ExchangeRecentTrade[]> {
    try {
      if (this.marketType === 'spot') {
        const data = await this.spotSigned(creds, 'GET', '/api/v3/myTrades', {
          symbol: this.formatSymbol(symbol),
          startTime: sinceMs,
          limit: 100,
        });
        if (!Array.isArray(data)) return [];
        return data.map((t: any) => {
          const comm = Number(t?.commission);
          const asset = String(t?.commissionAsset || '').toUpperCase();
          const px = Number(t?.price || 0);
          let feeUsdt = 0;
          let feeUnknown = false;
          if (Number.isFinite(comm)) {
            if (comm === 0 || STABLE_QUOTE_ASSETS.has(asset)) feeUsdt = comm;
            else if (asset && px > 0 && this.normalizeSymbol(symbol).startsWith(asset)) feeUsdt = comm * px;
            else feeUnknown = true;
          } else {
            feeUnknown = true;
          }
          const side: 'BUY' | 'SELL' = t?.isBuyer === false ? 'SELL' : 'BUY';
          return {
            tradeId: String(t?.id ?? `${t?.orderId}-${t?.time}`),
            orderId: String(t?.orderId || ''),
            side,
            price: px,
            qty: Number(t?.qty || 0),
            feeUsdt,
            feeUnknown,
            realizedPnlUsdt: 0,
            time: Number(t?.time || 0),
          };
        });
      }

      const rules = await this.fetchSymbolRules(symbol);
      const data = await this.futuresSigned(creds, 'GET', '/api/v1/private/order/list/history_orders', {
        symbol: this.formatSymbol(symbol),
        page_num: 1,
        page_size: 50,
      });
      const list = Array.isArray(data) ? data : [];
      return list
        .filter((o: any) => !sinceMs || Number(o.updateTime || o.createTime || 0) >= sinceMs)
        .filter((o: any) => Number(o.dealVol || 0) > 0)
        .map((o: any) => {
          const dealVol = Number(o.dealVol || 0);
          const totalFee = Number(o.totalFee);
          const feeUnknown = o.totalFee == null || !Number.isFinite(totalFee);
          const mexcSide = Number(o.side);
          // MEXC Futures side: 1=open long, 2=close short(BUY), 3=open short(SELL), 4=close long(SELL)
          const side: 'BUY' | 'SELL' = mexcSide === 3 || mexcSide === 4 ? 'SELL' : 'BUY';
          const isClosing = mexcSide === 2 || mexcSide === 4;
          return {
            tradeId: `ord-${String(o.orderId || o.id || '')}`,
            orderId: String(o.orderId || o.id || ''),
            side,
            isClosing,
            price: Number(o.dealAvgPrice || o.price || 0),
            qty: dealVol * (rules.contractSize || 1),
            feeUsdt: feeUnknown ? 0 : totalFee,
            feeUnknown,
            realizedPnlUsdt: Number(o.profit || 0),
            time: Number(o.updateTime || o.createTime || 0),
          };
        });
    } catch {
      return [];
    }
  }

  async fetchFundingFees(
    _creds: ExchangeCredentials,
    _symbol: string,
    _sinceMs?: number
  ): Promise<number | null> {
    // MEXC public/private income history endpoint is not uniformly exposed for per-order funding breakdown;
    // return null so reconciliation honestly marks funding fees unknown/0 without fabricating.
    return null;
  }

  async fetchMarketPrice(
    creds: { isTestnet?: boolean },
    symbol: string
  ): Promise<ExchangeMarketPriceTick | null> {
    try {
      const source = creds?.isTestnet ? `mexc:${this.marketType}:read-only-public-feed` : `mexc:${this.marketType}`;
      if (this.marketType === 'spot') {
        const sym = this.formatSymbol(symbol);
        const res = await this.fetchImpl(`${MEXC_SPOT_BASE}/api/v3/ticker/24hr?symbol=${encodeURIComponent(sym)}`, {
          cache: 'no-store',
        });
        if (res.ok) {
          const json = JSON.parse(await res.text());
          const price = Number(json?.lastPrice || json?.price || 0);
          const closeTs = Number(json?.closeTime || json?.time);
          if (price > 0) {
            return {
              symbol: this.normalizeSymbol(sym),
              price,
              markPrice: price,
              ts: Number.isFinite(closeTs) && closeTs > 0 ? closeTs : 0,
              source,
            };
          }
        }
        const fallbackRes = await this.fetchImpl(`${MEXC_SPOT_BASE}/api/v3/ticker/price?symbol=${encodeURIComponent(sym)}`, {
          cache: 'no-store',
        });
        if (!fallbackRes.ok) return null;
        const fJson = JSON.parse(await fallbackRes.text());
        const fPrice = Number(fJson?.price || 0);
        const fTs = Number(fJson?.closeTime || fJson?.time);
        if (!(fPrice > 0)) return null;
        return {
          symbol: this.normalizeSymbol(sym),
          price: fPrice,
          markPrice: fPrice,
          ts: Number.isFinite(fTs) && fTs > 0 ? fTs : 0,
          source,
        };
      }

      const exSym = this.formatSymbol(symbol);
      const res = await this.fetchImpl(
        `${MEXC_FUTURES_BASE}/api/v1/contract/ticker?symbol=${encodeURIComponent(exSym)}`,
        { cache: 'no-store' }
      );
      if (!res.ok) return null;
      const json = JSON.parse(await res.text());
      const d = json?.data;
      const price = Number(d?.fairPrice || d?.lastPrice || 0);
      if (!(price > 0)) return null;
      const rawTs = Number(d?.timestamp);
      return {
        symbol: this.normalizeSymbol(exSym),
        price,
        markPrice: Number(d?.fairPrice || price),
        ts: Number.isFinite(rawTs) && rawTs > 0 ? rawTs : 0,
        source,
      };
    } catch {
      return null;
    }
  }

  async fetchSymbolRules(symbol: string): Promise<ExchangeSymbolRules> {
    const exSym = this.formatSymbol(symbol);
    const normSym = this.normalizeSymbol(symbol);
    const key = `${this.marketType}:${exSym}`;
    const cached = this.rulesCache[key];
    if (cached && Date.now() - cached.at < 1800_000) return cached.rules;

    const defaultTakerFee = this.marketType === 'futures' ? 0.0002 : 0.001;
    const defaultMakerFee = this.marketType === 'futures' ? 0.0 : 0.001;
    const fallbackBrackets = buildDefaultExchangeBrackets({
      symbol: normSym,
      marketType: this.marketType,
    });

    try {
      if (this.marketType === 'spot') {
        const res = await this.fetchImpl(`${MEXC_SPOT_BASE}/api/v3/exchangeInfo?symbol=${encodeURIComponent(exSym)}`, {
          cache: 'no-store',
        });
        if (res.ok) {
          const json = JSON.parse(await res.text());
          const s = (json?.symbols || []).find(
            (x: any) => String(x?.symbol || '').toUpperCase() === exSym && (!x?.status || x.status === '1' || x.status === 'ENABLED' || x.isSpotTradingAllowed !== false)
          );
          if (s) {
            const tickSize = Math.pow(10, -Number(s.quotePrecision ?? 4));
            const stepSize = Math.pow(10, -Number(s.baseAssetPrecision ?? 4));
            const spotBrackets = buildDefaultExchangeBrackets({
              symbol: normSym,
              marketType: 'spot',
            });
            const rules: ExchangeSymbolRules = {
              symbol: normSym,
              exchangeSymbol: exSym,
              tickSize,
              stepSize,
              minQty: stepSize,
              minNotional: Number(s.quoteAmountPrecision || 5),
              contractSize: 1,
              maxLeverage: 1,
              leverageBrackets: spotBrackets.leverageBrackets,
              takerFee: defaultTakerFee,
              makerFee: defaultMakerFee,
              marketType: 'spot',
              symbolExists: true,
            };
            this.rulesCache[key] = { rules, at: Date.now() };
            return rules;
          }
          return {
            symbol: normSym,
            exchangeSymbol: exSym,
            tickSize: 0.01,
            stepSize: 0.001,
            minQty: 0.001,
            minNotional: 5,
            contractSize: 1,
            maxLeverage: 1,
            leverageBrackets: fallbackBrackets.leverageBrackets,
            takerFee: defaultTakerFee,
            makerFee: defaultMakerFee,
            marketType: 'spot',
            symbolExists: false,
          };
        }
      } else {
        const res = await this.fetchImpl(
          `${MEXC_FUTURES_BASE}/api/v1/contract/detail?symbol=${encodeURIComponent(exSym)}`,
          { cache: 'no-store' }
        );
        if (res.ok) {
          const json = JSON.parse(await res.text());
          const d = json?.data;
          if (d && (!d.symbol || String(d.symbol).toUpperCase() === exSym)) {
            const maxLev = Number(d.maxLeverage || 20);
            const takerFee = Number(d.takerFeeRate ?? defaultTakerFee);
            const makerFee = Number(d.makerFeeRate ?? defaultMakerFee);
            const baseMmr = Number(d.maintenanceMarginRate || 0) || undefined;
            const brackets = buildDefaultExchangeBrackets({
              symbol: normSym,
              marketType: 'futures',
              exchangeMaxLev: maxLev,
              baseMmr,
            });
            const rules: ExchangeSymbolRules = {
              symbol: normSym,
              exchangeSymbol: exSym,
              tickSize: Number(d.priceUnit || 0.01),
              stepSize: Number(d.volUnit || 1),
              minQty: Number(d.minVol || 1),
              minNotional: 5,
              contractSize: Number(d.contractSize || 0.0001),
              maxLeverage: maxLev,
              leverageBrackets: brackets.leverageBrackets,
              takerFee,
              makerFee,
              marketType: 'futures',
              symbolExists: true,
            };
            this.rulesCache[key] = { rules, at: Date.now() };
            return rules;
          }
          return {
            symbol: normSym,
            exchangeSymbol: exSym,
            tickSize: 0.01,
            stepSize: 1,
            minQty: 1,
            minNotional: 5,
            contractSize: 0.001,
            maxLeverage: fallbackBrackets.maxLeverage,
            leverageBrackets: fallbackBrackets.leverageBrackets,
            takerFee: defaultTakerFee,
            makerFee: defaultMakerFee,
            marketType: 'futures',
            symbolExists: false,
          };
        }
      }
    } catch {
      // network/exchange error
    }

    return {
      symbol: normSym,
      exchangeSymbol: exSym,
      tickSize: 0.01,
      stepSize: this.marketType === 'futures' ? 1 : 0.001,
      minQty: this.marketType === 'futures' ? 1 : 0.001,
      minNotional: 5,
      contractSize: this.marketType === 'futures' ? 0.001 : 1,
      maxLeverage: fallbackBrackets.maxLeverage,
      leverageBrackets: fallbackBrackets.leverageBrackets,
      takerFee: defaultTakerFee,
      makerFee: defaultMakerFee,
      marketType: this.marketType,
      symbolExists: false,
    };
  }

  async fetchSymbolMeta(symbol: string, _creds?: { isTestnet?: boolean }): Promise<SymbolMeta | null> {
    const r = await this.fetchSymbolRules(symbol);
    if (r.symbolExists === false) return null;
    return {
      sym: r.symbol,
      base: r.symbol.replace(/(USDT|USDC)$/, ''),
      tick: r.tickSize,
      step: r.stepSize * (r.contractSize || 1),
      minQty: r.minQty * (r.contractSize || 1),
      minNotional: r.minNotional,
      onboard: 0,
      pp: Math.max(0, Math.round(-Math.log10(Math.max(1e-8, r.tickSize)))),
      qp: Math.max(0, Math.round(-Math.log10(Math.max(1e-8, r.stepSize * (r.contractSize || 1))))),
      maxLeverage: r.maxLeverage,
      leverageBrackets: r.leverageBrackets,
      marketType: r.marketType ?? this.marketType,
      exchange: 'mexc',
      takerFee: r.takerFee,
      makerFee: r.makerFee,
      contractSize: r.contractSize,
    };
  }

  async fetchCandles(
    _creds: { isTestnet?: boolean },
    symbol: string,
    tf: string,
    limit = 400
  ): Promise<Candle[]> {
    const exSym = this.formatSymbol(symbol);
    const intervalMs = tfToMs(tf);
    const now = Date.now();

    if (this.marketType === 'spot') {
      const mexcTf = mapMexcSpotInterval(tf);
      const res = await this.fetchImpl(
        `${MEXC_SPOT_BASE}/api/v3/klines?symbol=${encodeURIComponent(exSym)}&interval=${encodeURIComponent(mexcTf)}&limit=${limit}`,
        { cache: 'no-store' }
      );
      if (!res.ok) {
        throw new Error(`MEXC Spot klines HTTP ${res.status}`);
      }
      const raw = JSON.parse(await res.text());
      if (!Array.isArray(raw)) {
        throw new Error('MEXC Spot klines response invalid');
      }
      return raw.map((a: any[]) => {
        const openT = Number(a[0]);
        const closeT = Number(a[6] || openT + intervalMs - 1);
        return {
          t: openT,
          o: Number(a[1]),
          h: Number(a[2]),
          l: Number(a[3]),
          c: Number(a[4]),
          v: Number(a[5]),
          T: closeT,
          q: Number(a[7] || 0),
          n: Number(a[8] || 0),
          V: Number(a[9] || 0),
          Q: Number(a[10] || 0),
          x: closeT < now,
        };
      });
    }

    const mexcTf = mapMexcFuturesInterval(tf);
    const endSec = Math.floor(now / 1000);
    const startSec = endSec - Math.floor((limit * intervalMs) / 1000) - 60;
    const res = await this.fetchImpl(
      `${MEXC_FUTURES_BASE}/api/v1/contract/kline/${encodeURIComponent(exSym)}?interval=${encodeURIComponent(mexcTf)}&start=${startSec}&end=${endSec}`,
      { cache: 'no-store' }
    );
    if (!res.ok) {
      throw new Error(`MEXC Futures klines HTTP ${res.status}`);
    }
    const json = JSON.parse(await res.text());
    if (json?.success === false || !json?.data) {
      throw new Error(json?.message || 'MEXC Futures klines unavailable');
    }
    const d = json.data;
    const times: any[] = Array.isArray(d.time) ? d.time : [];
    const opens: any[] = Array.isArray(d.open) ? d.open : [];
    const highs: any[] = Array.isArray(d.high) ? d.high : [];
    const lows: any[] = Array.isArray(d.low) ? d.low : [];
    const closes: any[] = Array.isArray(d.close) ? d.close : [];
    const vols: any[] = Array.isArray(d.vol) ? d.vol : [];
    const amounts: any[] = Array.isArray(d.amount) ? d.amount : [];

    const out: Candle[] = [];
    for (let i = 0; i < times.length; i++) {
      const tRaw = Number(times[i]);
      const openT = tRaw < 1e12 ? tRaw * 1000 : tRaw;
      const closeT = openT + intervalMs - 1;
      out.push({
        t: openT,
        o: Number(opens[i] || 0),
        h: Number(highs[i] || 0),
        l: Number(lows[i] || 0),
        c: Number(closes[i] || 0),
        v: Number(vols[i] || 0),
        T: closeT,
        q: Number(amounts[i] || 0),
        x: closeT < now,
      });
    }
    return out.slice(-limit);
  }

  async fetchOrderBook(
    creds: { isTestnet?: boolean },
    symbol: string,
    limit = 100
  ): Promise<ExchangeOrderBookSnapshot | null> {
    try {
      const exSym = this.formatSymbol(symbol);
      const source = creds?.isTestnet ? `mexc:${this.marketType}:read-only-public-feed` : `mexc:${this.marketType}`;
      if (this.marketType === 'spot') {
        const res = await this.fetchImpl(
          `${MEXC_SPOT_BASE}/api/v3/depth?symbol=${encodeURIComponent(exSym)}&limit=${limit}`,
          { cache: 'no-store' }
        );
        if (!res.ok) return null;
        const r = JSON.parse(await res.text());
        return {
          bids: (r.bids || []).map((x: any) => [Number(x[0]), Number(x[1])] as [number, number]),
          asks: (r.asks || []).map((x: any) => [Number(x[0]), Number(x[1])] as [number, number]),
          ts: Date.now(),
          source,
        };
      }

      const res = await this.fetchImpl(
        `${MEXC_FUTURES_BASE}/api/v1/contract/depth/${encodeURIComponent(exSym)}?limit=${limit}`,
        { cache: 'no-store' }
      );
      if (!res.ok) return null;
      const json = JSON.parse(await res.text());
      const d = json?.data || {};
      return {
        bids: (d.bids || []).map((x: any) => [Number(x[0]), Number(x[1])] as [number, number]),
        asks: (d.asks || []).map((x: any) => [Number(x[0]), Number(x[1])] as [number, number]),
        ts: Number(d.timestamp || Date.now()),
        source,
      };
    } catch {
      return null;
    }
  }

  async fetch24hStats(
    creds: { isTestnet?: boolean },
    symbol: string
  ): Promise<ExchangeTicker24h | null> {
    try {
      const exSym = this.formatSymbol(symbol);
      const source = creds?.isTestnet ? `mexc:${this.marketType}:read-only-public-feed` : `mexc:${this.marketType}`;
      if (this.marketType === 'spot') {
        const res = await this.fetchImpl(
          `${MEXC_SPOT_BASE}/api/v3/ticker/24hr?symbol=${encodeURIComponent(exSym)}`,
          { cache: 'no-store' }
        );
        if (!res.ok) return null;
        const x = JSON.parse(await res.text());
        const price = Number(x?.lastPrice || 0);
        if (!(price > 0)) return null;
        return {
          symbol: this.normalizeSymbol(exSym),
          price,
          vol24h: Number(x?.quoteVolume || 0),
          ts: Number(x?.closeTime || Date.now()),
          source,
        };
      }

      const res = await this.fetchImpl(
        `${MEXC_FUTURES_BASE}/api/v1/contract/ticker?symbol=${encodeURIComponent(exSym)}`,
        { cache: 'no-store' }
      );
      if (!res.ok) return null;
      const json = JSON.parse(await res.text());
      const d = json?.data;
      const price = Number(d?.lastPrice || d?.fairPrice || 0);
      if (!(price > 0)) return null;
      return {
        symbol: this.normalizeSymbol(exSym),
        price,
        vol24h: Number(d?.amount24 || d?.volume24 || 0),
        ts: Number(d?.timestamp || Date.now()),
        source,
      };
    } catch {
      return null;
    }
  }

  async fetchFundingInfo(
    creds: { isTestnet?: boolean },
    symbol: string
  ): Promise<ExchangeFundingSnapshot | null> {
    if (this.marketType !== 'futures') return null;
    try {
      const exSym = this.formatSymbol(symbol);
      const source = creds?.isTestnet ? `mexc:${this.marketType}:read-only-public-feed` : `mexc:${this.marketType}`;
      const [frRes, tkRes] = await Promise.all([
        this.fetchImpl(`${MEXC_FUTURES_BASE}/api/v1/contract/funding_rate/${encodeURIComponent(exSym)}`, {
          cache: 'no-store',
        }),
        this.fetchImpl(`${MEXC_FUTURES_BASE}/api/v1/contract/ticker?symbol=${encodeURIComponent(exSym)}`, {
          cache: 'no-store',
        }).catch(() => null),
      ]);
      if (!frRes.ok) return null;
      const frJson = JSON.parse(await frRes.text());
      const frData = frJson?.data;
      const tkJson = tkRes && tkRes.ok ? JSON.parse(await tkRes.text()) : null;
      const tkData = tkJson?.data;
      const markPrice = Number(tkData?.fairPrice || tkData?.lastPrice || 0);
      const indexPrice = Number(tkData?.indexPrice || markPrice);
      const fundingRate = Number(frData?.fundingRate ?? tkData?.fundingRate ?? 0);
      return {
        symbol: this.normalizeSymbol(exSym),
        markPrice: markPrice > 0 ? markPrice : undefined,
        indexPrice: indexPrice > 0 ? indexPrice : undefined,
        fundingRate,
        nextFundingMs: Number(frData?.nextSettleTime || Date.now() + 8 * 3600_000),
        ts: Number(tkData?.timestamp || Date.now()),
        source,
      };
    } catch {
      return null;
    }
  }

  async setLeverage(
    creds: ExchangeCredentials,
    symbol: string,
    leverage: number
  ): Promise<{ ok: boolean; error?: string }> {
    if (creds.isTestnet) {
      return {
        ok: false,
        error: 'منصة MEXC لا توفر بيئة Testnet رسمية — تغيير الرافعة متاح فقط على الحساب الحقيقي.',
      };
    }
    if (this.marketType !== 'futures') return { ok: true };
    try {
      await this.futuresSigned(creds, 'POST', '/api/v1/private/position/change_leverage', undefined, {
        symbol: this.formatSymbol(symbol),
        leverage: Math.max(1, Math.min(50, Math.round(leverage))),
        openType: 1, // Isolated margin
        positionType: 1,
      });
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'فشل ضبط الرافعة على MEXC' };
    }
  }

  async placeOrder(creds: ExchangeCredentials, input: ExchangePlaceOrderInput): Promise<ExchangePlaceOrderResult> {
    try {
      const rules = input.rules || (await this.fetchSymbolRules(input.symbol));

      if (this.marketType === 'spot') {
        if (input.orderType === 'STOP_MARKET' || input.orderType === 'TAKE_PROFIT_MARKET') {
          return {
            ok: false,
            clientOrderId: input.clientOrderId,
            status: 'REJECTED',
            executedQty: 0,
            avgPrice: null,
            feeUsdt: 0,
            feeUnknown: false,
            error: 'MEXC Spot API لا يدعم أوامر STOP_MARKET مباشرة',
          };
        }
        const qty = quantizeStep(input.qty, rules.stepSize);
        if (qty < rules.minQty || qty <= 0) {
          return {
            ok: false,
            clientOrderId: input.clientOrderId,
            status: 'REJECTED',
            executedQty: 0,
            avgPrice: null,
            feeUsdt: 0,
            feeUnknown: false,
            error: `الكمية (${qty}) أقل من الحد الأدنى في MEXC Spot (${rules.minQty})`,
          };
        }
        const params: Record<string, string | number | undefined> = {
          symbol: this.formatSymbol(input.symbol),
          side: input.side,
          type: input.orderType === 'LIMIT' ? 'LIMIT' : 'MARKET',
          quantity: qty,
          newClientOrderId: input.clientOrderId.slice(0, 32),
        };
        if (input.orderType === 'LIMIT' && input.price) {
          params.price = quantizeTick(input.price, rules.tickSize);
        }
        const data = await this.spotSigned(creds, 'POST', '/api/v3/order', params);
        const exchangeOrderId = data?.orderId ? String(data.orderId) : null;

        let status: ExchangeOrderSnapshot['status'] = data?.status
          ? mapMexcSpotStatus(String(data.status))
          : 'SUBMITTED';
        let executedQty = Number(data?.executedQty || 0);
        const cumQuote = Number(data?.cummulativeQuoteQty || 0);
        let avgPrice: number | null =
          executedQty > 0 && cumQuote > 0
            ? cumQuote / executedQty
            : Number(data?.price || 0) > 0
              ? Number(data.price)
              : null;
        let feeUsdt = 0;
        let feeUnknown = false;

        if (exchangeOrderId) {
          const verified = await this.getOrderStatus(creds, {
            symbol: input.symbol,
            exchangeOrderId,
          });
          if (verified && verified.exchangeOrderId) {
            status = verified.status;
            executedQty = verified.executedQty;
            avgPrice = verified.avgPrice ?? avgPrice;
            feeUsdt = verified.feeUsdt;
            feeUnknown = Boolean(verified.feeUnknown);
          } else if (executedQty > 0) {
            feeUnknown = true;
          }
        }

        return {
          ok: true,
          exchangeOrderId,
          clientOrderId: String(data?.clientOrderId || input.clientOrderId),
          status,
          executedQty,
          avgPrice,
          feeUsdt,
          feeUnknown,
          rawStatus: String(data?.status || 'SUBMITTED'),
        };
      }

      // MEXC Futures Contract v1
      const rawContracts = rules.contractSize > 0 ? input.qty / rules.contractSize : input.qty;
      const contracts = Math.max(rules.minQty, Math.floor(rawContracts / rules.stepSize) * rules.stepSize);
      if (!Number.isFinite(contracts) || contracts <= 0) {
        return {
          ok: false,
          clientOrderId: input.clientOrderId,
          status: 'REJECTED',
          executedQty: 0,
          avgPrice: null,
          feeUsdt: 0,
          feeUnknown: false,
          error: 'حجم العقود المحسوب في MEXC Futures أقل من عقد واحد',
        };
      }

      // Protective SL / TP trigger plan order on MEXC Futures
      if ((input.orderType === 'STOP_MARKET' || input.orderType === 'TAKE_PROFIT_MARKET') && input.stopPrice) {
        const triggerPrice = quantizeTick(input.stopPrice, rules.tickSize);
        const closeSide = input.side === 'SELL' ? 4 : 2; // 4=close long, 2=close short
        const trend =
          input.side === 'SELL'
            ? input.orderType === 'STOP_MARKET'
              ? 2
              : 1
            : input.orderType === 'STOP_MARKET'
              ? 1
              : 2;
        const planRes = await this.futuresSigned(creds, 'POST', '/api/v1/private/planorder/place', undefined, {
          symbol: this.formatSymbol(input.symbol),
          vol: contracts,
          openType: 1,
          side: closeSide,
          orderType: 5, // market trigger execution
          triggerPrice,
          triggerType: 1, // 1=mark price
          executeCycle: 2, // 7 days
          trend,
          leverage: Math.max(1, Math.min(rules.maxLeverage, Math.round(input.leverage || 3))),
          externalOid: input.clientOrderId.slice(0, 32),
        });
        const planId =
          typeof planRes === 'string' || typeof planRes === 'number'
            ? String(planRes)
            : planRes?.orderId || planRes?.id
              ? String(planRes.orderId || planRes.id)
              : null;
        return {
          ok: Boolean(planId),
          exchangeOrderId: planId,
          clientOrderId: input.clientOrderId,
          status: planId ? 'NEW' : 'REJECTED',
          executedQty: 0,
          avgPrice: null,
          feeUsdt: 0,
          feeUnknown: false,
          rawStatus: planId ? 'PLAN_ORDER_NEW' : 'REJECTED',
          error: planId ? undefined : 'فشل تثبيت أمر وقف الخسارة المجدول على MEXC',
        };
      }

      // side: 1=open long, 2=close short, 3=open short, 4=close long
      const mexcSide = input.reduceOnly
        ? input.side === 'SELL'
          ? 4 // close long
          : 2 // close short
        : input.side === 'BUY'
          ? 1 // open long
          : 3; // open short

      const payload: Record<string, any> = {
        symbol: this.formatSymbol(input.symbol),
        vol: contracts,
        leverage: Math.max(1, Math.min(rules.maxLeverage, Math.round(input.leverage || 3))),
        side: mexcSide,
        type: input.orderType === 'LIMIT' ? 1 : 5,
        openType: 1, // Isolated
        externalOid: input.clientOrderId.slice(0, 32),
      };
      if (input.price) payload.price = quantizeTick(input.price, rules.tickSize);
      if (!input.reduceOnly && input.stopPrice) {
        payload.stopLossPrice = quantizeTick(input.stopPrice, rules.tickSize);
      }

      const orderRes = await this.futuresSigned(creds, 'POST', '/api/v1/private/order/create', undefined, payload);
      const exchangeOrderId =
        typeof orderRes === 'string' || typeof orderRes === 'number'
          ? String(orderRes)
          : orderRes?.orderId != null
            ? String(orderRes.orderId)
            : null;

      let status: ExchangeOrderSnapshot['status'] = 'SUBMITTED';
      let executedQty = 0;
      let avgPrice: number | null = input.orderType === 'LIMIT' ? input.price || null : null;
      let feeUsdt = 0;
      let feeUnknown = false;
      let rawStatus = 'SUBMITTED';

      if (exchangeOrderId) {
        const verified = await this.getOrderStatus(creds, {
          symbol: input.symbol,
          exchangeOrderId,
        });
        if (verified && verified.exchangeOrderId) {
          status = verified.status;
          executedQty = verified.executedQty;
          avgPrice = verified.avgPrice ?? avgPrice;
          feeUsdt = verified.feeUsdt;
          feeUnknown = Boolean(verified.feeUnknown);
          rawStatus = verified.rawStatus;

          if (verified.executedQty > 0) {
            const fills = await this.fetchOrderFills(creds, {
              symbol: input.symbol,
              exchangeOrderId,
            });
            if (fills && fills.tradesCount > 0) {
              executedQty = fills.executedQty;
              if (fills.avgPrice) avgPrice = fills.avgPrice;
              feeUsdt = fills.feeUsdt;
              feeUnknown = fills.feeUnknown;
            }
          }
        }
      }

      return {
        ok: true,
        exchangeOrderId,
        clientOrderId: input.clientOrderId,
        status,
        executedQty,
        avgPrice,
        feeUsdt,
        feeUnknown,
        rawStatus,
      };
    } catch (err: any) {
      return {
        ok: false,
        clientOrderId: input.clientOrderId,
        status: 'REJECTED',
        executedQty: 0,
        avgPrice: null,
        feeUsdt: 0,
        feeUnknown: false,
        error: err?.message || 'رفض الأمر من MEXC',
        errorCode: String(err?.code || ''),
      };
    }
  }

  async cancelOrder(
    creds: ExchangeCredentials,
    params: { symbol: string; exchangeOrderId?: string | null; clientOrderId?: string | null }
  ): Promise<{ ok: boolean; status: string; error?: string }> {
    try {
      if (this.marketType === 'spot') {
        const q: Record<string, string | undefined> = { symbol: this.formatSymbol(params.symbol) };
        if (params.exchangeOrderId) q.orderId = params.exchangeOrderId;
        else if (params.clientOrderId) q.origClientOrderId = params.clientOrderId;
        await this.spotSigned(creds, 'DELETE', '/api/v3/order', q);
        return { ok: true, status: 'CANCELED' };
      }

      const ids = params.exchangeOrderId ? [params.exchangeOrderId] : [];
      if (!ids.length) {
        return { ok: false, status: 'ERROR', error: 'يلزم orderId لإلغاء أمر MEXC Futures' };
      }
      try {
        await this.futuresSigned(creds, 'POST', '/api/v1/private/order/cancel', undefined, ids);
        return { ok: true, status: 'CANCELED' };
      } catch (ordErr: any) {
        // Protective SL/TP orders on MEXC Futures live in planorder rather than regular order book
        await this.futuresSigned(creds, 'POST', '/api/v1/private/planorder/cancel', undefined, [
          { symbol: this.formatSymbol(params.symbol), orderId: params.exchangeOrderId },
        ]).catch(() => {
          throw ordErr;
        });
        return { ok: true, status: 'CANCELED' };
      }
    } catch (err: any) {
      return { ok: false, status: 'ERROR', error: err?.message || 'فشل إلغاء أمر MEXC' };
    }
  }

  async getOrderStatus(
    creds: ExchangeCredentials,
    params: { symbol: string; exchangeOrderId?: string | null; clientOrderId?: string | null }
  ): Promise<ExchangeOrderSnapshot | null> {
    try {
      if (this.marketType === 'spot') {
        const q: Record<string, string | undefined> = { symbol: this.formatSymbol(params.symbol) };
        if (params.exchangeOrderId) q.orderId = params.exchangeOrderId;
        else if (params.clientOrderId) q.origClientOrderId = params.clientOrderId;
        const o = await this.spotSigned(creds, 'GET', '/api/v3/order', q);
        if (!o || (!o.orderId && !o.status)) return null;
        const executedQty = Number(o.executedQty || 0);
        const cumQuote = Number(o.cummulativeQuoteQty || 0);
        let avgPrice = executedQty > 0 && cumQuote > 0 ? cumQuote / executedQty : null;
        let feeUsdt = 0;
        let feeUnknown = false;
        if (executedQty > 0 && o.orderId) {
          const fills = await this.fetchOrderFills(creds, {
            symbol: params.symbol,
            exchangeOrderId: String(o.orderId),
          });
          if (fills && fills.tradesCount > 0) {
            if (fills.avgPrice) avgPrice = fills.avgPrice;
            feeUsdt = fills.feeUsdt;
            feeUnknown = fills.feeUnknown;
          } else {
            feeUnknown = true;
          }
        }
        return {
          symbol: this.normalizeSymbol(o.symbol || params.symbol),
          exchangeSymbol: String(o.symbol || this.formatSymbol(params.symbol)),
          exchangeOrderId: String(o.orderId),
          clientOrderId: String(o.clientOrderId || ''),
          side: o.side === 'SELL' ? 'SELL' : 'BUY',
          orderType: String(o.type || ''),
          status: mapMexcSpotStatus(o.status),
          price: Number(o.price || 0) > 0 ? Number(o.price) : null,
          stopPrice: Number(o.stopPrice || 0) > 0 ? Number(o.stopPrice) : null,
          qty: Number(o.origQty || 0),
          executedQty,
          avgPrice,
          feeUsdt,
          feeUnknown,
          rawStatus: String(o.status || ''),
        };
      }

      if (!params.exchangeOrderId && !params.clientOrderId) return null;
      const rules = await this.fetchSymbolRules(params.symbol);
      const cs = rules.contractSize && rules.contractSize > 0 ? rules.contractSize : 1;

      if (params.exchangeOrderId) {
        const o = await this.futuresSigned(
          creds,
          'GET',
          `/api/v1/private/order/get/${encodeURIComponent(params.exchangeOrderId)}`
        ).catch(() => null);
        if (o && (o.orderId != null || o.state != null)) {
          const dealVol = Number(o.dealVol || 0);
          const hasFee = o.totalFee != null && Number.isFinite(Number(o.totalFee));
          const sideNum = Number(o.side);
          return {
            symbol: this.normalizeSymbol(o.symbol || params.symbol),
            exchangeSymbol: String(o.symbol || this.formatSymbol(params.symbol)),
            exchangeOrderId: String(o.orderId || params.exchangeOrderId),
            clientOrderId: String(o.externalOid || ''),
            side: sideNum === 3 || sideNum === 4 ? 'SELL' : 'BUY',
            orderType: Number(o.orderType) === 5 ? 'MARKET' : 'LIMIT',
            status: mapMexcFuturesState(Number(o.state)),
            price: Number(o.price || 0) > 0 ? Number(o.price) : null,
            stopPrice: null,
            qty: +(Number(o.vol || 0) * cs).toFixed(8),
            executedQty: +(dealVol * cs).toFixed(8),
            avgPrice: Number(o.dealAvgPrice || 0) > 0 ? Number(o.dealAvgPrice) : null,
            feeUsdt: hasFee ? Number(o.totalFee) : 0,
            feeUnknown: dealVol > 0 && !hasFee,
            positionSide: sideNum === 1 || sideNum === 4 ? 'LONG' : sideNum === 2 || sideNum === 3 ? 'SHORT' : undefined,
            reduceOnly: typeof o.reduceOnly === 'boolean' ? o.reduceOnly : (sideNum === 2 || sideNum === 4),
            rawStatus: String(o.state || ''),
          };
        }
      }

      // Fallback check planorder list for SL/TP orders or externalOid lookups
      const planList = await this.futuresSigned(creds, 'GET', '/api/v1/private/planorder/list/orders', {
        symbol: this.formatSymbol(params.symbol),
        page_num: 1,
        page_size: 50,
      }).catch(() => []);
      if (Array.isArray(planList)) {
        const found = planList.find(
          (p: any) =>
            (params.exchangeOrderId && String(p.id || p.orderId) === String(params.exchangeOrderId)) ||
            (params.clientOrderId && String(p.externalOid) === String(params.clientOrderId))
        );
        if (found) {
          const st = Number(found.state || 1);
          const sideNum = Number(found.side);
          const isCloseLong = sideNum === 4;
          const isCloseShort = sideNum === 2;
          const trend = Number(found.trend || 2);
          const inferredType =
            (isCloseLong && trend === 2) || (isCloseShort && trend === 1)
              ? 'STOP_MARKET'
              : 'TAKE_PROFIT_MARKET';
          return {
            symbol: this.normalizeSymbol(found.symbol || params.symbol),
            exchangeSymbol: String(found.symbol || this.formatSymbol(params.symbol)),
            exchangeOrderId: String(found.id || found.orderId),
            clientOrderId: String(found.externalOid || ''),
            side: sideNum === 3 || sideNum === 4 ? 'SELL' : 'BUY',
            orderType: inferredType,
            status: st === 3 ? 'FILLED' : st === 4 ? 'CANCELED' : st === 5 ? 'REJECTED' : 'NEW',
            price: Number(found.price || 0) > 0 ? Number(found.price) : null,
            stopPrice: Number(found.triggerPrice || 0) > 0 ? Number(found.triggerPrice) : null,
            qty: +(Number(found.vol || 0) * cs).toFixed(8),
            executedQty: 0,
            avgPrice: null,
            feeUsdt: 0,
            feeUnknown: false,
            positionSide: sideNum === 1 || sideNum === 4 ? 'LONG' : sideNum === 2 || sideNum === 3 ? 'SHORT' : undefined,
            reduceOnly: typeof found.reduceOnly === 'boolean' ? found.reduceOnly : (isCloseLong || isCloseShort),
            rawStatus: `PLAN_${st}`,
          };
        }
      }
      return null;
    } catch {
      return null;
    }
  }
}
