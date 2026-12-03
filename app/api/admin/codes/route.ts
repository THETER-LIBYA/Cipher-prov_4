import { NextRequest, NextResponse } from 'next/server';
import { adminService } from '@/backend/server/admin-service';
import { resolveAdminAccess } from '@/backend/server/auth-guard';
import { platformRepo } from '@/backend/server/platform-repo';
import { generateActivationCodesBatch } from '@/backend/server/subscription-service';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const admin = await resolveAdminAccess(req);
    if (!admin.ok) {
      return NextResponse.json({ ok: false, error: admin.error }, { status: admin.status });
    }
    const codes = await platformRepo.listCodes(500);
    return NextResponse.json({ ok: true, codes });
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
    const action = String(body.action || 'generate_batch');

    if (action === 'generate_batch') {
      const batch = await generateActivationCodesBatch({
        actorUserId: admin.userId,
        planId: String(body.planId || ''),
        tierType: body.tierType || 'paid',
        durationDays: Number(body.durationDays || 30),
        count: Number(body.count || 1),
        maxUses: Number(body.maxUses || 1),
        maxDevices: Number(body.maxDevices || 2),
        allowReactivation: Boolean(body.allowReactivation),
        boundUserId: body.boundUserId ? String(body.boundUserId) : null,
        expiresAt: body.expiresAt ? String(body.expiresAt) : null,
        notes: body.notes ? String(body.notes) : null,
        prefix: body.prefix ? String(body.prefix) : 'CXP',
      });
      if (!batch.ok) {
        return NextResponse.json({ ok: false, error: batch.error }, { status: 400 });
      }
      const codes = await platformRepo.listCodes(500);
      // Raw codes are returned ONCE at creation time and are never stored in plaintext!
      return NextResponse.json({
        ok: true,
        generated: batch.created.map((x) => ({
          id: x.record.id,
          rawCode: x.rawCode,
          codePrefix: x.record.codePrefix,
          planCode: x.record.planCode,
          tierType: x.record.tierType,
          durationDays: x.record.durationDays,
          maxUses: x.record.maxUses,
          maxDevices: x.record.maxDevices,
        })),
        codes,
      });
    }

    const res = await adminService.manageCode({
      actorUserId: admin.userId,
      codeId: String(body.codeId || ''),
      action: action as any,
      extraDays: body.extraDays != null ? Number(body.extraDays) : undefined,
    });
    const codes = await platformRepo.listCodes(500);
    const regenerated = (res as any).regenerated;
    return NextResponse.json(
      {
        ...res,
        rawCode: regenerated?.rawCode,
        code: regenerated?.record || (res as any).code,
        codes,
      },
      { status: res.ok ? 200 : 400 }
    );
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}
