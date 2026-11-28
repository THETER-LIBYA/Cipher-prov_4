import { NextRequest, NextResponse } from 'next/server';
import type { ExchangeId, ExchangeMarketType } from '@/shared/cx-engine/types';
import { resolveAuthenticatedUser } from '@/backend/server/auth-guard';
import { liveEngine } from '@/backend/server/live-engine';
import { platformRepo } from '@/backend/server/platform-repo';
import { getUserAccessState } from '@/backend/server/subscription-service';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const auth = await resolveAuthenticatedUser(req, req.nextUrl.searchParams.get('userId'));
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 401 });
    }
    const [access, connections, liveSettings] = await Promise.all([
      getUserAccessState(auth.userId),
      platformRepo.listPublicConnections(auth.userId),
      platformRepo.getLiveSettings(auth.userId),
    ]);
    return NextResponse.json({
      ok: true,
      connections,
      allowedExchanges: access.capabilities.allowedExchanges,
      allowLive: access.capabilities.allowLive,
      activeConnectionId: liveSettings.activeConnectionId,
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
      return NextResponse.json({ ok: false, error: 'صيغة JSON غير صالحة' }, { status: 400 });
    }
    const auth = await resolveAuthenticatedUser(req, body.userId);
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 401 });
    }
    const userId = auth.userId;
    const action = String(body.action || '');

    if (action === 'test_connection' || action === 'save_connection') {
      const apiKey = String(body.apiKey || '').trim();
      const apiSecret = String(body.apiSecret || '').trim();
      if (apiKey.length < 10 || apiSecret.length < 10) {
        return NextResponse.json(
          { ok: false, error: 'صيغة API Key أو Secret Key غير مكتملة' },
          { status: 400 }
        );
      }
      const exchange: ExchangeId = body.exchange === 'mexc' ? 'mexc' : 'binance';
      const marketType: ExchangeMarketType = body.marketType === 'spot' ? 'spot' : 'futures';
      const isTestnet = Boolean(body.isTestnet);
      if (exchange === 'mexc' && isTestnet) {
        return NextResponse.json(
          {
            ok: false,
            error: 'منصة MEXC لا تدعم بيئة Testnet — استخدم مفاتيح MEXC Mainnet أو اختر Binance Testnet للتجربة الحية',
          },
          { status: 400 }
        );
      }
      const result = await liveEngine.connectAndSaveExchange({
        userId,
        exchange,
        marketType,
        isTestnet,
        label: body.label ? String(body.label) : undefined,
        apiKey,
        apiSecret,
        testOnly: action === 'test_connection',
        saveOnSuccess: action === 'save_connection',
      });
      const connections = await platformRepo.listPublicConnections(userId);
      return NextResponse.json(
        { ...result, connections },
        { status: result.ok || action === 'test_connection' ? 200 : 400 }
      );
    }

    if (action === 'retest_connection') {
      const connectionId = String(body.connectionId || '');
      const result = await liveEngine.retestConnection(userId, connectionId);
      const connections = await platformRepo.listPublicConnections(userId);
      return NextResponse.json({ ...result, connections }, { status: result.ok ? 200 : 400 });
    }

    if (action === 'disconnect') {
      const connectionId = String(body.connectionId || '');
      const result = await liveEngine.disconnectExchange(userId, connectionId);
      const connections = await platformRepo.listPublicConnections(userId);
      return NextResponse.json({ ...result, connections });
    }

    return NextResponse.json({ ok: false, error: 'عملية غير مدعومة' }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}
