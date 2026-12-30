// A local stand-in for the business cloud over HTTP: sign-in, database functions and tables (the parts of
// PostgREST this app uses), answered by the real SQL in tests/helpers/cloudDb.ts. Registers, the online monitor
// and the storefront talk to it unchanged through SUPABASE_URL / VITE_SUPABASE_URL. Tests and demos only.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createCloudDb, type CloudDb, type Who } from './cloudDb.js';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const ident = (s: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw Object.assign(new Error(`bad identifier ${s}`), { code: 'PGRST100', status: 400 });
  return `"${s}"`;
};
/** PostgREST answers at most this many rows per request (the project's default). */
export const MAX_ROWS = 1000;

export interface CloudServer {
  url: string;
  cloud: CloudDb;
  /** Creates a business that can sign in; answers its id. */
  addBusiness: (name: string, email: string, password: string, extra?: { id?: string }) => Promise<string>;
  /** false = every request fails, like a lost connection. */
  online: boolean;
  log: string[];
  /** After running SQL that adds columns or tables: the API sees them, as Supabase's does. */
  reloadSchema: () => void;
  close: () => Promise<void>;
}

const splitTop = (s: string): string[] => {
  const out: string[] = [];
  let depth = 0, cur = '';
  for (const c of s) {
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ',' && !depth) { out.push(cur); cur = ''; } else cur += c;
  }
  if (cur) out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
};

export async function startCloudServer(opts: { port?: number; upTo?: string } = {}): Promise<CloudServer> {
  const cloud = await createCloudDb({ upTo: opts.upTo });
  const accounts = new Map<string, { id: string; password: string }>();
  const refresh = new Map<string, { email: string; session: string }>();
  const columns = new Map<string, Map<string, string>>();
  const tableColumns = async (t: string) => {
    if (!columns.has(t)) {
      const rows = await cloud.q(`select column_name c, udt_name u from information_schema.columns where table_schema='public' and table_name=$1`, [t]);
      columns.set(t, new Map(rows.map((r: any) => [r.c, r.u])));
    }
    const cols = columns.get(t)!;
    if (!cols.size) { columns.delete(t); throw Object.assign(new Error(`Could not find the table 'public.${t}' in the schema cache`), { code: 'PGRST205', status: 404 }); }
    return cols;
  };

  const session = (email: string, sid: string) => {
    const acc = accounts.get(email)!;
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const user = { id: acc.id, email, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() };
    const access_token = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: acc.id, email, role: 'authenticated', session_id: sid, exp, amr: [{ method: 'password' }] })}.${b64('local')}`;
    const refresh_token = randomUUID();
    refresh.set(refresh_token, { email, session: sid });
    return { access_token, refresh_token, token_type: 'bearer', expires_in: 3600, expires_at: exp, user };
  };
  const whoIs = (req: http.IncomingMessage): Who | null => {
    const token = String(req.headers.authorization || '').replace(/^Bearer /, '').split('.')[1];
    if (!token) return null;
    try {
      const p = JSON.parse(Buffer.from(token, 'base64url').toString());
      return p.role === 'authenticated' && p.sub ? { uid: p.sub, session: p.session_id } : null;
    } catch { return null; }
  };

  // --- tables ---
  const condition = (qualified: string, expr: string, params: any[]): string => {
    let not = '';
    let e = expr;
    if (e.startsWith('not.')) { not = 'not '; e = e.slice(4); }
    const i = e.indexOf('.');
    const op = e.slice(0, i), raw = e.slice(i + 1);
    const ops: Record<string, string> = { eq: '=', gt: '>', gte: '>=', lt: '<', lte: '<=', neq: '<>' };
    if (op === 'is') return `${not}${qualified} is ${raw === 'null' ? 'null' : raw === 'true' ? 'true' : 'false'}`;
    if (op === 'in') {
      const list = raw.replace(/^\(|\)$/g, '').match(/"(?:[^"\\]|\\.)*"|[^,]+/g) || [];
      params.push(list.map((v) => v.replace(/^"|"$/g, '').replace(/\\(.)/g, '$1')));
      return `${not}(${qualified}::text = any($${params.length}::text[]))`;
    }
    if (!ops[op]) throw Object.assign(new Error(`operator ${op}`), { code: 'PGRST100', status: 400 });
    params.push(raw);
    return `${not}${qualified} ${ops[op]} $${params.length}`;
  };
  const orExpr = (alias: string, s: string, params: any[]): string => {
    const parts = splitTop(s.replace(/^\(|\)$/g, ''));
    return '(' + parts.map((p) => {
      if (p.startsWith('and(')) return '(' + splitTop(p.slice(4, -1)).map((x) => orExpr(alias, `(${x})`, params)).join(' and ') + ')';
      const i = p.indexOf('.');
      return condition(`${alias}.${ident(p.slice(0, i))}`, p.slice(i + 1), params);
    }).join(' or ') + ')';
  };
  const PARENT: Record<string, string> = { transactions: 'transaction_id', products: 'product_id', users: 'user_id', stakeholders: 'stakeholder_id' };

  async function table(req: http.IncomingMessage, url: URL, name: string, body: any): Promise<{ status: number; value: any }> {
    const who = whoIs(req);
    const cols = await tableColumns(name);
    const params: any[] = [];
    const where: string[] = [];
    let joins = '';
    const select = url.searchParams.get('select') || '*';
    const outputs: string[] = [];
    for (const s of req.method === 'GET' ? splitTop(select.replace(/\s+/g, '')) : []) {
      const m = /^(\w+)(!inner)?\((.*)\)$/.exec(s);
      if (s === '*') outputs.push('to_jsonb(x)');
      else if (!m) {
        if (!cols.has(s)) throw Object.assign(new Error(`column ${name}.${s} does not exist`), { code: '42703', status: 400 });
        outputs.push(`jsonb_build_object('${s}', x.${ident(s)})`);
      } else {
        const child = PARENT[m[1]] && cols.has(PARENT[m[1]]);
        const fields = m[3].split(',').map((f) => `'${f}', e.${ident(f)}`).join(',');
        if (child) {
          if (m[2]) joins += ` join public.${ident(m[1])} ${m[1]} on ${m[1]}.global_id = x.${PARENT[m[1]]}`;
          outputs.push(`jsonb_build_object('${m[1]}', (select jsonb_build_object(${fields}) from public.${ident(m[1])} e where e.global_id = x.${PARENT[m[1]]}))`);
        } else outputs.push(`jsonb_build_object('${m[1]}', coalesce((select jsonb_agg(jsonb_build_object(${fields})) from public.${ident(m[1])} e where e.${ident(name.replace(/s$/, '') + '_id')} = x.global_id), '[]'))`);
      }
    }
    for (const [k, v] of url.searchParams) {
      if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(k)) continue;
      if (k === 'or') { where.push(orExpr('x', v, params)); continue; }
      const dot = k.split('.');
      where.push(condition(dot.length > 1 ? `${ident(dot[0])}.${ident(dot[1])}` : `x.${ident(k)}`, v, params));
    }
    const cond = where.length ? ` where ${where.join(' and ')}` : '';
    if (req.method === 'GET') {
      const order = (url.searchParams.get('order') || '').split(',').filter(Boolean)
        .map((o) => { const [c, d] = o.split('.'); return `x.${ident(c)} ${d === 'desc' ? 'desc' : 'asc'}`; }).join(', ');
      const limit = Math.min(Number(url.searchParams.get('limit') || MAX_ROWS), MAX_ROWS);
      const rows = (await cloud.as(who, `select ${outputs.join(' || ')} v from public.${ident(name)} x${joins}${cond}${order ? ` order by ${order}` : ''} limit ${limit} offset ${Number(url.searchParams.get('offset') || 0)}`, params)).map((r: any) => r.v);
      if (String(req.headers.accept).includes('vnd.pgrst.object')) {
        if (rows.length !== 1) throw Object.assign(new Error('JSON object requested, multiple (or no) rows returned'), { code: 'PGRST116', status: 406 });
        return { status: 200, value: rows[0] };
      }
      return { status: 200, value: rows };
    }
    const wants = String(req.headers.prefer || '').includes('return=representation');
    if (req.method === 'POST') {
      const rows = Array.isArray(body) ? body : [body];
      const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
      const unknown = keys.find((k) => !cols.has(k));
      if (unknown) throw Object.assign(new Error(`Could not find the '${unknown}' column of '${name}' in the schema cache`), { code: 'PGRST204', status: 400 });
      const list = keys.map(ident).join(', ');
      const conflict = url.searchParams.get('on_conflict') || (cols.has('global_id') ? 'global_id' : 'tenant_id');
      const merge = String(req.headers.prefer || '').includes('merge-duplicates')
        ? ` on conflict (${conflict.split(',').map(ident).join(', ')}) do update set ${keys.map((k) => `${ident(k)} = excluded.${ident(k)}`).join(', ')}` : '';
      const out = await cloud.as(who, `insert into public.${ident(name)} (${list}) select ${list} from jsonb_populate_recordset(null::public.${ident(name)}, $1::jsonb)${merge} returning ${wants ? '*' : '1'}`, [JSON.stringify(rows)]);
      return { status: 201, value: wants ? out : null };
    }
    if (req.method === 'PATCH') {
      const keys = Object.keys(body);
      const unknown = keys.find((k) => !cols.has(k));
      if (unknown) throw Object.assign(new Error(`Could not find the '${unknown}' column of '${name}' in the schema cache`), { code: 'PGRST204', status: 400 });
      params.push(JSON.stringify(body));
      const n = params.length;
      const out = await cloud.as(who, `update public.${ident(name)} x set ${keys.map((k) => `${ident(k)} = (jsonb_populate_record(null::public.${ident(name)}, $${n}::jsonb)).${ident(k)}`).join(', ')}${cond} returning x.*`, params);
      return { status: wants ? 200 : 204, value: wants ? out : null };
    }
    if (req.method === 'DELETE') {
      await cloud.as(who, `delete from public.${ident(name)} x${cond}`, params);
      return { status: 204, value: null };
    }
    return { status: 405, value: null };
  }

  const self: CloudServer = {
    url: '', cloud, online: true, log: [], reloadSchema: () => columns.clear(),
    addBusiness: async (name, email, password, extra = {}) => {
      const id = extra.id || randomUUID();
      accounts.set(email.toLowerCase(), { id, password });
      await cloud.q(`insert into tenants(global_id,name,email,password,local_license_type,online_license_type,or_license_type) values ($1,$2,$3,'x','lifetime','lifetime','none')`, [id, name, email]);
      await cloud.q('insert into auth.users(id,email) values ($1,$2)', [id, email]);
      return id;
    },
    close: async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await cloud.close(); },
  };

  const server = http.createServer(async (req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', 'access-control-expose-headers': '*' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (!self.online) return req.socket.destroy();
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url!, 'http://x');
    const send = (status: number, value: any) => {
      res.writeHead(status, { ...cors, 'content-type': 'application/json' });
      res.end(status === 204 || value === undefined ? undefined : JSON.stringify(value));
    };
    self.log.push(`${req.method} ${url.pathname}`);
    try {
      if (url.pathname.startsWith('/storage/')) return send(200, { Key: url.pathname });
      const body = raw.length ? JSON.parse(raw.toString()) : undefined;
      if (url.pathname === '/auth/v1/token') {
        if (url.searchParams.get('grant_type') === 'refresh_token') {
          const r = refresh.get(body.refresh_token);
          if (!r) return send(400, { code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
          refresh.delete(body.refresh_token);
          return send(200, session(r.email, r.session));
        }
        const email = String(body.email).toLowerCase();
        if (accounts.get(email)?.password !== body.password) return send(400, { code: 'invalid_credentials', msg: 'Invalid login credentials' });
        return send(200, session(email, randomUUID()));
      }
      if (url.pathname === '/auth/v1/user') {
        const who = whoIs(req);
        const email = [...accounts].find(([, a]) => a.id === who?.uid)?.[0];
        return email ? send(200, session(email, who!.session!).user) : send(401, { msg: 'invalid' });
      }
      if (url.pathname === '/auth/v1/logout') return send(204, undefined);
      const rpc = /^\/rest\/v1\/rpc\/(\w+)$/.exec(url.pathname);
      if (rpc) return send(200, await cloud.rpc(whoIs(req), rpc[1], body || Object.fromEntries(url.searchParams)));
      const t = /^\/rest\/v1\/(\w+)$/.exec(url.pathname);
      if (t) { const r = await table(req, url, t[1], body); return send(r.status, r.value); }
      return send(404, { message: 'not found' });
    } catch (e: any) {
      const status = e.status || (e.code === 'PGRST202' ? 404 : e.code === '42501' ? 403 : 400);
      send(status, { message: e.message, code: e.code || 'XX000', details: e.detail ?? null, hint: null });
    }
  });
  await new Promise<void>((r) => server.listen(opts.port || 0, '127.0.0.1', r));
  self.url = `http://127.0.0.1:${(server.address() as any).port}`;
  return self;
}
