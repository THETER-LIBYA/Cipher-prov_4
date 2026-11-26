import { NextRequest, NextResponse } from 'next/server';
import { resolveAuthenticatedUser } from '@/backend/server/auth-guard';
import { getBackgroundEngine } from '@/backend/server/background-engine';
import { binanceServer } from '@/backend/server/binance-client';
import { repo } from '@/backend/server/repository';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const auth = await resolveAuthenticatedUser(req, req.nextUrl.searchParams.get('userId'));
    if (!auth.ok) {
      return NextResponse.json({
        ok: true,
        status: 'ok',
        serverTime: Date.now(),
      });
    }
    const userId = auth.userId;
    const engine = getBackgroundEngine();
    const [supabase, workerState] = await Promise.all([
      repo.inspectSupabase(),
      repo.getEngineState(userId),
    ]);
    return NextResponse.json({
      ok: true,
      serverTime: Date.now(),
      binanceTime: binanceServer.now(),
      engine: engine.status,
      workerState,
      supabase,
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: String(err?.message || err) },
      { status: 500 }
    );
  }
}
