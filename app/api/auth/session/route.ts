import { NextRequest, NextResponse } from 'next/server';
import {
  generateNewUserId,
  resolveAuthenticatedUser,
  SESSION_COOKIE_NAME,
  signSessionToken,
} from '@/backend/server/auth-guard';
import { platformRepo } from '@/backend/server/platform-repo';
import { DEFAULT_USER_ID } from '@/backend/server/repository';
import { getUserAccessState } from '@/backend/server/subscription-service';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const hasCookieOrBearer =
    Boolean(req.cookies.get(SESSION_COOKIE_NAME)?.value) ||
    Boolean(req.headers.get('authorization'));
  const shouldIssueTenant = req.nextUrl.searchParams.get('issue') === '1' && !hasCookieOrBearer;

  let userId = DEFAULT_USER_ID;
  let authenticatedVia: string = 'default-owner';

  if (shouldIssueTenant) {
    userId = generateNewUserId();
    authenticatedVia = 'signed-session';
  } else {
    const auth = await resolveAuthenticatedUser(req);
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 401 });
    }
    userId = auth.userId || DEFAULT_USER_ID;
    authenticatedVia = auth.authenticatedVia;
  }

  const deviceId = req.nextUrl.searchParams.get('deviceId') || undefined;
  const [access, liveSettings] = await Promise.all([
    getUserAccessState(userId, { deviceId }),
    platformRepo.getLiveSettings(userId),
  ]);

  const token = signSessionToken(userId, undefined, { role: access.profile.role });
  const res = NextResponse.json({
    ok: true,
    userId,
    authenticatedVia,
    access,
    tradingMode: liveSettings.tradingMode,
    liveEmergencyStopped: liveSettings.liveEmergencyStopped,
  });
  res.cookies.set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'none',
    path: '/',
    maxAge: 60 * 60 * 24 * 30,
  });
  return res;
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const auth = await resolveAuthenticatedUser(req);
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 401 });
    }

    const userId = auth.userId || DEFAULT_USER_ID;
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
    res.cookies.set(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: '/',
      maxAge: 60 * 60 * 24 * 30,
    });
    return res;
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}
