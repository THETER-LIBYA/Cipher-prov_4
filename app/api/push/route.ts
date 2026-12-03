import { NextRequest, NextResponse } from 'next/server';
import { resolveAuthenticatedUser } from '@/backend/server/auth-guard';
import { getVapidKeys, getVapidStatus } from '@/backend/server/push-service';
import { repo } from '@/backend/server/repository';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const keys = getVapidKeys();
    const status = getVapidStatus();
    return NextResponse.json({
      ok: true,
      publicKey: keys.publicKey,
      persistentEnv: status.persistentEnv,
      keyPairMismatch: status.keyPairMismatch,
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: String(err?.message || err) },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    let body: Record<string, any>;
    try {
      body = (await req.json()) || {};
    } catch {
      return NextResponse.json({ ok: false, error: 'Invalid JSON payload' }, { status: 400 });
    }
    const auth = await resolveAuthenticatedUser(req, body.userId);
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 403 });
    }
    const sub = body.subscription;
    if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
      return NextResponse.json({ ok: false, error: 'Incomplete Web Push subscription payload' }, { status: 400 });
    }
    if (
      typeof body.previousEndpoint === 'string' &&
      body.previousEndpoint.trim() &&
      body.previousEndpoint.trim() !== sub.endpoint
    ) {
      await repo.removePushSubscription(body.previousEndpoint.trim(), auth.userId).catch(() => undefined);
    }
    await repo.savePushSubscription({
      userId: auth.userId,
      endpoint: sub.endpoint,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
      createdAt: new Date().toISOString(),
    });
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: String(err?.message || err) },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  try {
    let body: Record<string, any>;
    try {
      body = (await req.json()) || {};
    } catch {
      return NextResponse.json({ ok: false, error: 'Invalid JSON payload' }, { status: 400 });
    }
    const auth = await resolveAuthenticatedUser(req, body.userId);
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 403 });
    }
    if (body.endpoint) {
      await repo.removePushSubscription(String(body.endpoint), auth.userId);
    }
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: String(err?.message || err) },
      { status: 500 }
    );
  }
}
