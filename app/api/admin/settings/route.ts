import { NextRequest, NextResponse } from 'next/server';
import { adminService } from '@/backend/server/admin-service';
import { isSameOriginRequest, resolveAdminAccess } from '@/backend/server/auth-guard';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const admin = await resolveAdminAccess(req);
    if (!admin.ok) {
      return NextResponse.json({ ok: false, error: admin.error }, { status: admin.status });
    }
    const telegramActivation = await adminService.getTelegramActivationSettings();
    return NextResponse.json({ ok: true, telegramActivation });
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    if (!isSameOriginRequest(req)) {
      return NextResponse.json({ ok: false, error: 'Forbidden: Origin mismatch' }, { status: 403 });
    }
    const admin = await resolveAdminAccess(req);
    if (!admin.ok) {
      return NextResponse.json({ ok: false, error: admin.error }, { status: admin.status });
    }
    let body: Record<string, any>;
    try {
      body = (await req.json()) || {};
    } catch {
      return NextResponse.json({ ok: false, error: 'Invalid JSON body' }, { status: 400 });
    }
    const patch = body.telegramActivation && typeof body.telegramActivation === 'object'
      ? body.telegramActivation
      : body;
    const telegramActivation = await adminService.updateTelegramActivationSettings(admin.userId, {
      enabled: Boolean(patch.enabled),
      botUsername: typeof patch.botUsername === 'string' ? patch.botUsername : '',
      botUrl: typeof patch.botUrl === 'string' ? patch.botUrl : '',
      startParam: typeof patch.startParam === 'string' ? patch.startParam : '',
      buttonLabelEn: typeof patch.buttonLabelEn === 'string' ? patch.buttonLabelEn : undefined,
      buttonLabelAr: typeof patch.buttonLabelAr === 'string' ? patch.buttonLabelAr : undefined,
      helperTextEn: typeof patch.helperTextEn === 'string' ? patch.helperTextEn : undefined,
      helperTextAr: typeof patch.helperTextAr === 'string' ? patch.helperTextAr : undefined,
      supportHandle: typeof patch.supportHandle === 'string' ? patch.supportHandle : '',
    });
    return NextResponse.json({ ok: true, telegramActivation });
  } catch (err: any) {
    const msg = String(err?.message || err);
    return NextResponse.json({ ok: false, error: msg }, { status: 400 });
  }
}
