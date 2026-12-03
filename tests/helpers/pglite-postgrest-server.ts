import fs from 'fs';
import http from 'http';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';

export interface PglitePostgrestHandle {
  db: PGlite;
  url: string;
  port: number;
  setOutage: (down: boolean, rpcFilter?: string[]) => void;
  resetTables: () => Promise<void>;
  close: () => Promise<void>;
}

const TABLE_PK: Record<string, string> = {
  cx_profiles: 'user_id',
  cx_subscription_plans: 'id',
  cx_activation_codes: 'id',
  cx_subscriptions: 'id',
  cx_activation_events: 'id',
  cx_exchange_connections: 'id',
  cx_live_settings: 'user_id',
  cx_live_account_snapshots: 'id',
  cx_live_positions: 'id',
  cx_live_orders: 'id',
  cx_payment_records: 'id',
  cx_audit_logs: 'id',
  cx_worker_locks: 'lock_key',
  cx_engine_state: 'user_id',
  cx_engine_logs: 'id',
  cx_wallets: 'user_id',
  cx_wallet_ledger: 'id',
  cx_paper_trades: 'id',
  cx_bot_settings: 'user_id',
  cx_notifications: 'id',
  cx_push_subscriptions: 'id',
  cx_signals: 'id',
  cx_signal_analytics: 'id',
  cx_strategy_weights: 'id',
};

function safeIdent(name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`Invalid SQL identifier: ${name}`);
  }
  return `"${name}"`;
}

function serializePgValue(v: any): any {
  if (v === undefined) return null;
  if (v !== null && typeof v === 'object' && !(v instanceof Date)) {
    return JSON.stringify(v);
  }
  return v;
}

export async function startPglitePostgrestServer(): Promise<PglitePostgrestHandle> {
  const db = new PGlite();
  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS UUID AS $$ SELECT NULL::uuid; $$ LANGUAGE SQL;
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
    END $$;
  `);

  const schemaSql = fs
    .readFileSync(path.join(process.cwd(), 'supabase', 'schema.sql'), 'utf8')
    .replace(/CREATE EXTENSION IF NOT EXISTS pgcrypto;\s*/i, '');
  await db.exec(schemaSql);

  let outageDown = false;
  let outageRpcs: Set<string> | null = null;

  const readBody = (req: http.IncomingMessage): Promise<string> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });

  const server = http.createServer(async (req, res) => {
    try {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = parsed.pathname;

      if (pathname.startsWith('/rest/v1/rpc/')) {
        const fnName = pathname.slice('/rest/v1/rpc/'.length);
        if (outageDown && (!outageRpcs || outageRpcs.has(fnName))) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'PostgreSQL connection dropped', code: '08006' }));
          return;
        }
        const raw = await readBody(req);
        const args = raw ? JSON.parse(raw) : {};
        if (fnName === 'cx_acquire_worker_lock') {
          const r = await db.query<{ res: any }>(
            'SELECT public.cx_acquire_worker_lock($1, $2, $3) AS res',
            [args.p_lock_key, args.p_owner_id, args.p_ttl_ms ?? 30000]
          );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(r.rows[0]?.res ?? null));
          return;
        }
        if (fnName === 'cx_renew_worker_lock') {
          const r = await db.query<{ res: boolean }>(
            'SELECT public.cx_renew_worker_lock($1, $2, $3, $4) AS res',
            [args.p_lock_key, args.p_owner_id, args.p_ttl_ms ?? 30000, args.p_fencing_token ?? null]
          );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(Boolean(r.rows[0]?.res)));
          return;
        }
        if (fnName === 'cx_release_worker_lock') {
          const r = await db.query<{ res: boolean }>(
            'SELECT public.cx_release_worker_lock($1, $2, $3) AS res',
            [args.p_lock_key, args.p_owner_id, args.p_fencing_token ?? null]
          );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(Boolean(r.rows[0]?.res)));
          return;
        }
        if (fnName === 'cx_verify_worker_lock') {
          const r = await db.query<{ res: boolean }>(
            'SELECT public.cx_verify_worker_lock($1, $2, $3) AS res',
            [args.p_lock_key, args.p_owner_id, args.p_fencing_token ?? null]
          );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(Boolean(r.rows[0]?.res)));
          return;
        }
        if (fnName === 'cx_apply_wallet_op') {
          const r = await db.query<{ res: any }>(
            'SELECT public.cx_apply_wallet_op($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) AS res',
            [
              args.p_user_id,
              args.p_idempotency_key,
              args.p_op_type,
              args.p_symbol ?? null,
              args.p_position_id ?? null,
              args.p_balance_delta,
              args.p_margin_delta,
              args.p_realized_delta,
              args.p_fee_delta,
              args.p_funding_delta,
              args.p_note ?? null,
            ]
          );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(r.rows[0]?.res ?? null));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'PGRST202', message: `Unknown RPC ${fnName}` }));
        return;
      }

      if (pathname.startsWith('/rest/v1/')) {
        if (outageDown && !outageRpcs) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'PostgreSQL connection dropped', code: '08006' }));
          return;
        }

        const table = pathname.slice('/rest/v1/'.length);
        const tableIdent = `public.${safeIdent(table)}`;
        const method = (req.method || 'GET').toUpperCase();
        const accept = String(req.headers['accept'] || '');
        const prefer = String(req.headers['prefer'] || '');
        const wantObject = accept.includes('application/vnd.pgrst.object+json');

        // Build simple WHERE clauses from PostgREST query params
        const whereParts: string[] = [];
        const params: any[] = [];
        let orderSql = '';
        let limitSql = '';

        for (const [k, v] of parsed.searchParams.entries()) {
          if (k === 'select' || k === 'on_conflict') continue;
          if (k === 'order') {
            const parts = v.split(',').map((item) => {
              const [col, dir] = item.split('.');
              return `${safeIdent(col)} ${dir === 'desc' ? 'DESC' : 'ASC'}`;
            });
            orderSql = ` ORDER BY ${parts.join(', ')}`;
            continue;
          }
          if (k === 'limit') {
            const n = Math.max(0, Math.min(1000, Math.round(Number(v) || 100)));
            limitSql = ` LIMIT ${n}`;
            continue;
          }
          if (v.startsWith('eq.')) {
            params.push(v.slice(3));
            whereParts.push(`${safeIdent(k)} = $${params.length}`);
          } else if (v.startsWith('neq.')) {
            params.push(v.slice(4));
            whereParts.push(`${safeIdent(k)} <> $${params.length}`);
          } else if (v.startsWith('gt.')) {
            params.push(v.slice(3));
            whereParts.push(`${safeIdent(k)} > $${params.length}`);
          } else if (v.startsWith('gte.')) {
            params.push(v.slice(4));
            whereParts.push(`${safeIdent(k)} >= $${params.length}`);
          } else if (v.startsWith('lt.')) {
            params.push(v.slice(3));
            whereParts.push(`${safeIdent(k)} < $${params.length}`);
          } else if (v.startsWith('lte.')) {
            params.push(v.slice(4));
            whereParts.push(`${safeIdent(k)} <= $${params.length}`);
          } else if (v === 'is.null') {
            whereParts.push(`${safeIdent(k)} IS NULL`);
          } else if (v.startsWith('in.(') && v.endsWith(')')) {
            const rawList = v.slice(4, -1);
            const items = rawList
              .split(',')
              .map((s) => s.trim().replace(/^"(.*)"$/, '$1'))
              .filter(Boolean);
            if (items.length > 0) {
              const placeholders = items.map((item) => {
                params.push(item);
                return `$${params.length}`;
              });
              whereParts.push(`${safeIdent(k)} IN (${placeholders.join(', ')})`);
            }
          }
        }
        const whereSql = whereParts.length > 0 ? ` WHERE ${whereParts.join(' AND ')}` : '';
        const rawSelect = (parsed.searchParams.get('select') || '*').trim();
        const selectSql =
          rawSelect === '*' || rawSelect === ''
            ? '*'
            : rawSelect
                .split(',')
                .map((c) => c.trim())
                .filter(Boolean)
                .map((c) => (c === '*' ? '*' : safeIdent(c)))
                .join(', ');

        if (method === 'HEAD') {
          const r = await db.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${tableIdent}${whereSql}`, params);
          const cnt = Number(r.rows[0]?.cnt || 0);
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-range': cnt === 0 ? '*/0' : `0-${cnt - 1}/${cnt}`,
          });
          res.end();
          return;
        }

        if (method === 'GET') {
          const r = await db.query(`SELECT ${selectSql} FROM ${tableIdent}${whereSql}${orderSql}${limitSql}`, params);
          if (wantObject) {
            if (r.rows.length === 0) {
              res.writeHead(406, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ code: 'PGRST116', message: '0 rows' }));
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(r.rows[0]));
            return;
          }
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-range': `0-${Math.max(0, r.rows.length - 1)}/${r.rows.length}`,
          });
          res.end(JSON.stringify(r.rows));
          return;
        }

        if (method === 'POST') {
          const raw = await readBody(req);
          const payload = raw ? JSON.parse(raw) : {};
          const rows = Array.isArray(payload) ? payload : [payload];
          const isUpsert = prefer.includes('resolution=merge-duplicates');
          const pkCol = parsed.searchParams.get('on_conflict') || TABLE_PK[table] || 'id';

          const inserted: any[] = [];
          for (const row of rows) {
            const cols = Object.keys(row).filter((k) => row[k] !== undefined);
            const colIdents = cols.map(safeIdent);
            const placeholders = cols.map((_, idx) => `$${idx + 1}`);
            const values = cols.map((c) => serializePgValue(row[c]));
            let sql = `INSERT INTO ${tableIdent} (${colIdents.join(', ')}) VALUES (${placeholders.join(', ')})`;
            if (isUpsert) {
              const updates = cols
                .filter((c) => c !== pkCol)
                .map((c) => `${safeIdent(c)} = EXCLUDED.${safeIdent(c)}`);
              if (updates.length > 0) {
                sql += ` ON CONFLICT (${safeIdent(pkCol)}) DO UPDATE SET ${updates.join(', ')}`;
              } else {
                sql += ` ON CONFLICT (${safeIdent(pkCol)}) DO NOTHING`;
              }
            }
            sql += ' RETURNING *';
            const r = await db.query(sql, values);
            if (r.rows[0]) inserted.push(r.rows[0]);
          }

          if (prefer.includes('return=representation')) {
            res.writeHead(201, { 'content-type': 'application/json' });
            res.end(JSON.stringify(wantObject ? inserted[0] ?? null : inserted));
          } else {
            res.writeHead(201, { 'content-type': 'application/json' });
            res.end();
          }
          return;
        }

        if (method === 'PATCH') {
          const raw = await readBody(req);
          const payload = raw ? JSON.parse(raw) : {};
          const cols = Object.keys(payload).filter((k) => payload[k] !== undefined);
          const setParts: string[] = [];
          const patchParams: any[] = [];
          for (const col of cols) {
            patchParams.push(serializePgValue(payload[col]));
            setParts.push(`${safeIdent(col)} = $${patchParams.length}`);
          }
          const shiftedWhere = whereParts.map((w) =>
            w.replace(/\$(\d+)/g, (_, num) => `$${patchParams.length + Number(num)}`)
          );
          const allParams = [...patchParams, ...params];
          const sql = `UPDATE ${tableIdent} SET ${setParts.join(', ')}${
            shiftedWhere.length ? ` WHERE ${shiftedWhere.join(' AND ')}` : ''
          } RETURNING *`;
          const r = await db.query(sql, allParams);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(prefer.includes('return=representation') ? r.rows : []));
          return;
        }

        if (method === 'DELETE') {
          const sql = `DELETE FROM ${tableIdent}${whereSql} RETURNING *`;
          const r = await db.query(sql, params);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(prefer.includes('return=representation') ? r.rows : []));
          return;
        }
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Not found' }));
    } catch (err: any) {
      const code = String(err?.code || 'XX000');
      const status = code === '23505' ? 409 : 400;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code, message: String(err?.message || err) }));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const url = `http://127.0.0.1:${addr.port}`;

  return {
    db,
    url,
    port: addr.port,
    setOutage: (down: boolean, rpcFilter?: string[]) => {
      outageDown = down;
      outageRpcs = down && rpcFilter && rpcFilter.length > 0 ? new Set(rpcFilter) : null;
    },
    resetTables: async () => {
      await db.exec(`
        TRUNCATE TABLE
          public.cx_worker_locks,
          public.cx_live_orders,
          public.cx_live_positions,
          public.cx_live_account_snapshots,
          public.cx_live_settings,
          public.cx_exchange_connections,
          public.cx_subscriptions,
          public.cx_activation_codes,
          public.cx_activation_events,
          public.cx_profiles,
          public.cx_audit_logs,
          public.cx_engine_logs,
          public.cx_engine_state
        CASCADE;
      `);
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close().catch(() => undefined);
    },
  };
}
