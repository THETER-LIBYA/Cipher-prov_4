import fs from 'fs';
import path from 'path';
import { NextRequest, NextResponse } from 'next/server';
import { resolveAuthenticatedUser } from '@/backend/server/auth-guard';
import { getVapidStatus } from '@/backend/server/push-service';
import { repo } from '@/backend/server/repository';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const auth = await resolveAuthenticatedUser(req);
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 401 });
    }
    const status = await repo.inspectSupabase();
    const vapid = getVapidStatus();
    let schemaSql = '';
    try {
      schemaSql = fs.readFileSync(path.join(process.cwd(), 'supabase', 'schema.sql'), 'utf8');
    } catch {
      schemaSql = '';
    }
    return NextResponse.json({ ok: true, status, vapid, schemaSql });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: String(err?.message || err) },
      { status: 500 }
    );
  }
}
