import { NextRequest, NextResponse } from 'next/server';
import { adminService } from '@/backend/server/admin-service';
import { resolveAdminAccess } from '@/backend/server/auth-guard';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const admin = await resolveAdminAccess(req);
    if (!admin.ok) {
      return NextResponse.json({ ok: false, error: admin.error }, { status: admin.status });
    }
    const detailUserId = req.nextUrl.searchParams.get('userId');
    if (detailUserId) {
      const details = await adminService.getUserDeepDetails(detailUserId);
      return NextResponse.json({ ok: true, details });
    }
    const users = await adminService.listUsersDetailed();
    return NextResponse.json({ ok: true, users });
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const admin = await resolveAdminAccess(req);
  if (!admin.ok) {
    return NextResponse.json({ ok: false, error: admin.error }, { status: admin.status });
  }
  try {
    let body: Record<string, any>;
    try {
      body = (await req.json()) || {};
    } catch {
      return NextResponse.json({ ok: false, error: 'Invalid JSON payload' }, { status: 400 });
    }
    // Explicitly block any attempt to modify user live exchange balances from admin panel
    if (body.balance !== undefined || body.totalBalanceUsdt !== undefined || body.action === 'edit_live_balance') {
      return NextResponse.json(
        { ok: false, error: 'Forbidden: User live exchange balances are strictly read-only from the exchange.' },
        { status: 403 }
      );
    }
    const res = await adminService.manageUserAccount({
      actorUserId: admin.userId,
      targetUserId: String(body.targetUserId || ''),
      action: body.action,
      days: body.days != null ? Number(body.days) : undefined,
      planId: body.planId ? String(body.planId) : undefined,
      reason: body.reason ? String(body.reason) : undefined,
    });
    const users = await adminService.listUsersDetailed();
    return NextResponse.json({ ...res, users }, { status: res.ok ? 200 : 400 });
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}
