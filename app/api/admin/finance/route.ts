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
    const payments = await platformRepo.listPayments(undefined, 300);
    const overview = await adminService.getDashboardOverview();
    return NextResponse.json({
      ok: true,
      payments,
      summary: {
        revenueTodayUsd: overview.kpis.revenueTodayUsd,
        revenueMonthUsd: overview.kpis.revenueMonthUsd,
        revenueAllTimeUsd: overview.kpis.revenueAllTimeUsd,
        refundedUsd: overview.kpis.refundedUsd,
        freePromoCodesCount: overview.kpis.freePromoCodesCount,
      },
    });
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
    const rec = await adminService.recordManualPayment({
      actorUserId: admin.userId,
      userId: String(body.userId || ''),
      planId: body.planId ? String(body.planId) : null,
      amountUsd: Number(body.amountUsd || 0),
      paymentType: body.paymentType || 'Paid',
      paymentSource: String(body.paymentSource || 'manual_admin'),
      transactionRef: body.transactionRef ? String(body.transactionRef) : null,
      notes: body.notes ? String(body.notes) : null,
    });
    const payments = await platformRepo.listPayments(undefined, 300);
    return NextResponse.json({ ok: true, payment: rec, payments });
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 400 });
  }
}
