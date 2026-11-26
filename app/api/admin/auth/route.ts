import { NextRequest, NextResponse } from 'next/server';
import {
  ADMIN_COOKIE_NAME,
  changeAdminPasscode,
  checkAdminAuthRateLimit,
  claimFirstAdminPasscode,
  clearAdminAuthFailures,
  ensureAdminBootstrapToken,
  getAdminActorUserId,
  getRequestSourceHint,
  isAdminSetupRequired,
  isEnvAdminPasscodeActive,
  isSameOriginRequest,
  recordAdminAuthFailure,
  resolveAdminAccess,
  revokeSessionToken,
  signAdminToken,
  verifyAdminPasscode,
} from '@/backend/server/auth-guard';
import { platformRepo } from '@/backend/server/platform-repo';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const setupRequired = isAdminSetupRequired();
  if (setupRequired) {
    // Generate bootstrap secret on server only; NEVER return it in HTTP JSON
    ensureAdminBootstrapToken();
  }
  const envControlled = isEnvAdminPasscodeActive();
  const adminCheck = await resolveAdminAccess(req);
  return NextResponse.json({
    ok: true,
    setupRequired,
    envControlled,
    authenticated: adminCheck.ok,
    userId: adminCheck.ok ? adminCheck.userId : null,
  });
}

export async function POST(req: NextRequest) {
  try {
    if (!isSameOriginRequest(req)) {
      return NextResponse.json(
        { ok: false, error: 'طلب مرفوض (Origin mismatch)' },
        { status: 403 }
      );
    }

    let body: Record<string, any>;
    try {
      body = (await req.json()) || {};
    } catch {
      return NextResponse.json({ ok: false, error: 'صيغة JSON غير صالحة' }, { status: 400 });
    }
    const action = String(body.action || 'login');

    if (action === 'logout') {
      const adminHeader = req.headers.get('x-admin-token') || '';
      const authHeader = req.headers.get('authorization') || '';
      const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const cookieAdmin = req.cookies.get(ADMIN_COOKIE_NAME)?.value || '';
      for (const tok of [adminHeader, bearerToken, cookieAdmin]) {
        if (tok) revokeSessionToken(tok);
      }
      const res = NextResponse.json({ ok: true, authenticated: false });
      res.cookies.delete(ADMIN_COOKIE_NAME);
      return res;
    }

    if (action === 'change_passcode') {
      const admin = await resolveAdminAccess(req);
      if (!admin.ok) {
        return NextResponse.json({ ok: false, error: admin.error }, { status: admin.status });
      }
      const resChange = await changeAdminPasscode(
        admin.userId,
        String(body.currentPasscode || ''),
        String(body.newPasscode || '')
      );
      if (!resChange.ok) {
        return NextResponse.json({ ok: false, error: resChange.error }, { status: 400 });
      }
      const freshAdminToken = signAdminToken(admin.userId);
      const response = NextResponse.json({
        ok: true,
        message: 'تم تحديث كلمة مرور الإدارة بنجاح',
        adminToken: freshAdminToken,
      });
      response.cookies.set(ADMIN_COOKIE_NAME, freshAdminToken, {
        httpOnly: true,
        secure: true,
        sameSite: 'none',
        path: '/',
        maxAge: 60 * 60 * 12,
      });
      return response;
    }

    // Rate-limit claim_setup and login
    const rl = checkAdminAuthRateLimit(req);
    if (!rl.allowed) {
      return NextResponse.json(
        {
          ok: false,
          error: `تم تجاوز الحد الأقصى لمحاولات المصادقة — أعد المحاولة بعد ${rl.retryAfterSec || 60} ثانية`,
          retryAfterSec: rl.retryAfterSec,
        },
        {
          status: 429,
          headers: rl.retryAfterSec ? { 'Retry-After': String(rl.retryAfterSec) } : undefined,
        }
      );
    }

    const adminUserId = getAdminActorUserId();

    if (action === 'claim_setup') {
      const resClaim = await claimFirstAdminPasscode(
        adminUserId,
        String(body.passcode || ''),
        body.bootstrapToken != null ? String(body.bootstrapToken) : ''
      );
      if (!resClaim.ok) {
        const fail = recordAdminAuthFailure(req);
        if (fail.locked) {
          return NextResponse.json(
            { ok: false, error: `تم حظر المحاولات مؤقتاً لمدة ${fail.retryAfterSec} ثانية` },
            { status: 429, headers: fail.retryAfterSec ? { 'Retry-After': String(fail.retryAfterSec) } : undefined }
          );
        }
        return NextResponse.json({ ok: false, error: resClaim.error }, { status: resClaim.status || 400 });
      }
      clearAdminAuthFailures(req);
      const adminToken = signAdminToken(adminUserId);
      const response = NextResponse.json({ ok: true, authenticated: true, userId: adminUserId, adminToken });
      response.cookies.set(ADMIN_COOKIE_NAME, adminToken, {
        httpOnly: true,
        secure: true,
        sameSite: 'none',
        path: '/',
        maxAge: 60 * 60 * 12,
      });
      return response;
    }

    if (action === 'login') {
      const verified = await verifyAdminPasscode(adminUserId, String(body.passcode || ''));
      if (!verified.ok) {
        const fail = recordAdminAuthFailure(req);
        await platformRepo.appendAuditLog({
          actorUserId: adminUserId,
          actorRole: 'user',
          action: 'ADMIN_LOGIN_FAILED',
          targetType: 'admin_auth',
          outcome: 'DENIED',
          reason: verified.error || 'رمز إدارة غير صحيح',
          sourceHint: getRequestSourceHint(req),
        });
        if (fail.locked) {
          return NextResponse.json(
            { ok: false, error: `محاولات خاطئة متكررة — تم القفل المؤقت لمدة ${fail.retryAfterSec} ثانية` },
            { status: 429, headers: fail.retryAfterSec ? { 'Retry-After': String(fail.retryAfterSec) } : undefined }
          );
        }
        return NextResponse.json({ ok: false, error: verified.error }, { status: 401 });
      }
      clearAdminAuthFailures(req);
      const adminToken = signAdminToken(adminUserId);
      await platformRepo.appendAuditLog({
        actorUserId: adminUserId,
        actorRole: 'admin',
        action: 'ADMIN_LOGIN_SUCCESS',
        targetType: 'admin_auth',
        outcome: 'SUCCESS',
        reason: 'تسجيل دخول لوحة الإدارة',
        sourceHint: getRequestSourceHint(req),
      });
      const response = NextResponse.json({ ok: true, authenticated: true, userId: adminUserId, adminToken });
      response.cookies.set(ADMIN_COOKIE_NAME, adminToken, {
        httpOnly: true,
        secure: true,
        sameSite: 'none',
        path: '/',
        maxAge: 60 * 60 * 12,
      });
      return response;
    }

    return NextResponse.json({ ok: false, error: 'إجراء غير معروف' }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}
