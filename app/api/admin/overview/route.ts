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
    const overview = await adminService.getDashboardOverview();
    return NextResponse.json({ ok: true, ...overview });
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}
