import { NextRequest, NextResponse } from 'next/server';
import { adminService } from '@/backend/server/admin-service';
import { resolveAdminAccess } from '@/backend/server/auth-guard';
import { platformRepo } from '@/backend/server/platform-repo';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const admin = await resolveAdminAccess(req);
    if (!admin.ok) {
      return NextResponse.json({ ok: false, error: admin.error }, { status: admin.status });
    }
    const plans = await platformRepo.listPlans(false);
    return NextResponse.json({ ok: true, plans });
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
    const saved = await adminService.savePlan(admin.userId, body.plan || body);
    const plans = await platformRepo.listPlans(false);
    return NextResponse.json({ ok: true, plan: saved, plans });
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 400 });
  }
}
