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

const BINANCE_HOSTS = {
  futuresLive: 'https://fapi.binance.com',
  futuresTestnet: 'https://testnet.binancefuture.com',
  spotLive: 'https://api.binance.com',
  spotTestnet: 'https://testnet.binance.vision',
};

const STABLE_QUOTE_ASSETS = new Set(['USDT', 'USDC', 'BUSD', 'FDUSD']);

function mapBinanceOrderStatus(raw: string): ExchangeOrderSnapshot['status'] {
  const s = String(raw || '').toUpperCase();
  if (s === 'FILLED') return 'FILLED';
  if (s === 'PARTIALLY_FILLED') return 'PARTIALLY_FILLED';
  if (s === 'CANCELED' || s === 'CANCELLED') return 'CANCELED';
  if (s === 'EXPIRED' || s === 'EXPIRED_IN_MATCH') return 'EXPIRED';
  if (s === 'REJECTED') return 'REJECTED';
  return 'NEW';
}

export class BinanceExchangeAdapter implements ExchangeAdapter {
  readonly exchange = 'binance' as const;
  readonly marketType: ExchangeMarketType;
  private fetchImpl: HttpFetchLike;
  private timeOffsetMs = 0;
  private rulesCache: Record<string, { rules: ExchangeSymbolRules; at: number }> = {};

  constructor(marketType: ExchangeMarketType = 'futures', fetchImpl?: HttpFetchLike) {
    this.marketType = marketType;
    this.fetchImpl = fetchImpl || ((url, init) => fetch(url, init));
  }

  private baseUrl(isTestnet: boolean): string {
    if (this.marketType === 'futures') {
      return isTestnet ? BINANCE_HOSTS.futuresTestnet : BINANCE_HOSTS.futuresLive;
    }
    return isTestnet ? BINANCE_HOSTS.spotTestnet : BINANCE_HOSTS.spotLive;
  }

  private apiPrefix(): string {
    return this.marketType === 'futures' ? '/fapi/v1' : '/api/v3';
  }

  private accountPath(): string {
    return this.marketType === 'futures' ? '/fapi/v2/account' : '/api/v3/account';
  }

  formatSymbol(symbol: string): string {
    return String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  normalizeSymbol(exchangeSymbol: string): string {
    return String(exchangeSymbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  private signQuery(params: Record<string, string | number | boolean | undefined>, secret: string): string {
    const clean = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') clean.append(k, String(v));
    }
    const qs = clean.toString();
    const sig = crypto.createHmac('sha256', secret).update(qs).digest('hex');
    return `${qs}&signature=${sig}`;
  }

  async syncServerTime(isTestnet: boolean): Promise<void> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl(isTestnet)}${this.apiPrefix()}/time`, {
        cache: 'no-store',
      });
      if (!res.ok) return;
      const body = JSON.parse(await res.text());
      if (typeof body?.serverTime === 'number') {
        this.timeOffsetMs = body.serverTime - Date.now();
      }
    } catch {
      // keep existing offset
    }
  }

  private async requestPublic(isTestnet: boolean, pathWithQuery: string): Promise<any> {
    const res = await this.fetchImpl(`${this.baseUrl(isTestnet)}${pathWithQuery}`, {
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

  private async requestSigned(
    creds: ExchangeCredentials,
    method: 'GET' | 'POST' | 'DELETE',
    endpointPath: string,
    params: Record<string, string | number | boolean | undefined> = {}
  ): Promise<any> {
    const timestamp = Date.now() + this.timeOffsetMs;
    const signedQs = this.signQuery({ ...params, recvWindow: 5000, timestamp }, creds.apiSecret);
    const url = `${this.baseUrl(creds.isTestnet)}${endpointPath}?${signedQs}`;
    const res = await this.fetchImpl(url, {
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

  private aggregateFillRows(rows: any[]): ExchangeFillSummary {
    let executedQty = 0;
    let quoteSum = 0;
    let feeUsdt = 0;
    let feeUnknown = false;
    let realizedPnlUsdt = 0;

    for (const f of rows) {
      const qty = Number(f?.qty || 0);
      const px = Number(f?.price || 0);
      if (qty > 0) {
        executedQty += qty;
        if (px > 0) quoteSum += qty * px;
      }
      const comm = Number(f?.commission);
      const asset = String(f?.commissionAsset || '').toUpperCase();
      if (Number.isFinite(comm)) {
        if (comm === 0 || STABLE_QUOTE_ASSETS.has(asset)) {
          feeUsdt += comm;
        } else if (asset && px > 0 && rows.length > 0 && this.normalizeSymbol(String(f?.symbol || '')).startsWith(asset)) {
          // Spot fee charged in base asset (e.g. BTC on BTCUSDT) -> convert at fill price
          feeUsdt += comm * px;
        } else {
          // Commission paid in non-USDT asset (e.g. BNB) without confirmed conversion rate
          feeUnknown = true;
        }
      } else {
        feeUnknown = true;
      }
      const rpnl = Number(f?.realizedPnl || 0);
      if (Number.isFinite(rpnl)) realizedPnlUsdt += rpnl;
    }

    return {
      executedQty,
      avgPrice: executedQty > 0 && quoteSum > 0 ? quoteSum / executedQty : null,
      feeUsdt: +feeUsdt.toFixed(8),
      feeUnknown,
      realizedPnlUsdt: +realizedPnlUsdt.toFixed(8),
      tradesCount: rows.length,
    };
  }

  async fetchApiKeyRestrictions(creds: ExchangeCredentials): Promise<{
    enableWithdrawals?: boolean;
    enableFutures?: boolean;
    enableSpotAndMarginTrading?: boolean;
    enableReading?: boolean;
  } | null> {
    if (creds.isTestnet) return null;
    try {
      const timestamp = Date.now() + this.timeOffsetMs;
      const signedQs = this.signQuery({ recvWindow: 5000, timestamp }, creds.apiSecret);
      const url = `${BINANCE_HOSTS.spotLive}/sapi/v1/account/apiRestrictions?${signedQs}`;
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          'X-MBX-APIKEY': creds.apiKey,
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
      });
      if (!res.ok) return null;
      const raw = await res.text();
      const json = JSON.parse(raw);
      if (!json || typeof json.enableWithdrawals !== 'boolean') return null;
      return {
        enableWithdrawals: Boolean(json.enableWithdrawals),
        enableFutures: typeof json.enableFutures === 'boolean' ? Boolean(json.enableFutures) : undefined,
        enableSpotAndMarginTrading:
          typeof json.enableSpotAndMarginTrading === 'boolean'
            ? Boolean(json.enableSpotAndMarginTrading)
            : undefined,
        enableReading: typeof json.enableReading === 'boolean' ? Boolean(json.enableReading) : undefined,
      };
    } catch {
      return null;
    }
  }

  async testConnection(creds: ExchangeCredentials): Promise<ExchangeTestResult> {
    try {
      await this.syncServerTime(creds.isTestnet);
      const [acct, restrictions] = await Promise.all([
        this.requestSigned(creds, 'GET', this.accountPath()),
        this.fetchApiKeyRestrictions(creds),
      ]);
      const canTrade = Boolean(acct?.canTrade);
      // On Binance Mainnet, /fapi/v2/account and /api/v3/account report wallet/account-level
      // canWithdraw=true even when the API key has Withdrawals disabled. Use /sapi/v1/account/apiRestrictions
      // whenever available on Mainnet, and treat Testnet as non-withdrawable.
      const canWithdraw = creds.isTestnet
        ? false
        : restrictions && typeof restrictions.enableWithdrawals === 'boolean'
          ? Boolean(restrictions.enableWithdrawals)
          : Boolean(acct?.canWithdraw);
      const canFutures =
        this.marketType === 'futures' &&
        canTrade &&
        (restrictions && typeof restrictions.enableFutures === 'boolean'
          ? Boolean(restrictions.enableFutures)
          : true);
      const canSpot =
        this.marketType === 'spot' &&
        canTrade &&
        (restrictions && typeof restrictions.enableSpotAndMarginTrading === 'boolean'
          ? Boolean(restrictions.enableSpotAndMarginTrading)
          : true);

      let warning: string | null = null;
      if (canWithdraw) {
        warning =
          'Security warning: API key has Withdraw permission enabled. Disable Withdrawals on Binance immediately and keep Read + Trade only.';
      } else if (!canTrade) {
        warning = 'API key is Read-Only and does not have Trading permission (Enable Trading).';
      }

      if (!canTrade) {
        return {
          ok: false,
          status: 'PERMISSION_ERROR',
          permissions: {
            canRead: true,
            canTrade: false,
            canWithdraw,
            canFutures: false,
            canSpot: false,
            warning,
          },
          accountStatus: 'READ_ONLY',
          canPlaceOrders: false,
          error: warning || 'Trading permission is not enabled on this API key',
          accountMeta: {
            canDeposit: Boolean(acct?.canDeposit),
            updateTime: acct?.updateTime,
          },
        };
      }

      return {
        ok: true,
        status: 'CONNECTED',
        permissions: {
          canRead: true,
          canTrade: true,
          canWithdraw,
          canFutures,
          canSpot,
          warning,
        },
        accountStatus: 'ACTIVE',
        canPlaceOrders: true,
        accountMeta: {
          multiAssetsMargin: Boolean(acct?.multiAssetsMargin),
          totalWalletBalance: Number(acct?.totalWalletBalance || 0),
          accountType: acct?.accountType || (this.marketType === 'futures' ? 'FUTURES' : 'SPOT'),
        },
      };
    } catch (err: any) {
      const norm = normalizeExchangeError(Number(err?.httpStatus || 0), err?.code, err?.message || String(err));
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
      await this.syncServerTime(creds.isTestnet);
      const acct = await this.requestSigned(creds, 'GET', this.accountPath());

      if (this.marketType === 'futures') {
        const assets: LiveAssetBalance[] = (Array.isArray(acct?.assets) ? acct.assets : [])
          .map((a: any) => ({
            asset: String(a.asset),
            free: Number(a.availableBalance || 0),
            locked: Number(a.initialMargin || 0) + Number(a.openOrderInitialMargin || 0),
            walletBalance: Number(a.walletBalance || 0),
            unrealizedPnl: Number(a.unrealizedProfit || 0),
          }))
          .filter((a: LiveAssetBalance) => a.walletBalance > 0 || a.free > 0 || Math.abs(a.unrealizedPnl || 0) > 0);

        const usdtFut = assets.find((a) => a.asset === 'USDT');
        const totalBalanceUsdt = Number(
          acct?.totalMarginBalance || acct?.totalWalletBalance || usdtFut?.walletBalance || 0
        );
        const availableBalanceUsdt = Number(acct?.availableBalance ?? usdtFut?.free ?? 0);
        const rawInitialMargin = Number(acct?.totalInitialMargin || 0);
        const marginUsedUsdt =
          rawInitialMargin > 0 ? rawInitialMargin : usdtFut ? usdtFut.locked : 0;
        const unrealizedPnlUsdt = Number(
          acct?.totalUnrealizedProfit ?? usdtFut?.unrealizedPnl ?? 0
        );

        return {
          ok: true,
          totalBalanceUsdt,
          availableBalanceUsdt,
          marginUsedUsdt,
          unrealizedPnlUsdt,
          realizedPnlUsdt: 0,
          assets,
          accountStatus: acct?.canTrade ? 'ACTIVE' : 'READ_ONLY',
        };
      }

      // Spot
      const assets: LiveAssetBalance[] = (Array.isArray(acct?.balances) ? acct.balances : [])
        .map((b: any) => {
          const free = Number(b.free || 0);
          const locked = Number(b.locked || 0);
          return {
            asset: String(b.asset),
            free,
            locked,
            walletBalance: free + locked,
          };
        })
        .filter((a: LiveAssetBalance) => a.walletBalance > 0);

      const usdtAsset = assets.find((a) => a.asset === 'USDT');
      const availableBalanceUsdt = usdtAsset ? usdtAsset.free : 0;
      const nonUsdtAssets = assets.filter((a) => a.asset !== 'USDT' && a.walletBalance > 0);
      let heldAssetsValueUsdt = 0;

      if (nonUsdtAssets.length > 0) {
        const needsPrice = nonUsdtAssets.some((a) => !STABLE_QUOTE_ASSETS.has(a.asset.toUpperCase()));
        const priceMap = new Map<string, number>();
        if (needsPrice) {
          try {
            const tickers = await this.requestPublic(creds.isTestnet, '/api/v3/ticker/price');
            if (Array.isArray(tickers)) {
              for (const t of tickers) {
                const sym = String(t?.symbol || '').toUpperCase();
                const px = Number(t?.price || 0);
                if (sym.endsWith('USDT') && Number.isFinite(px) && px > 0) {
                  priceMap.set(sym, px);
                }
              }
            }
          } catch {
            // Ignore public price lookup error; keep USDT balance baseline
          }
        }
        for (const asset of nonUsdtAssets) {
          const code = asset.asset.toUpperCase();
          if (STABLE_QUOTE_ASSETS.has(code)) {
            heldAssetsValueUsdt += asset.walletBalance;
          } else {
            const px = priceMap.get(`${code}USDT`);
            if (px && px > 0) {
              heldAssetsValueUsdt += asset.walletBalance * px;
            }
          }
        }
      }

      const totalBalanceUsdt = Number(
        ((usdtAsset ? usdtAsset.walletBalance : 0) + heldAssetsValueUsdt).toFixed(4)
      );
      const marginUsedUsdt = Number(
        ((usdtAsset ? usdtAsset.locked : 0) + heldAssetsValueUsdt).toFixed(4)
      );

      return {
        ok: true,
        totalBalanceUsdt,
        availableBalanceUsdt,
        marginUsedUsdt,
        unrealizedPnlUsdt: 0,
        realizedPnlUsdt: 0,
        assets,
        accountStatus: acct?.canTrade ? 'ACTIVE' : 'READ_ONLY',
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
    if (this.marketType === 'spot') return [];
    const data = await this.requestSigned(creds, 'GET', '/fapi/v2/positionRisk');
    if (!Array.isArray(data)) return [];
    return data
      .filter((p: any) => Math.abs(Number(p.positionAmt || 0)) > 0)
      .map((p: any) => {
        const amt = Number(p.positionAmt || 0);
        const side: 'LONG' | 'SHORT' = amt >= 0 ? 'LONG' : 'SHORT';
        return {
          symbol: this.normalizeSymbol(p.symbol),
          exchangeSymbol: String(p.symbol),
          side,
          qty: Math.abs(amt),
          entryPrice: Number(p.entryPrice || 0),
          markPrice: Number(p.markPrice || 0),
          liqPrice: Number(p.liquidationPrice || 0) > 0 ? Number(p.liquidationPrice) : null,
          leverage: Number(p.leverage || 1),
          marginUsdt: Number(p.isolatedMargin || p.initialMargin || 0),
          unrealizedPnlUsdt: Number(p.unRealizedProfit || 0),
        };
      });
  }

  async fetchOpenOrders(creds: ExchangeCredentials, symbol?: string): Promise<ExchangeOrderSnapshot[]> {
    const path = this.marketType === 'futures' ? '/fapi/v1/openOrders' : '/api/v3/openOrders';
    const data = await this.requestSigned(
      creds,
      'GET',
      path,
      symbol ? { symbol: this.formatSymbol(symbol) } : {}
    );
    if (!Array.isArray(data)) return [];
    return data.map((o: any) => ({
      symbol: this.normalizeSymbol(o.symbol),
      exchangeSymbol: String(o.symbol),
      exchangeOrderId: String(o.orderId),
      clientOrderId: String(o.clientOrderId || ''),
      side: o.side === 'SELL' ? 'SELL' : 'BUY',
      orderType: String(o.type || 'LIMIT'),
      status: mapBinanceOrderStatus(o.status),
      price: Number(o.price || 0) > 0 ? Number(o.price) : null,
      stopPrice: Number(o.stopPrice || 0) > 0 ? Number(o.stopPrice) : null,
      qty: Number(o.origQty || 0),
      executedQty: Number(o.executedQty || 0),
      avgPrice: Number(o.avgPrice || 0) > 0 ? Number(o.avgPrice) : null,
      feeUsdt: 0,
      feeUnknown: Number(o.executedQty || 0) > 0,
      positionSide:
        this.marketType === 'futures' && o.positionSide
          ? (String(o.positionSide).toUpperCase() as 'LONG' | 'SHORT' | 'BOTH')
          : undefined,
      reduceOnly: this.marketType === 'futures' && typeof o.reduceOnly === 'boolean' ? o.reduceOnly : undefined,
      closePosition:
        this.marketType === 'futures' && typeof o.closePosition === 'boolean' ? o.closePosition : undefined,
      rawStatus: String(o.status || ''),
    }));
  }

  async fetchOrderFills(
    creds: ExchangeCredentials,
    params: { symbol: string; exchangeOrderId?: string | null }
  ): Promise<ExchangeFillSummary | null> {
    if (!params.exchangeOrderId) return null;
    try {
      const path = this.marketType === 'futures' ? '/fapi/v1/userTrades' : '/api/v3/myTrades';
      const data = await this.requestSigned(creds, 'GET', path, {
        symbol: this.formatSymbol(params.symbol),
        orderId: params.exchangeOrderId,
      });
      if (!Array.isArray(data)) return null;
      const matched = data.filter(
        (t: any) => String(t?.orderId || '') === String(params.exchangeOrderId) || data.length > 0
      );
      return this.aggregateFillRows(matched);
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
      const path = this.marketType === 'futures' ? '/fapi/v1/userTrades' : '/api/v3/myTrades';
      const data = await this.requestSigned(creds, 'GET', path, {
        symbol: this.formatSymbol(symbol),
        startTime: sinceMs,
        limit: 50,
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
        const rawSide = String(t?.side || '').toUpperCase();
        const side: 'BUY' | 'SELL' | undefined =
          rawSide === 'BUY' || rawSide === 'SELL'
            ? (rawSide as 'BUY' | 'SELL')
            : typeof t?.buyer === 'boolean'
              ? t.buyer
                ? 'BUY'
                : 'SELL'
              : typeof t?.isBuyer === 'boolean'
                ? t.isBuyer
                  ? 'BUY'
                  : 'SELL'
                : undefined;
        const rpnl = Number(t?.realizedPnl || 0);
        return {
          tradeId: t?.id != null ? String(t.id) : undefined,
          orderId: String(t?.orderId || ''),
          side,
          isClosing: Math.abs(rpnl) > 0,
          price: px,
          qty: Number(t?.qty || 0),
          feeUsdt,
          feeUnknown,
          realizedPnlUsdt: rpnl,
          time: Number(t?.time || 0),
        };
      });
    } catch {
      return [];
    }
  }

  async fetchFundingFees(creds: ExchangeCredentials, symbol: string, sinceMs?: number): Promise<number | null> {
    if (this.marketType !== 'futures') return 0;
    try {
      const data = await this.requestSigned(creds, 'GET', '/fapi/v1/income', {
        symbol: this.formatSymbol(symbol),
        incomeType: 'FUNDING_FEE',
        startTime: sinceMs,
        limit: 100,
      });
      if (!Array.isArray(data)) return 0;
      return data.reduce((acc, row) => acc + Number(row?.income || 0), 0);
    } catch {
      return null;
    }
  }

  async fetchMarketPrice(
    creds: { isTestnet?: boolean },
    symbol: string
  ): Promise<ExchangeMarketPriceTick | null> {
    const sym = this.formatSymbol(symbol);
    const isTestnet = Boolean(creds?.isTestnet);
    try {
      if (this.marketType === 'futures') {
        const pm = await this.requestPublic(isTestnet, `/fapi/v1/premiumIndex?symbol=${encodeURIComponent(sym)}`);
        const markPrice = Number(pm?.markPrice || pm?.indexPrice || 0);
        if (markPrice > 0) {
          const tsNum = Number(pm?.time);
          return {
            symbol: this.normalizeSymbol(sym),
            price: markPrice,
            markPrice,
            ts: Number.isFinite(tsNum) && tsNum > 0 ? tsNum : 0,
            source: 'binance:futures',
          };
        }
        return null;
      }
      const tk24 = await this.requestPublic(isTestnet, `/api/v3/ticker/24hr?symbol=${encodeURIComponent(sym)}`).catch(() => null);
      const price24 = Number(tk24?.lastPrice || 0);
      if (price24 > 0) {
        const tsNum = Number(tk24?.closeTime);
        return {
          symbol: this.normalizeSymbol(sym),
          price: price24,
          markPrice: price24,
          ts: Number.isFinite(tsNum) && tsNum > 0 ? tsNum : 0,
          source: 'binance:spot',
        };
      }
      const tk = await this.requestPublic(isTestnet, `/api/v3/ticker/price?symbol=${encodeURIComponent(sym)}`);
      const price = Number(tk?.price || 0);
      if (!(price > 0)) return null;
      const tkTs = Number(tk?.time);
      return {
        symbol: this.normalizeSymbol(sym),
        price,
        markPrice: price,
        ts: Number.isFinite(tkTs) && tkTs > 0 ? tkTs : 0,
        source: 'binance:spot',
      };
    } catch {
      return null;
    }
  }

  async fetchCandles(
    creds: { isTestnet?: boolean },
    symbol: string,
    timeframe: string,
    limit = 400
  ): Promise<Candle[]> {
    const sym = this.formatSymbol(symbol);
    const isTestnet = Boolean(creds?.isTestnet);
    const path = `${this.apiPrefix()}/klines?symbol=${encodeURIComponent(sym)}&interval=${encodeURIComponent(timeframe)}&limit=${Math.min(1000, Math.max(1, limit))}`;
    const raw = await this.requestPublic(isTestnet, path);
    if (!Array.isArray(raw)) return [];
    const now = Date.now() + this.timeOffsetMs;
    return raw.map((a: any[]) => ({
      t: Number(a[0]),
      o: Number(a[1]),
      h: Number(a[2]),
      l: Number(a[3]),
      c: Number(a[4]),
      v: Number(a[5]),
      T: Number(a[6]),
      q: Number(a[7]),
      n: Number(a[8]),
      V: Number(a[9]),
      Q: Number(a[10]),
      x: Number(a[6]) < now,
    }));
  }

  async fetchOrderBook(
    creds: { isTestnet?: boolean },
    symbol: string,
    limit = 100
  ): Promise<ExchangeOrderBookSnapshot | null> {
    try {
      const sym = this.formatSymbol(symbol);
      const isTestnet = Boolean(creds?.isTestnet);
      const r = await this.requestPublic(
        isTestnet,
        `${this.apiPrefix()}/depth?symbol=${encodeURIComponent(sym)}&limit=${limit}`
      );
      if (!r || !Array.isArray(r.bids) || !Array.isArray(r.asks)) return null;
      return {
        bids: r.bids.map((x: any) => [Number(x[0]), Number(x[1])] as [number, number]),
        asks: r.asks.map((x: any) => [Number(x[0]), Number(x[1])] as [number, number]),
        ts: Date.now(),
        source: `binance:${this.marketType}`,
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
      const sym = this.formatSymbol(symbol);
      const isTestnet = Boolean(creds?.isTestnet);
      const r = await this.requestPublic(
        isTestnet,
        `${this.apiPrefix()}/ticker/24hr?symbol=${encodeURIComponent(sym)}`
      );
      const price = Number(r?.lastPrice || 0);
      const vol24h = Number(r?.quoteVolume || 0);
      if (!(price > 0)) return null;
      return {
        symbol: this.normalizeSymbol(sym),
        price,
        vol24h,
        ts: Number(r?.closeTime || Date.now()),
        source: `binance:${this.marketType}`,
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
      const sym = this.formatSymbol(symbol);
      const isTestnet = Boolean(creds?.isTestnet);
      const pm = await this.requestPublic(isTestnet, `/fapi/v1/premiumIndex?symbol=${encodeURIComponent(sym)}`);
      if (!pm || pm.lastFundingRate == null) return null;
      return {
        symbol: this.normalizeSymbol(sym),
        fundingRate: Number(pm.lastFundingRate || 0),
        nextFundingMs: Number(pm.nextFundingTime || 0) || undefined,
        indexPrice: Number(pm.indexPrice || 0) || undefined,
        markPrice: Number(pm.markPrice || 0) || undefined,
        ts: Number(pm.time || Date.now()),
        source: 'binance:futures',
      };
    } catch {
      return null;
    }
  }

  async fetchSymbolMeta(symbol: string, creds?: { isTestnet?: boolean }): Promise<Partial<SymbolMeta> | null> {
    const rules = await this.fetchSymbolRules(symbol, creds as ExchangeCredentials | undefined);
    if (rules.symbolExists === false) return null;
    return {
      sym: rules.symbol,
      tick: rules.tickSize,
      step: rules.stepSize,
      minQty: rules.minQty,
      minNotional: rules.minNotional,
      maxLeverage: rules.maxLeverage,
      leverageBrackets: rules.leverageBrackets,
      marketType: rules.marketType ?? this.marketType,
      exchange: 'binance',
      takerFee: rules.takerFee,
      makerFee: rules.makerFee,
      contractSize: rules.contractSize,
    };
  }

  async fetchSymbolRules(symbol: string, creds?: ExchangeCredentials): Promise<ExchangeSymbolRules> {
    const sym = this.formatSymbol(symbol);
    const cacheKey = `${this.marketType}:${Boolean(creds?.isTestnet)}:${sym}`;
    const cached = this.rulesCache[cacheKey];
    if (cached && Date.now() - cached.at < 1800_000) return cached.rules;

    const bracketInfo = buildDefaultExchangeBrackets({
      symbol: sym,
      marketType: this.marketType,
    });
    const defaultTakerFee = this.marketType === 'futures' ? 0.0005 : 0.001;
    const defaultMakerFee = this.marketType === 'futures' ? 0.0002 : 0.001;

    const infoPath =
      this.marketType === 'futures' ? '/fapi/v1/exchangeInfo' : `/api/v3/exchangeInfo?symbol=${sym}`;
    const data = await this.requestPublic(Boolean(creds?.isTestnet), infoPath);
    const found = (data?.symbols || []).find((s: any) => s.symbol === sym && (!s.status || s.status === 'TRADING'));
    if (!found) {
      return {
        symbol: sym,
        exchangeSymbol: sym,
        symbolExists: false,
        tickSize: 0.01,
        stepSize: 0.001,
        minQty: 0.001,
        minNotional: 5,
        contractSize: 1,
        maxLeverage: bracketInfo.maxLeverage,
        leverageBrackets: bracketInfo.leverageBrackets,
        takerFee: defaultTakerFee,
        makerFee: defaultMakerFee,
        marketType: this.marketType,
      };
    }

    let tickSize = 0.01;
    let stepSize = 0.001;
    let minQty = 0.001;
    let minNotional = 5;
    for (const f of found.filters || []) {
      if (f.filterType === 'PRICE_FILTER') tickSize = Number(f.tickSize || tickSize);
      if (f.filterType === 'LOT_SIZE') {
        stepSize = Number(f.stepSize || stepSize);
        minQty = Number(f.minQty || minQty);
      }
      if (f.filterType === 'MIN_NOTIONAL' || f.filterType === 'NOTIONAL') {
        minNotional = Number(f.notional || f.minNotional || minNotional);
      }
    }

    const rules: ExchangeSymbolRules = {
      symbol: sym,
      exchangeSymbol: sym,
      symbolExists: true,
      tickSize,
      stepSize,
      minQty,
      minNotional,
      contractSize: 1,
      maxLeverage: bracketInfo.maxLeverage,
      leverageBrackets: bracketInfo.leverageBrackets,
      takerFee: defaultTakerFee,
      makerFee: defaultMakerFee,
      marketType: this.marketType,
    };
    this.rulesCache[cacheKey] = { rules, at: Date.now() };
    return rules;
  }

  async setLeverage(
    creds: ExchangeCredentials,
    symbol: string,
    leverage: number
  ): Promise<{ ok: boolean; error?: string }> {
    if (this.marketType !== 'futures') return { ok: true };
    try {
      await this.requestSigned(creds, 'POST', '/fapi/v1/leverage', {
        symbol: this.formatSymbol(symbol),
        leverage: Math.max(1, Math.min(125, Math.round(leverage))),
      });
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'فشل ضبط الرافعة المالية' };
    }
  }

  async placeOrder(creds: ExchangeCredentials, input: ExchangePlaceOrderInput): Promise<ExchangePlaceOrderResult> {
    try {
      await this.syncServerTime(creds.isTestnet);
      const rules = input.rules || (await this.fetchSymbolRules(input.symbol, creds));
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
          error: `الكمية (${qty}) أقل من الحد الأدنى في Binance (${rules.minQty})`,
        };
      }

      const params: Record<string, string | number | boolean | undefined> = {
        symbol: this.formatSymbol(input.symbol),
        side: input.side,
        type: input.orderType,
        quantity: qty,
        newClientOrderId: input.clientOrderId.slice(0, 32),
      };

      if (input.orderType === 'LIMIT' && input.price) {
        params.price = quantizeTick(input.price, rules.tickSize);
        params.timeInForce = 'GTC';
      }
      if ((input.orderType === 'STOP_MARKET' || input.orderType === 'TAKE_PROFIT_MARKET') && input.stopPrice) {
        params.stopPrice = quantizeTick(input.stopPrice, rules.tickSize);
      }
      if (this.marketType === 'futures' && input.reduceOnly) {
        params.reduceOnly = 'true';
      }

      const orderPath = this.marketType === 'futures' ? '/fapi/v1/order' : '/api/v3/order';
      const data = await this.requestSigned(creds, 'POST', orderPath, params);
      const exchangeOrderId = data?.orderId != null ? String(data.orderId) : null;
      const status = mapBinanceOrderStatus(data?.status || 'NEW');
      let execQty = Number(data?.executedQty || 0);
      const cumQuote = Number(data?.cumQuote || data?.cummulativeQuoteQty || 0);
      let avgPrice =
        Number(data?.avgPrice || 0) > 0
          ? Number(data.avgPrice)
          : execQty > 0 && cumQuote > 0
            ? cumQuote / execQty
            : null;
      let feeUsdt = 0;
      let feeUnknown = false;

      if (execQty > 0) {
        if (Array.isArray(data?.fills) && data.fills.length > 0) {
          const fillAgg = this.aggregateFillRows(
            data.fills.map((f: any) => ({ ...f, symbol: params.symbol }))
          );
          if (fillAgg.executedQty > 0) execQty = fillAgg.executedQty;
          if (fillAgg.avgPrice) avgPrice = fillAgg.avgPrice;
          feeUsdt = fillAgg.feeUsdt;
          feeUnknown = fillAgg.feeUnknown;
        } else if (exchangeOrderId) {
          const fillAgg = await this.fetchOrderFills(creds, { symbol: input.symbol, exchangeOrderId });
          if (fillAgg && fillAgg.tradesCount > 0) {
            if (fillAgg.avgPrice) avgPrice = fillAgg.avgPrice;
            feeUsdt = fillAgg.feeUsdt;
            feeUnknown = fillAgg.feeUnknown;
          } else {
            feeUnknown = true;
          }
        } else {
          feeUnknown = true;
        }
      }

      return {
        ok: true,
        exchangeOrderId,
        clientOrderId: String(data?.clientOrderId || input.clientOrderId),
        status,
        executedQty: execQty,
        avgPrice: avgPrice ?? (input.orderType === 'LIMIT' ? input.price || null : null),
        feeUsdt,
        feeUnknown,
        rawStatus: String(data?.status || ''),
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
        error: err?.message || 'رفض الأمر من Binance',
        errorCode: String(err?.code || ''),
      };
    }
  }

  async cancelOrder(
    creds: ExchangeCredentials,
    params: { symbol: string; exchangeOrderId?: string | null; clientOrderId?: string | null }
  ): Promise<{ ok: boolean; status: string; error?: string }> {
    try {
      const orderPath = this.marketType === 'futures' ? '/fapi/v1/order' : '/api/v3/order';
      const q: Record<string, string | number | boolean | undefined> = {
        symbol: this.formatSymbol(params.symbol),
      };
      if (params.exchangeOrderId) q.orderId = params.exchangeOrderId;
      else if (params.clientOrderId) q.origClientOrderId = params.clientOrderId;
      const data = await this.requestSigned(creds, 'DELETE', orderPath, q);
      return { ok: true, status: String(data?.status || 'CANCELED') };
    } catch (err: any) {
      return { ok: false, status: 'ERROR', error: err?.message || 'فشل إلغاء الأمر' };
    }
  }

  async getOrderStatus(
    creds: ExchangeCredentials,
    params: { symbol: string; exchangeOrderId?: string | null; clientOrderId?: string | null }
  ): Promise<ExchangeOrderSnapshot | null> {
    try {
      const orderPath = this.marketType === 'futures' ? '/fapi/v1/order' : '/api/v3/order';
      const q: Record<string, string | number | boolean | undefined> = {
        symbol: this.formatSymbol(params.symbol),
      };
      if (params.exchangeOrderId) q.orderId = params.exchangeOrderId;
      else if (params.clientOrderId) q.origClientOrderId = params.clientOrderId;
      const o = await this.requestSigned(creds, 'GET', orderPath, q);
      if (!o || (!o.orderId && !o.status)) return null;

      const executedQty = Number(o.executedQty || 0);
      const cumQuote = Number(o.cumQuote || o.cummulativeQuoteQty || 0);
      let avgPrice =
        Number(o.avgPrice || 0) > 0
          ? Number(o.avgPrice)
          : executedQty > 0 && cumQuote > 0
            ? cumQuote / executedQty
            : null;
      let feeUsdt = 0;
      let feeUnknown = false;

      if (executedQty > 0 && o.orderId != null) {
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
        status: mapBinanceOrderStatus(o.status),
        price: Number(o.price || 0) > 0 ? Number(o.price) : null,
        stopPrice: Number(o.stopPrice || 0) > 0 ? Number(o.stopPrice) : null,
        qty: Number(o.origQty || 0),
        executedQty,
        avgPrice,
        feeUsdt,
        feeUnknown,
        positionSide:
          this.marketType === 'futures' && o.positionSide
            ? (String(o.positionSide).toUpperCase() as 'LONG' | 'SHORT' | 'BOTH')
            : undefined,
        reduceOnly: this.marketType === 'futures' && typeof o.reduceOnly === 'boolean' ? o.reduceOnly : undefined,
        closePosition:
          this.marketType === 'futures' && typeof o.closePosition === 'boolean' ? o.closePosition : undefined,
        rawStatus: String(o.status || ''),
      };
    } catch {
      return null;
    }
  }
}
