// The WHOLE cloud database in memory: supabase_schema.sql, RLS, online sale, super admin and every migration in
// date order, on PGlite with stubs for the parts Supabase provides (auth, storage, roles). Migrations from
// `twiceFrom` on are applied twice, which proves they can be re-run.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p), 'utf8');

export interface Who { uid: string; session?: string }
export interface CloudDb {
  pg: PGlite;
  /** Runs one query as an authenticated business (or anon when `who` is null), exactly under RLS. */
  as: <T = any>(who: Who | null, sql: string, params?: any[]) => Promise<T[]>;
  /** Calls a database function with named arguments, as PostgREST does; answers its (single) value. */
  rpc: (who: Who | null, fn: string, args?: Record<string, any>) => Promise<any>;
  q: <T = any>(sql: string, params?: any[]) => Promise<T[]>;
  close: () => Promise<void>;
}

const STUBS = `
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema auth; create schema storage; create schema extensions;
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  create table auth.users(id uuid primary key, email text, encrypted_password text, recovery_token text, recovery_sent_at timestamptz, reauthentication_token text, updated_at timestamptz);
  create table auth.sessions(id uuid primary key, user_id uuid, created_at timestamptz default now());
  create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner_id text);
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
  create function extensions.crypt(text, text) returns text language sql as $$ select md5($1 || $2) $$;
  create function extensions.gen_salt(text, integer default 10) returns text language sql as $$ select 'salt'::text $$;
  grant usage on schema auth, public, storage to anon, authenticated;
  alter default privileges in schema public grant all on tables to anon, authenticated;
  alter default privileges in schema public grant execute on functions to anon, authenticated;
  create publication supabase_realtime;
`;

export async function createCloudDb(opts: { upTo?: string; twiceFrom?: string } = {}): Promise<CloudDb> {
  const pg = new PGlite();
  await pg.exec(STUBS);
  const run = async (name: string, sql: string) => {
    try {
      await pg.exec(sql);
    } catch (e: any) {
      const at = Number(e.position) || 0;
      throw new Error(`${name}: ${e.message}${at ? ` near "${sql.slice(Math.max(0, at - 80), at + 60)}"` : ''}`);
    }
  };
  for (const f of ['supabase_schema.sql', 'supabase_rls.sql', 'supabase_online_sale.sql', 'supabase_super_admin.sql']) await run(f, read(f));
  const files = fs.readdirSync(path.join(root, 'supabase', 'migrations')).filter((f) => f.endsWith('.sql')).sort()
    .filter((f) => !opts.upTo || f < opts.upTo);
  for (const f of files) {
    const sql = read('supabase', 'migrations', f);
    await run(f, sql);
    if (f >= (opts.twiceFrom ?? '2026-12-30')) await run(`${f} (second run)`, sql);
  }

  // PGlite is one connection: a call must finish (and drop its role) before the next one starts.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
  };
  const as: CloudDb['as'] = (who, sql, params = []) => serial(async () => {
    const claims = who ? JSON.stringify({ sub: who.uid, role: 'authenticated', ...(who.session ? { session_id: who.session } : {}) }) : '';
    return await pg.transaction(async (tx) => {
      await tx.query("select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true)", [who?.uid ?? '', claims]);
      await tx.exec(`set local role ${who ? 'authenticated' : 'anon'}`);
      return (await tx.query<any>(sql, params)).rows;
    }) as any;
  });
  const q: CloudDb['q'] = (sql, params = []) => serial(async () => (await pg.query<any>(sql, params)).rows);

  // PostgREST picks the function by argument names and casts JSON arguments to the declared types.
  const signature = new Map<string, Map<string, string> | null>();
  const rpc: CloudDb['rpc'] = async (who, fn, args = {}) => {
    if (!signature.has(fn)) {
      const found = await q(`select coalesce(p.proargnames, '{}') n, array(select format_type(t, null) from unnest(p.proargtypes::oid[]) t) t
        from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and p.proname = $1`, [fn]);
      signature.set(fn, found.length ? new Map(found.flatMap((r: any) => r.t.map((t: string, i: number) => [r.n[i], t] as [string, string]))) : null);
    }
    const types = signature.get(fn);
    const names = Object.keys(args).filter((k) => args[k] !== undefined);
    if (!types || names.some((k) => !types.has(k))) {
      throw Object.assign(new Error(`Could not find the function public.${fn}(${names.join(', ')}) in the schema cache`), { code: 'PGRST202' });
    }
    const values = names.map((k) => (args[k] !== null && /^jsonb?$/.test(types.get(k)!) ? JSON.stringify(args[k]) : args[k]));
    const rows = await as(who, `select to_jsonb(x) v from public.${fn}(${names.map((k, i) => `${k} => $${i + 1}::${types.get(k)}`).join(', ')}) x`, values);
    return rows.length > 1 ? rows.map((r: any) => r.v) : rows[0]?.v ?? null;
  };
  return { pg, as, rpc, q, close: () => pg.close() };
}
