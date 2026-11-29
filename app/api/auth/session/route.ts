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
import { getUserAccessState } from '@/backend/server/subscription-service';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const hasCookieOrBearer =
      Boolean(req.cookies.get(SESSION_COOKIE_NAME)?.value) ||
      Boolean(req.headers.get('authorization'));
    const shouldIssueTenant = req.nextUrl.searchParams.get('issue') === '1' && !hasCookieOrBearer;

    let userId = '';
    let authenticatedVia: string = 'signed-session';

    if (shouldIssueTenant) {
      if (!isSameOriginRequest(req)) {
        return NextResponse.json(
          { ok: false, error: 'Forbidden: Request Origin does not match server host' },
          { status: 403 }
        );
      }
      const rl = checkSessionIssueRateLimit(req);
      if (!rl.allowed) {
        return NextResponse.json(
          { ok: false, error: `Session rate limit exceeded — retry in ${rl.retryAfterSec}s` },
          { status: 429, headers: rl.retryAfterSec ? { 'Retry-After': String(rl.retryAfterSec) } : undefined }
        );
      }
      userId = generateNewUserId();
      authenticatedVia = 'signed-session';
    } else {
      const auth = await resolveAuthenticatedUser(req);
      if (!auth.ok || !auth.userId) {
        return NextResponse.json({ ok: false, error: auth.error || 'Authentication required' }, { status: auth.status || 401 });
      }
      userId = auth.userId;
      authenticatedVia = auth.authenticatedVia;
    }

    const deviceId = req.nextUrl.searchParams.get('deviceId') || undefined;
    const [access, liveSettings, tgCfg] = await Promise.all([
      getUserAccessState(userId, { deviceId }),
      platformRepo.getLiveSettings(userId),
      platformRepo.getTelegramActivationConfig(),
    ]);

    const token = signSessionToken(userId, undefined, { role: access.profile.role });
    const res = NextResponse.json({
      ok: true,
      userId,
      authenticatedVia,
      access,
      tradingMode: liveSettings.tradingMode,
      liveEmergencyStopped: liveSettings.liveEmergencyStopped,
      telegramActivation: buildPublicTelegramActivation(tgCfg),
    });
    res.cookies.set(SESSION_COOKIE_NAME, token, buildSessionCookieOptions(req, 60 * 60 * 24 * 30));
    return res;
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: String(err?.message || err || 'SESSION_INTERNAL_ERROR') },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const auth = await resolveAuthenticatedUser(req);
    if (!auth.ok || !auth.userId) {
      return NextResponse.json({ ok: false, error: auth.error || 'Authentication required' }, { status: auth.status || 401 });
    }

    const userId = auth.userId;
    const access = await getUserAccessState(userId, {
      email: typeof body.email === 'string' ? body.email.trim() : undefined,
      displayName: typeof body.displayName === 'string' ? body.displayName.trim() : undefined,
      deviceId: typeof body.deviceId === 'string' ? body.deviceId.trim() : undefined,
    });

    if (typeof body.email === 'string' || typeof body.displayName === 'string') {
      if (typeof body.email === 'string') access.profile.email = body.email.trim() || null;
      if (typeof body.displayName === 'string') access.profile.displayName = body.displayName.trim() || null;
      await platformRepo.saveProfile(access.profile);
    }

    const token = signSessionToken(userId, undefined, { role: access.profile.role });
    const res = NextResponse.json({ ok: true, userId, access });
    res.cookies.set(SESSION_COOKIE_NAME, token, buildSessionCookieOptions(req, 60 * 60 * 24 * 30));
    return res;
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}
