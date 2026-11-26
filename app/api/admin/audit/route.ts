import { NextRequest, NextResponse } from 'next/server';
import { resolveAdminAccess } from '@/backend/server/auth-guard';
import { platformRepo } from '@/backend/server/platform-repo';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const admin = await resolveAdminAccess(req);
    if (!admin.ok) {
      return NextResponse.json({ ok: false, error: admin.error }, { status: admin.status });
    }
    const actorUserId = req.nextUrl.searchParams.get('userId') || undefined;
    const action = req.nextUrl.searchParams.get('action') || undefined;
    const logs = await platformRepo.listAuditLogs({ actorUserId, action, limit: 300 });
    return NextResponse.json({ ok: true, logs });
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}
