import { NextRequest, NextResponse } from 'next/server';
import {
  buildSessionCookieOptions,
  checkSessionIssueRateLimit,
  generateNewUserId,
  isSameOriginRequest,
  resolveAuthenticatedUser,
  SESSION_COOKIE_NAME,
  signSessionToken,
} from '@/backend/server/auth-guard';
import { buildPublicTelegramActivation, platformRepo } from '@/backend/server/platform-repo';
import { activateCodeForUser, getUserAccessState } from '@/backend/server/subscription-service';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    if (req.nextUrl.searchParams.get('public') === '1') {
      const tgCfg = await platformRepo.getTelegramActivationConfig();
      return NextResponse.json({
        ok: true,
        telegramActivation: buildPublicTelegramActivation(tgCfg),
      });
    }
    const auth = await resolveAuthenticatedUser(req, req.nextUrl.searchParams.get('userId'));
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 401 });
    }
    const userId = auth.userId;
    const deviceId = req.nextUrl.searchParams.get('deviceId') || undefined;
    const [access, plans, events, tgCfg] = await Promise.all([
      getUserAccessState(userId, { deviceId }),
      platformRepo.listPlans(true),
      platformRepo.listActivationEvents(userId, 20),
      platformRepo.getTelegramActivationConfig(),
    ]);
    return NextResponse.json({
      ok: true,
      access,
      plans,
      events,
      telegramActivation: buildPublicTelegramActivation(tgCfg),
    });
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    if (!isSameOriginRequest(req)) {
      return NextResponse.json(
        { ok: false, error: 'Forbidden: Request Origin does not match server host' },
        { status: 403 }
      );
    }

    let body: Record<string, any>;
    try {
      body = (await req.json()) || {};
    } catch {
      return NextResponse.json({ ok: false, error: 'Invalid JSON payload' }, { status: 400 });
    }
    const hasCookieOrBearer =
      Boolean(req.cookies.get(SESSION_COOKIE_NAME)?.value) ||
      Boolean(req.headers.get('authorization'));

    let userId: string;
    if (hasCookieOrBearer) {
      const auth = await resolveAuthenticatedUser(req, body.userId);
      if (!auth.ok) {
        return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 401 });
      }
      userId = auth.userId;
    } else {
      const rl = checkSessionIssueRateLimit(req);
      if (!rl.allowed) {
        return NextResponse.json(
          { ok: false, error: `Rate limit exceeded — try again in ${rl.retryAfterSec}s` },
          { status: 429, headers: rl.retryAfterSec ? { 'Retry-After': String(rl.retryAfterSec) } : undefined }
        );
      }
      userId = generateNewUserId();
    }

    const res = await activateCodeForUser({
      userId,
      rawCode: String(body.code || ''),
      deviceId: body.deviceId ? String(body.deviceId) : undefined,
      email: body.email ? String(body.email) : undefined,
      displayName: body.displayName ? String(body.displayName) : undefined,
    });

    if (!res.ok) {
      return NextResponse.json({ ok: false, error: res.error }, { status: 400 });
    }

    const token = signSessionToken(userId, undefined, { role: res.access?.profile.role });
    const response = NextResponse.json({
      ok: true,
      userId,
      access: res.access,
      subscription: res.subscription,
    });
    response.cookies.set(SESSION_COOKIE_NAME, token, buildSessionCookieOptions(req, 60 * 60 * 24 * 30));
    return response;
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}
