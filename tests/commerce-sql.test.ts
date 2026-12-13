// Cloud SQL for the online store, run on PGlite (real Postgres in WASM) against stub Supabase tables:
// supabase/migrations/2026-10-18_commerce_store_foundation.sql + 2026-10-19_storefront.sql + 2026-10-19b_storefront_storage.sql
// + 2026-10-21_retail_ordering_s1.sql (003: ordering settings, orderable unit keys).
// Guards the privacy rules that no desktop test can reach: the public gates (incl. Wholesale never public),
// preview tokens, the single-listing RPC, the reserved addresses, function privileges and storage policies.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { PGlite } from "@electric-sql/pglite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = ["2026-10-18_commerce_store_foundation.sql", "2026-10-19_storefront.sql", "2026-10-19b_storefront_storage.sql",
  "2026-10-21_retail_ordering_s1.sql"]
  .map((f) => fs.readFileSync(path.join(root, "supabase", "migrations", f), "utf8"));

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const SA = "cccccccc-0000-4000-8000-000000000003"; // A, retail, active
const SH = "dddddddd-0000-4000-8000-000000000004"; // A, hybrid, active
const SW = "eeeeeeee-0000-4000-8000-000000000005"; // A, wholesale, active
const SD = "ffffffff-0000-4000-8000-000000000006"; // A, retail, draft
const SB = "99999999-0000-4000-8000-000000000007"; // B, retail, active
const P1 = "10000000-0000-4000-8000-000000000001";
const P2 = "10000000-0000-4000-8000-000000000002";
const L1 = "20000000-0000-4000-8000-000000000001"; // SA, published
const L2 = "20000000-0000-4000-8000-000000000002"; // SA, unpublished
const LW = "20000000-0000-4000-8000-000000000003"; // SW, published
const LD = "20000000-0000-4000-8000-000000000004"; // SD, published

let db: PGlite;

async function asRole(role: "anon" | "authenticated", uid: string | null, q: string, params: any[] = []) {
  await db.exec(`SET ROLE ${role}; SELECT set_config('request.jwt.claim.sub', '${uid ?? ""}', false)`);
  try { return (await db.query(q, params)).rows as any[]; }
  finally { await db.exec("RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false)"); }
}
const anon = (q: string, params: any[] = []) => asRole("anon", null, q, params);
const user = (uid: string, q: string, params: any[] = []) => asRole("authenticated", uid, q, params);
const canExec = async (role: string, fn: string) =>
  (await db.query(`SELECT has_function_privilege('${role}', '${fn}', 'EXECUTE') AS ok`)).rows[0] as any;

before(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    GRANT USAGE ON SCHEMA auth, public TO anon, authenticated;
    GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
    CREATE TABLE public.tenants (global_id uuid PRIMARY KEY, name text, online_license_type text, online_license_expiry timestamp, deleted_at timestamp);
    CREATE TABLE public.products (global_id uuid PRIMARY KEY, tenant_id uuid, barcode text, name text NOT NULL, price numeric NOT NULL,
      price_lbp numeric, cost numeric, stock numeric DEFAULT 0, reorder_point numeric DEFAULT 0, track_inventory int DEFAULT 1,
      category text, unit text DEFAULT 'pcs', active int DEFAULT 1, deleted_at timestamp);
    CREATE TABLE public.product_units (global_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid, product_id uuid,
      name text, factor numeric, price numeric, price_lbp numeric, sort_order int DEFAULT 0, deleted_at timestamp);
    CREATE TABLE public.settings (tenant_id uuid, key text, value text, deleted_at timestamp);
    CREATE TABLE public.currencies (tenant_id uuid, local_id int, code text, symbol text, rate numeric, deleted_at timestamp);
    -- Supabase storage, reduced to what the policies use.
    CREATE SCHEMA storage;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text);
    CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
      SELECT (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
    GRANT USAGE ON SCHEMA storage TO anon, authenticated;
    GRANT EXECUTE ON FUNCTION storage.foldername(text) TO anon, authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO authenticated;
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "read all" ON storage.objects FOR SELECT USING (true);
  `);
  // Each file is re-runnable on its own. (Re-running 2026-10-19 after 2026-10-21 is not supported: the 003 file
  // changes the public functions' return columns — see its header.)
  for (const sql of MIGRATIONS) { await db.exec(sql); await db.exec(sql); }
  await db.exec(`
    INSERT INTO tenants VALUES ('${A}', 'Shop A', 'lifetime', NULL, NULL), ('${B}', 'Shop B', 'lifetime', NULL, NULL);
    INSERT INTO settings VALUES ('${A}', 'commerce_enabled', '1', NULL), ('${B}', 'commerce_enabled', '1', NULL);
    INSERT INTO stores (global_id, tenant_id, name, slug, mode, status) VALUES
      ('${SA}', '${A}', 'Retail', 'retail-shop', 'retail', 'active'),
      ('${SH}', '${A}', 'Hybrid', 'hybrid-shop', 'hybrid', 'active'),
      ('${SW}', '${A}', 'Wholesale', 'wholesale-shop', 'wholesale', 'active'),
      ('${SD}', '${A}', 'Draft', 'draft-shop', 'retail', 'draft'),
      ('${SB}', '${B}', 'B Shop', 'b-shop', 'retail', 'active');
    INSERT INTO products (global_id, tenant_id, barcode, name, price, cost, stock) VALUES
      ('${P1}', '${A}', 'P1', 'Cola', 1.5, 0.8, 10), ('${P2}', '${A}', 'P2', 'Tea', 2, 1, 10);
    INSERT INTO store_listings (global_id, tenant_id, store_id, product_id, published) VALUES
      ('${L1}', '${A}', '${SA}', '${P1}', 1), ('${L2}', '${A}', '${SA}', '${P2}', 0),
      ('${LW}', '${A}', '${SW}', '${P1}', 1), ('${LD}', '${A}', '${SD}', '${P1}', 1);
  `);
});
after(async () => { await db.close(); });

test("gate: retail and hybrid stores are public, wholesale and draft are not", async () => {
  for (const slug of ["retail-shop", "hybrid-shop", "b-shop"]) {
    assert.equal((await anon("SELECT * FROM store_public_get($1)", [slug])).length, 1, slug);
  }
  for (const slug of ["wholesale-shop", "draft-shop", "missing-shop"]) {
    assert.equal((await anon("SELECT * FROM store_public_get($1)", [slug])).length, 0, slug);
    assert.equal((await anon("SELECT * FROM store_public_listings($1)", [slug])).length, 0, slug);
  }
  assert.equal((await anon("SELECT * FROM store_public_listing('wholesale-shop', $1)", [LW])).length, 0);
  const g = (await anon("SELECT * FROM store_public_get('retail-shop')"))[0];
  assert.equal(g.is_preview, false);
});

test("store_public_listing: one visible product; nothing for unpublished, other store or unknown ids", async () => {
  const r = await anon("SELECT * FROM store_public_listing('retail-shop', $1)", [L1]);
  assert.equal(r.length, 1);
  assert.equal(r[0].title, "Cola");
  assert.equal(Number(r[0].price), 1.5);
  assert.equal(r[0].stock, null, "exact stock hidden by default");
  for (const k of ["cost", "barcode", "product_id", "tenant_id", "total_count"]) assert.ok(!(k in r[0]), k);
  assert.equal((await anon("SELECT * FROM store_public_listing('retail-shop', $1)", [L2])).length, 0, "unpublished");
  assert.equal((await anon("SELECT * FROM store_public_listing('b-shop', $1)", [L1])).length, 0, "other store");
  assert.equal((await anon("SELECT * FROM store_public_listing('retail-shop', $1)", ["30000000-0000-4000-8000-000000000000"])).length, 0);
});

test("preview tokens: owner-only creation; a valid token shows draft and wholesale stores; expired or foreign tokens don't", async () => {
  assert.equal((await user(B, "SELECT * FROM create_store_preview_token($1)", [SD])).length, 0, "non-owner gets nothing");
  const [{ token, expires_at }] = await user(A, "SELECT * FROM create_store_preview_token($1)", [SD]);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(new Date(expires_at).getTime() - Date.now() > 25 * 60 * 1000);

  const g = await anon("SELECT * FROM store_public_get('draft-shop', $1)", [token]);
  assert.equal(g.length, 1);
  assert.equal(g[0].is_preview, true);
  assert.equal((await anon("SELECT * FROM store_public_listing('draft-shop', $1, $2)", [LD, token])).length, 1);
  assert.equal((await anon("SELECT * FROM store_public_get('wholesale-shop', $1)", [token])).length, 0, "token is per store");

  const [{ token: wt }] = await user(A, "SELECT * FROM create_store_preview_token($1)", [SW]);
  assert.equal((await anon("SELECT * FROM store_public_listings('wholesale-shop', NULL, NULL, 48, 0, $1)", [wt])).length, 1);

  await db.query("UPDATE store_preview_tokens SET expires_at = now() - interval '1 minute' WHERE token = $1", [token]);
  assert.equal((await anon("SELECT * FROM store_public_get('draft-shop', $1)", [token])).length, 0, "expired");
  // The token table itself is closed to the API roles.
  await assert.rejects(anon("SELECT * FROM store_preview_tokens"));
});

test("a preview still needs commerce on", async () => {
  const [{ token }] = await user(A, "SELECT * FROM create_store_preview_token($1)", [SD]);
  await db.exec(`UPDATE settings SET value = '0' WHERE tenant_id = '${A}'`);
  try {
    assert.equal((await anon("SELECT * FROM store_public_get('draft-shop', $1)", [token])).length, 0);
    assert.equal((await anon("SELECT * FROM store_public_get('retail-shop')")).length, 0);
  } finally {
    await db.exec(`UPDATE settings SET value = '1' WHERE tenant_id = '${A}'`);
  }
});

test("claim_store_slug refuses every reserved address (storefront/src/reserved.ts)", async () => {
  const { RESERVED_SLUGS } = await import("../storefront/src/reserved.js");
  for (const slug of RESERVED_SLUGS) {
    const [r] = await user(A, "SELECT * FROM claim_store_slug($1, $2)", [SA, slug]);
    assert.equal(r.code, "reserved", slug);
  }
  const [ok] = await user(A, "SELECT * FROM claim_store_slug($1, $2)", [SA, "retail-shop-2"]);
  assert.equal(ok.ok, true);
  await db.exec(`UPDATE stores SET slug = 'retail-shop' WHERE global_id = '${SA}'`);
});

test("privileges: anon may call only the three public functions", async () => {
  const pub = ["public.store_public_get(text, text)", "public.store_public_listings(text, text, text, integer, integer, text)", "public.store_public_listing(text, uuid, text)"];
  for (const f of pub) assert.equal((await canExec("anon", f)).ok, true, f);
  for (const f of ["public.claim_store_slug(uuid, text)", "public.create_store_preview_token(uuid)"]) {
    assert.equal((await canExec("anon", f)).ok, false, f);
    assert.equal((await canExec("authenticated", f)).ok, true, f);
  }
  for (const f of ["public._store_public_store(text, text)", "public._store_public_is_preview(uuid, text)", "public._store_public_rows(uuid, boolean)", "public._store_public_settings(text)"]) {
    assert.equal((await canExec("anon", f)).ok, false, f);
    assert.equal((await canExec("authenticated", f)).ok, false, f);
  }
  const old = await db.query("SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('store_public_get','store_public_listings','_store_public_store') AND pronargs IN (1, 5)");
  assert.equal((old.rows[0] as any).n, 0, "old 001 signatures are dropped");
});

test("storage: bucket settings; a business writes only inside its own folder", async () => {
  const b = (await db.query("SELECT * FROM storage.buckets WHERE id = 'store-images'")).rows[0] as any;
  assert.equal(b.public, true);
  assert.equal(Number(b.file_size_limit), 2097152);
  assert.deepEqual(b.allowed_mime_types, ["image/webp"]);

  const own = `${A}/l/${L1}/abcdefghijklmnopqrstuv.webp`;
  await user(A, "INSERT INTO storage.objects (bucket_id, name) VALUES ('store-images', $1)", [own]);
  await assert.rejects(
    user(A, "INSERT INTO storage.objects (bucket_id, name) VALUES ('store-images', $1)", [`${B}/l/${L1}/x.webp`]),
    /row-level security/,
  );
  await assert.rejects(anon("INSERT INTO storage.objects (bucket_id, name) VALUES ('store-images', $1)", [own]));
  // B cannot delete A's object (row invisible to the delete policy => 0 rows).
  const count = async () => ((await db.query("SELECT count(*)::int AS n FROM storage.objects WHERE name = $1", [own])).rows[0] as any).n;
  await user(B, "DELETE FROM storage.objects WHERE name = $1", [own]);
  assert.equal(await count(), 1);
  await user(A, "DELETE FROM storage.objects WHERE name = $1", [own]);
  assert.equal(await count(), 0);
});

test("supabase/checks/2026-10-19_storefront_checks.sql runs and every check shows its expected result", async () => {
  const sql = fs.readFileSync(path.join(root, "supabase", "checks", "2026-10-19_storefront_checks.sql"), "utf8");
  const statements = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
  assert.equal(statements.length, 7);
  const r = [] as any[][];
  for (const s of statements) r.push((await db.query(s)).rows as any[]);
  const fns = Object.fromEntries(r[0].map((x) => [x.function_name, x]));
  for (const f of Object.values(fns) as any[]) assert.equal(f.exists, true, f.function_name);
  for (const f of ["store_public_get(text, text)", "store_public_listings(text, text, text, integer, integer, text)", "store_public_listing(text, uuid, text)"]) {
    assert.equal(fns[`public.${f}`].anon, true, f);
  }
  for (const f of ["claim_store_slug(uuid, text)", "create_store_preview_token(uuid)"]) {
    assert.equal(fns[`public.${f}`].anon, false, f);
    assert.equal(fns[`public.${f}`].authenticated, true, f);
  }
  for (const f of Object.keys(fns).filter((k) => k.includes("._store_public_"))) {
    assert.equal(fns[f].anon, false, f);
    assert.equal(fns[f].authenticated, false, f);
  }
  assert.equal(Number(r[1][0].old_signatures), 0);
  assert.equal(r[2][0].wholesale_gate_present, true);
  assert.equal(r[3].length, 0, "allow-list");
  assert.deepEqual({ ...r[4][0], policies: Number(r[4][0].policies) }, { rls_enabled: true, policies: 0 });
  assert.equal(r[5][0].public, true);
  assert.equal(r[6].length, 3);
  for (const p of r[6]) assert.deepEqual(p.roles, ["authenticated"]);
});

// ---- 003 Slice 1: ordering settings and orderable unit keys (2026-10-21_retail_ordering_s1.sql) -------

const U1 = "30000000-0000-4000-8000-000000000001"; // P1 pack of 6
const U2 = "30000000-0000-4000-8000-000000000002"; // P1 carton of 24
const U3 = "30000000-0000-4000-8000-000000000003"; // P1 tray, soft-deleted

async function withListingUnits(keys: string | null, fn: () => Promise<void>) {
  await db.query("UPDATE store_listings SET orderable_unit_ids = $1 WHERE global_id = $2", [keys, L1]);
  try { await fn(); } finally { await db.query("UPDATE store_listings SET orderable_unit_ids = NULL WHERE global_id = $1", [L1]); }
}
const unitIds = (row: any) => (row.units as any[]).map((u) => u.unit_id).sort();

test("003: ordering settings default to off / pickup on / delivery off / no minimum", async () => {
  await db.exec(`UPDATE stores SET settings = '{}' WHERE global_id = '${SA}'`);
  const g = (await anon("SELECT * FROM store_public_get('retail-shop')"))[0];
  assert.equal(g.ordering_mode, "off");
  assert.equal(g.pickup_enabled, true);
  assert.equal(g.delivery_enabled, false);
  assert.equal(g.pickup_note, "");
  assert.equal(g.min_order_usd, null);
  for (const k of ["settings", "orderable_unit_ids", "tenant_id"]) assert.ok(!(k in g), k);
});

test("003: ordering settings come through trimmed; unknown modes and bad minimums are neutralised", async () => {
  const long = "x".repeat(250);
  try {
    await db.query("UPDATE stores SET settings = $1 WHERE global_id = $2", [JSON.stringify({
      ordering_mode: "whatsapp", pickup_enabled: 0, pickup_note: "  Back door  ", delivery_enabled: true, delivery_note: long, min_order_usd: 10.5,
    }), SA]);
    let g = (await anon("SELECT * FROM store_public_get('retail-shop')"))[0];
    assert.equal(g.ordering_mode, "whatsapp");
    assert.equal(g.pickup_enabled, false);
    assert.equal(g.pickup_note, "Back door");
    assert.equal(g.delivery_enabled, true);
    assert.equal(g.delivery_note.length, 200);
    assert.equal(Number(g.min_order_usd), 10.5);

    await db.query("UPDATE stores SET settings = $1 WHERE global_id = $2", [JSON.stringify({ ordering_mode: "shop-now", min_order_usd: "10" }), SA]);
    g = (await anon("SELECT * FROM store_public_get('retail-shop')"))[0];
    assert.equal(g.ordering_mode, "off");
    assert.equal(g.min_order_usd, null, "a string is not a minimum");
    await db.query("UPDATE stores SET settings = $1 WHERE global_id = $2", [JSON.stringify({ min_order_usd: -5 }), SA]);
    assert.equal((await anon("SELECT * FROM store_public_get('retail-shop')"))[0].min_order_usd, null);
  } finally {
    await db.exec(`UPDATE stores SET settings = '{}' WHERE global_id = '${SA}'`);
  }
});

test("003: orderable unit keys filter the units; legacy integer ids and NULL keep every unit", async () => {
  await db.exec(`
    INSERT INTO product_units (global_id, tenant_id, product_id, name, factor, price, sort_order, deleted_at) VALUES
      ('${U1}', '${A}', '${P1}', 'Pack', 6, 8, 1, NULL), ('${U2}', '${A}', '${P1}', 'Carton', 24, 30, 2, NULL),
      ('${U3}', '${A}', '${P1}', 'Tray', 12, 15, 3, now())
    ON CONFLICT (global_id) DO NOTHING;
  `);
  const one = async () => (await anon("SELECT * FROM store_public_listing('retail-shop', $1)", [L1]))[0];
  const inList = async () => (await anon("SELECT * FROM store_public_listings('retail-shop')")).find((r: any) => r.listing_id === L1);

  for (const keys of [null, "[3,5]", "[]", "not json"]) {
    await withListingUnits(keys, async () => {
      for (const r of [await one(), await inList()]) {
        assert.equal(r.base_orderable, true, String(keys));
        assert.deepEqual(unitIds(r), [U1, U2], `${keys}: every live unit, deleted tray excluded`);
      }
    });
  }
  await withListingUnits(JSON.stringify(["base"]), async () => {
    for (const r of [await one(), await inList()]) { assert.equal(r.base_orderable, true); assert.deepEqual(unitIds(r), []); }
  });
  await withListingUnits(JSON.stringify([U2]), async () => {
    for (const r of [await one(), await inList()]) { assert.equal(r.base_orderable, false); assert.deepEqual(unitIds(r), [U2]); }
  });
  await withListingUnits(JSON.stringify(["base", U1, U3]), async () => {
    const r = await one();
    assert.equal(r.base_orderable, true);
    assert.deepEqual(unitIds(r), [U1], "a deleted unit's key is ignored");
  });
});

test("003: a preview token returns the ordering fields; non-public stores still return nothing", async () => {
  await db.query("UPDATE stores SET settings = $1 WHERE global_id = $2", [JSON.stringify({ ordering_mode: "whatsapp" }), SD]);
  try {
    assert.equal((await anon("SELECT * FROM store_public_get('draft-shop')")).length, 0);
    const [{ token }] = await user(A, "SELECT * FROM create_store_preview_token($1)", [SD]);
    const g = (await anon("SELECT * FROM store_public_get('draft-shop', $1)", [token]))[0];
    assert.equal(g.ordering_mode, "whatsapp");
    assert.equal(g.is_preview, true);
  } finally {
    await db.exec(`UPDATE stores SET settings = '{}' WHERE global_id = '${SD}'`);
  }
});

test("003: privileges — the new helpers are internal; the public functions keep anon access", async () => {
  for (const f of ["public._store_orderable_keys(text)", "public._store_setting_on(jsonb)"]) {
    assert.equal((await canExec("anon", f)).ok, false, f);
    assert.equal((await canExec("authenticated", f)).ok, false, f);
  }
  await assert.rejects(anon("SELECT * FROM store_listings"));
});

test("supabase/checks/2026-10-21_retail_ordering_s1_checks.sql runs and every check shows its expected result", async () => {
  const sql = fs.readFileSync(path.join(root, "supabase", "checks", "2026-10-21_retail_ordering_s1_checks.sql"), "utf8");
  const statements = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
  assert.equal(statements.length, 4);
  const r = [] as any[][];
  for (const s of statements) r.push((await db.query(s)).rows as any[]);
  for (const f of r[0]) {
    assert.equal(f.exists, true, f.function_name);
    const isPublic = f.function_name.includes(".store_public_");
    assert.equal(f.anon, isPublic, f.function_name);
    assert.equal(f.authenticated, isPublic, f.function_name);
  }
  assert.equal(r[1].length, 3);
  for (const row of r[1]) assert.deepEqual([row.has_ordering_mode, row.has_min_order, row.has_base_orderable], [true, true, true], row.function_name);
  assert.deepEqual(r[2][0], { strings: ["base", "abc"], legacy_ids: null, empty_array: null, invalid: null, no_value: null });
  assert.equal(r[3].length, 0, "allow-list");
});

async function installPrivateCatalog() {
  await db.exec(`
    alter table products add column price_wholesale numeric, add column price_super_wholesale numeric;
    alter table product_units add column price_wholesale numeric, add column price_super_wholesale numeric;
    create table stakeholders(global_id uuid,tenant_id uuid,type text,deleted_at timestamp);
    update products set price_wholesale=1.25,price_super_wholesale=1 where global_id='${P1}';
    update stores set status='draft' where global_id='${SW}';
    update store_listings set min_quantity=12 where global_id='${LW}';
    insert into product_units(tenant_id,product_id,name,factor,price,price_wholesale)
      values ('${A}','${P1}','Case',24,30,27), ('${B}','${P1}','Foreign unit',20,4,3);
  `);
  for (const file of ['2026-12-13_b2b_connections.sql','2026-12-13b_b2b_catalog.sql']) {
    const migration = fs.readFileSync(path.join(root,'supabase','migrations',file),'utf8');
    await db.exec(migration);
    await db.exec(migration);
  }
}

test("005: only a shared supplier catalog exposes the approved buyer's effective unit prices", async () => {
  await db.exec('begin');
  try { await installPrivateCatalog();
  const checks = fs.readFileSync(path.join(root,'supabase','checks','2026-12-13b_b2b_catalog_checks.sql'),'utf8');
  for (const check of checks.split(';').filter(s => s.trim())) {
    const flags = (await db.query(check)).rows[0] as Record<string,boolean>;
    for (const [name,ok] of Object.entries(flags)) assert.equal(ok,true,name);
  }
  const call = async (who:string, cmd:string, payload:any = {}, fn = 'b2b_connections') =>
    (await user(who, `select public.${fn}($1,$2::jsonb) as result`, [cmd,JSON.stringify(payload)]))[0].result;
  const {code} = await call(A,'join');
  await call(B,'join');
  const pending = (await call(B,'request',{code})).connections[0];
  const terms = {level:'super_wholesale',credit:50,days:14,minimum:100};
  const active = (await call(A,'approve',{...pending,...terms})).connections[0];
  let revision = active.revision;
  const catalog = async (who:string,cmd='view',extra:any={}) => {
    const value = await call(who,cmd,{id:active.id,revision,store:SW,...extra},'b2b_catalog');
    if (value.revision) revision=value.revision;
    return value;
  };
  // A rejected SQL statement aborts a surrounding transaction. Restore the fixture after each denial.
  for (const [role,query] of [['anon',"select public.b2b_catalog('view','{}')"],
    ['authenticated',"select * from public._b2b_offers(null,'wholesale')"]] as const) {
    await db.exec('savepoint denied');
    try {
      await db.exec('set role '+role);
      await assert.rejects(db.query(query),/permission denied/);
    } finally { await db.exec('rollback to denied; release savepoint denied'); }
  }
  assert.equal((await catalog(B)).error,'unavailable');
  assert.equal((await catalog(A,'share',{store:SA})).error,'unavailable');
  assert.equal((await catalog(A,'share',{store:SB})).error,'unavailable');
  const preview = await catalog(A);
  assert.equal(preview.shared,false);
  const carton = preview.items.find((i:any) => i.unit==='Case');
  assert.equal(carton.price,24);
  assert.equal(carton.minimum,12);
  assert.ok(!preview.items.some((i:any) => i.unit==='Foreign unit'));
  assert.equal((await catalog(A,'price',{offer:carton.offer,price:-1})).error,'bad_price');
  await catalog(A,'price',{offer:carton.offer,price:'23.45'});
  assert.equal((await catalog(B)).error,'unavailable');
  assert.equal((await catalog(A,'share')).shared,true);
  assert.equal((await catalog(B,'price',{offer:carton.offer,price:1})).error,'unavailable');
  assert.equal((await catalog(B,'view',{revision:1})).error,'stale');
  assert.equal((await catalog('99999999-1111-4111-8111-999999999999')).error,'unavailable');
  const result = await catalog(B,'view',{store:SA,level:'retail',search:'cAse'});
  assert.equal(result.items.length,1);
  assert.equal(result.items[0].price,23.45);
  assert.deepEqual(Object.keys(result.items[0]).sort(),
    ['base','category','factor','key','listing','minimum','offer','price','stock','title','unit']);
  assert.equal((await catalog(B)).items.find((i:any)=>i.key==='base').price,1);
  assert.equal((await anon("select * from store_public_get('wholesale-shop')")).length,0);
  assert.equal((await anon("select * from store_public_listing('retail-shop',$1,null)",[L1]))[0].price,'1.5');
  await catalog(A,'reset',{offer:carton.offer});
  await db.exec(`update products set price_super_wholesale=0 where global_id='${P1}';
    update store_listings set orderable_unit_ids='["${carton.key}"]' where global_id='${LW}'`);
  assert.deepEqual((await catalog(B)).items.map((i:any)=>i.price),[27]);
  await db.exec(`update store_listings set published=0 where global_id='${LW}'`);
  assert.deepEqual((await catalog(B)).items,[]);
  await db.exec(`update store_listings set published=1 where global_id='${LW}';
    update tenants set online_license_type=null where global_id='${A}'`);
  assert.equal((await catalog(B)).error,'unavailable');
  assert.equal((await catalog(A,'stop')).shared,false);
  await db.exec(`update tenants set online_license_type='lifetime' where global_id='${A}'`);
  assert.equal((await catalog(B)).error,'unavailable');
  await catalog(A,'share');
  await catalog(A,'price',{offer:carton.offer,price:20});
  await call(B,'close',{id:active.id,revision});
  assert.equal((await catalog(B)).error,'unavailable');
  const again = (await call(B,'request',{code})).connections[0];
  revision = (await call(A,'approve',{...again,...terms})).connections[0].revision;
  assert.equal((await catalog(B)).error,'unavailable');
  assert.equal((await catalog(A)).items[0].price,27);
  await db.exec(`
    insert into store_listings(tenant_id,store_id,product_id,published) values ('${A}','${SH}','${P1}',1);
    insert into product_units(tenant_id,product_id,name,factor,price,price_super_wholesale)
      select '${A}','${P1}','Bulk '||i,i,100+i,i from generate_series(1,27) i;
  `);
  const hybrid = await catalog(A,'share',{store:SH,search:'Bulk '});
  assert.equal(hybrid.shared,true);
  const first = await catalog(B,'view',{search:'Bulk'});
  const second = await catalog(B,'view',{search:'Bulk',page:1});
  assert.equal(first.more,true);
  assert.equal(second.more,false);
  assert.equal(first.items.length,25);
  assert.equal(second.items.length,2);
  assert.equal(new Set([...first.items,...second.items].map(x=>x.offer)).size,27);
  assert.equal(second.items[1].price,27);
  await db.exec(`update stores set status='paused' where global_id='${SH}'`);
  assert.equal((await catalog(B)).error,'unavailable');
  assert.equal((await catalog(A,'stop')).shared,false);
  } finally { await db.exec('rollback'); }
});

test("009: five independent businesses trade only with their direct partners", async () => {
  await db.exec('begin');
  try {
    await installPrivateCatalog();
    for (const file of ['2026-12-13c_b2b_orders.sql','2026-12-13d_b2b_receiving.sql',
      '2026-12-13e_b2b_accounting.sql','2026-12-13f_b2b_network.sql']) {
      const sql = fs.readFileSync(path.join(root,'supabase','migrations',file),'utf8');
      await db.exec(sql);
      if (file.includes('network')) await db.exec(sql);
    }
    const checks = await db.query(fs.readFileSync(path.join(root,'supabase/checks/2026-12-13f_b2b_network_checks.sql'),'utf8'));
    assert.deepEqual(Object.values(checks.rows[0] as object),[true,true,true,true,true]);
    let seq=0;
    const uid = ()=>'90000000-0000-4000-8000-'+String(++seq).padStart(12,'0');
    const roles=['manufacturer','importer','distributor','wholesaler','retailer'];
    const shops=roles.map(role=>({role,who:uid(),store:uid(),product:uid(),code:''}));
    const rpc = async (who:string,fn:string,cmd:string,p:any={}) =>
      (await user(who,`select public.b2b_${fn}($1,$2::jsonb) result`,[cmd,JSON.stringify(p)]))[0].result;
    const network = (who:string)=>rpc(who,'network','view');
    assert.equal((await canExec('anon','public.b2b_network(text,jsonb)')).ok,false);
    assert.equal((await network(uid())).error,'disabled');
    for (const [i,s] of shops.entries()) {
      await db.query("insert into tenants(global_id,name,online_license_type) values ($1,$2,'lifetime')",[s.who,s.role]);
      await db.query("insert into settings values ($1,'commerce_enabled','1',null)",[s.who]);
      await db.query("insert into stores(global_id,tenant_id,name,slug,mode,status) values ($1,$2,$3,$3,'wholesale','draft')",
        [s.store,s.who,s.role]);
      await db.query("insert into products(global_id,tenant_id,name,price,price_wholesale,stock,unit) values ($1,$2,'Water',10,$3,100,'carton')",
        [s.product,s.who,3+i]);
      await db.query("insert into store_listings(global_id,tenant_id,store_id,product_id,published) values ($1,$2,$3,$4,1)",
        [uid(),s.who,s.store,s.product]);
      s.code=(await rpc(s.who,'connections','join')).code;
      assert.deepEqual((await network(s.who)).roles,[]);
      for (const bad of [['admin'],[s.role,s.role],[null],'wholesaler']) {
        assert.equal((await rpc(s.who,'network','roles',{revision:1,roles:bad})).error,'invalid');
      }
      const mine=await rpc(s.who,'network','roles',{revision:1,roles:i===2?['wholesaler','distributor']:[s.role],tenant_id:A});
      assert.equal(mine.revision,2);
      assert.equal((await rpc(s.who,'network','roles',{revision:1,roles:[]})).error,'stale');
    }
    const edges:string[]=[];
    for (let i=0;i<4;i++) {
      const s=shops[i], b=shops[i+1], outsider=shops[(i+2)%5].who;
      const request=await rpc(b.who,'connections','request',{code:s.code});
      const pending=request.connections.find((r:any)=>r.state==='pending');
      const id=pending.id;
      edges.push(id);
      assert.equal((await network(b.who)).partners[id],undefined);
      const approved=await rpc(s.who,'connections','approve',{id,revision:pending.revision,level:'wholesale',credit:5000,minimum:0,days:30});
      const revision=approved.connections.find((r:any)=>r.id===id).revision;
      const catalog=await rpc(s.who,'catalog','share',{id,revision,store:s.store});
      const {offer,price}=catalog.items[0];
      assert.equal(price,3+i);
      const trade=(who:string,cmd:string,p:any)=>rpc(who,['ship','receive'].includes(cmd)?'fulfill':'trade',cmd,{id,request:uid(),...p});
      const ordered=i===0?100:20;
      const lines={[offer]:{qty:ordered,price}};
      const {order}=await trade(b.who,'submit',{revision:catalog.revision,lines});
      assert.equal((await network(s.who)).partners[id].submitted,1);
      assert.equal((await trade(outsider,'detail',{order})).error,'unavailable');
      assert.equal((await rpc(outsider,'account','list',{id})).error,'unavailable');
      assert.equal((await network(outsider)).partners[id],undefined);
      assert.equal((await trade(s.who,'confirm',{order,revision:1,lines})).state,'confirmed');
      assert.equal((await network(b.who)).partners[id].confirmed,1);
      const dispatch=await trade(s.who,'ship',{order,revision:2,lines:{[offer]:{qty:i?20:95,rest:'backorder'}},reason:'partial'});
      const work=(await network(b.who)).partners[id];
      assert.equal(work.in_transit,1);
      assert.equal(work.backordered,i?0:1);
      await trade(b.who,'receive',{order,revision:3,shipment:dispatch.event,lines:{[offer]:{qty:i?20:93,reason:'damaged'}}});
      assert.equal((await network(s.who)).partners[id].in_transit,0);
      for (const who of [s.who,b.who]) assert.equal((await rpc(who,'account','list',{id})).total,i?20*(3+i):279);
    }
    const middle=await network(shops[2].who);
    assert.deepEqual(Object.keys(middle.partners).sort(),edges.slice(1,3).sort());
    assert.deepEqual(middle.roles,['distributor','wholesaler']);
    assert.deepEqual(middle.partners[edges[1]].roles,['importer']);
    assert.ok(!JSON.stringify(middle).includes(shops[1].code));
    const reverse=await rpc(shops[1].who,'connections','request',{code:shops[2].code});
    const back=reverse.connections.find((r:any)=>r.state==='pending');
    await rpc(shops[2].who,'connections','approve',{id:back.id,revision:back.revision,level:'retail',credit:0,minimum:0,days:0});
    assert.equal(Object.keys((await network(shops[2].who)).partners).length,3);
    await rpc(shops[1].who,'connections','close',{id:back.id,revision:back.revision+1});
    assert.deepEqual(Object.keys((await network(shops[2].who)).partners).sort(),edges.slice(1,3).sort());
    assert.deepEqual((await rpc(shops[2].who,'network','roles',{revision:2,roles:[]})).roles,[]);
    assert.equal((await rpc(shops[2].who,'account','list',{id:edges[1]})).total,80);
  } finally { await db.exec('rollback'); }
});

test("006/007/008: one shared order, revalidation, partial shipments, cancellation, expiration and safe retries", async () => {
  await installPrivateCatalog();
  const sql = fs.readFileSync(path.join(root,'supabase','migrations','2026-12-13c_b2b_orders.sql'),'utf8');
  await db.exec(sql);
  await db.exec(sql);
  const checks = fs.readFileSync(path.join(root,'supabase/checks/2026-12-13c_b2b_orders_checks.sql'),'utf8');
  const { rows } = await db.query(checks);
  assert.deepEqual(Object.values(rows[0] as object),[true,true,true,true,true]);
  const rpc = async (who:string, fn:string, cmd:string, payload:any = {}) =>
    (await user(who,`select public.${fn}($1,$2::jsonb) result`,[cmd,JSON.stringify(payload)]))[0].result;
  const connection = (who:string,cmd:string,payload?:any) => rpc(who,'b2b_connections',cmd,payload);
  const { code } = await connection(A,'join');
  await connection(B,'join');
  const pending = (await connection(B,'request',{code})).connections[0];
  const active = (await connection(A,'approve',{...pending,days:7,credit:100,minimum:15,level:'wholesale'})).connections[0];
  const {id} = active;
  const catalog = await rpc(A,'b2b_catalog','share',{id,store:SW,revision:active.revision});
  const revision = catalog.revision;
  const base = catalog.items.find((x:any)=>x.key==='base').offer;
  const pack = catalog.items.find((x:any)=>x.unit==='Case').offer;
  let seq=0;
  const token = () => '00000000-0000-4000-9000-'+String(++seq).padStart(12,'0');
  const trade = (who:string,cmd:string,p:any={}) => rpc(who,'b2b_trade',cmd,{id,request:token(),...p});
  const third = token();
  const draft = {revision,lines:{[base]:{qty:10,price:1.25},[pack]:{qty:1,price:27}}};
  await assert.rejects(anon("select public.b2b_trade('list','{}')"),/permission denied/);
  await assert.rejects(user(B,"select * from public.b2b_orders"),/permission denied/);
  await assert.rejects(user(A,"select * from public.b2b_order_events"),/permission denied/);
  assert.equal((await canExec('authenticated','public._b2b_quote(public.b2b_relationships,jsonb,boolean)')).ok,false);
  assert.equal((await trade(A,'submit',draft)).error,'unavailable');
  assert.equal((await trade(third,'list')).error,'unavailable');
  assert.equal((await trade(B,'submit',{...draft,revision:0})).error,'stale');
  assert.equal((await trade(B,'submit',{revision,lines:{[base]:{qty:10,price:1.25}}})).error,'below_minimum');
  assert.equal((await trade(B,'submit',{revision,lines:{[base]:{qty:12,price:0}}})).error,'requote');
  await db.exec(`update products set stock=0 where global_id='${P1}'`);
  assert.equal((await trade(B,'submit',draft)).error,'requote');
  await db.exec(`update products set stock=100 where global_id='${P1}'`);
  const request = token();
  const placed = await trade(B,'submit',{...draft,request});
  assert.equal(placed.state,'submitted',JSON.stringify(placed));
  const order = placed.order;
  assert.equal((await trade(B,'submit',{...draft,request})).order,order);
  assert.equal((await trade(B,'submit',{...draft,request,note:'different'})).error,'stale');
  const list = await trade(A,'list');
  assert.equal(list.orders.length,1);
  assert.equal(list.orders[0].total_usd,39.5);
  assert.equal((await trade(third,'detail',{order})).error,'unavailable');
  const action = {order,revision:1,lines:{[base]:{qty:8},[pack]:{qty:1}}};
  assert.equal((await trade(B,'confirm',action)).error,'unavailable');
  assert.equal((await trade(A,'ship',action)).error,'unavailable');
  assert.equal((await trade(A,'confirm',action)).error,'reason_required');
  assert.equal((await trade(A,'confirm',{...action,reason:'short_stock'})).state,'confirmed');
  assert.equal((await trade(B,'cancel',{order,revision:2,reason:'cancelled'})).error,'unavailable');
  assert.equal((await trade(A,'confirm',action)).error,'stale');
  const ship = {order,revision:2,request:token(),reason:'partial',
    lines:{[base]:{qty:3,rest:'backorder'},[pack]:{qty:1}}};
  assert.equal((await trade(A,'ship',{...ship,lines:{[base]:{qty:9},[pack]:{qty:1}}})).error,'excess');
  assert.equal((await trade(A,'ship',ship)).state,'backordered');
  assert.equal((await trade(A,'ship',ship)).replayed,true);
  assert.equal((await trade(A,'ship',{...ship,request:token()})).error,'stale');
  const second = await trade(A,'ship',{order,revision:3,reason:'reduced',
    lines:{[base]:{qty:4,rest:'cancel'},[pack]:{qty:0}}});
  assert.equal(second.state,'partial_cancel');
  const detail = await trade(B,'detail',{order});
  const line = detail.lines.find((x:any)=>x.offer===base);
  assert.deepEqual([line.ordered,line.confirmed,line.shipped,line.cancelled,line.received],[10,8,7,1,0]);
  assert.deepEqual(detail.history.map((x:any)=>x.quantities[base]),[10,8,3,4]);
  assert.equal(detail.history[2].remainder[base],'backorder');
  assert.equal(detail.history[3].remainder[base],'cancel');
  assert.equal((await trade(A,'cancel',{order,revision:4,reason:'cancelled'})).error,'stale');
  for (const [actor,cmd,expected] of [[A,'reject','rejected'],[B,'cancel','cancelled']]) {
    const fresh = await trade(B,'submit',draft);
    assert.equal((await trade(actor,cmd,{order:fresh.order,revision:1,reason:'cancelled'})).state,expected);
  }
  const timed = await trade(B,'submit',draft);
  await db.query("update b2b_orders set expires_at=now()-interval '1 hour' where id=$1",[timed.order]);
  assert.equal((await trade(A,'confirm',{...action,order:timed.order})).error,'stale');
  assert.equal((await trade(B,'detail',{order:timed.order})).state,'expired');
  const full = (await trade(B,'submit',draft)).order;
  assert.equal((await trade(A,'confirm',{...draft,order:full,revision:1})).state,'confirmed');
  assert.equal((await trade(A,'ship',{...draft,order:full,revision:2})).state,'shipped');
  // Upgrade the existing 006 data in place, including a partially cancelled order.
  const migration7 = fs.readFileSync(path.join(root,'supabase/migrations/2026-12-13d_b2b_receiving.sql'),'utf8');
  await db.exec(migration7);
  await db.exec(migration7);
  const check7 = await db.query(fs.readFileSync(path.join(root,'supabase/checks/2026-12-13d_b2b_receiving_checks.sql'),'utf8'));
  assert.deepEqual(Object.values(check7.rows[0] as object),[true,true,true,true,true]);
  await assert.rejects(anon("select public.b2b_fulfill('receive','{}')"),/permission denied/);
  await assert.rejects(user(B,"select public._b2b_trade_006('list','{}')"),/permission denied/);
  const fulfill = (who:string,cmd:string,p:any) => rpc(who,'b2b_fulfill',cmd,{id,request:token(),...p});
  const migration8 = fs.readFileSync(path.join(root,'supabase/migrations/2026-12-13e_b2b_accounting.sql'),'utf8');
  await db.exec(migration8);
  await db.exec(migration8);
  const check8 = await db.query(fs.readFileSync(path.join(root,'supabase/checks/2026-12-13e_b2b_accounting_checks.sql'),'utf8'));
  assert.deepEqual(Object.values(check8.rows[0] as object),[true,true,true,true,true]);
  const account = (who:string,cmd='list',p:any={}) => rpc(who,'b2b_account',cmd,{id,...p});
  await assert.rejects(anon("select public.b2b_account('list','{}')"),/permission denied/);
  await assert.rejects(user(A,"select * from b2b_invoices"),/permission denied/);
  await assert.rejects(user(B,"select * from b2b_allocations"),/permission denied/);
  assert.equal((await account(third)).error,'unavailable');
  assert.equal((await account(A)).total,0);
  const newer = (await trade(B,'submit',draft)).order;
  await trade(A,'confirm',{...draft,order:newer,revision:1});
  const split = {...ship,order:newer,request:token()};
  assert.equal((await trade(A,'ship',split)).error,'upgrade');
  assert.equal((await fulfill(B,'ship',split)).error,'unavailable');
  const dispatch = await fulfill(A,'ship',split);
  assert.equal(dispatch.state,'backordered',JSON.stringify(dispatch));
  assert.equal((await fulfill(A,'ship',split)).event,dispatch.event);
  const count = {order:newer,revision:3,shipment:dispatch.event,request:token(),
    lines:{[base]:{qty:2,reason:'damaged'},[pack]:{qty:1}}};
  for (const who of [A,third]) assert.equal((await fulfill(who,'receive',count)).error,'unavailable');
  assert.equal((await fulfill(B,'receive',{...count,shipment:detail.history[2].id})).error,'unavailable');
  for (const [qty,error] of [[4,'excess'],[1,'reason_required'],[-1,'invalid']]) {
    assert.equal((await fulfill(B,'receive',{...count,lines:{...count.lines,[base]:{qty}}})).error,error);
  }
  const receipt = await fulfill(B,'receive',count);
  assert.equal(receipt.revision,4,JSON.stringify(receipt));
  assert.equal((await fulfill(B,'receive',count)).replayed,true);
  assert.equal((await fulfill(B,'receive',{...count,revision:4,request:token()})).error,'stale');
  const remaining = await fulfill(A,'ship',{order:newer,revision:4,lines:{[base]:{qty:7},[pack]:{qty:0}}});
  assert.equal(remaining.state,'shipped');
  const counted = await trade(A,'detail',{order:newer});
  assert.equal(counted.lines.find((x:any)=>x.offer===base).received,2);
  assert.deepEqual(counted.receipts[dispatch.event],{event:receipt.event,shortages:{[base]:{qty:1,reason:'damaged'}}});
  assert.equal((await fulfill(B,'receive',{order:newer,revision:5,shipment:remaining.event,
    lines:{[base]:{qty:0,reason:'missing'},[pack]:{qty:0}}})).revision,6);
  // Only the accepted two pieces and one carton are billable. Total loss creates no invoice.
  const sellerView = await account(A);
  assert.equal(sellerView.invoices.length,1);
  const bill = sellerView.invoices[0];
  assert.equal(bill.amount,29.5);
  assert.equal(counted.terms.policy,'received');
  assert.equal(Date.parse(bill.due)-Date.parse(bill.issued),7*86400000);
  assert.notEqual((await account(B)).invoices[0].invoice,bill.invoice);
  const ref = {receipt:receipt.event,revision:1};
  assert.equal((await account(A,'post',{...ref,token:count.request})).error,'origin');
  assert.equal((await account(B,'post',{...ref,token:count.request})).error,'party');
  const customer=token(),supplier=token();
  await db.query('update b2b_relationships set customer=$1,supplier=$2 where id=$3',[customer,supplier,id]);
  assert.equal((await account(A,'post',{...ref,token:split.request,party:supplier})).error,'stale');
  const aPost = await account(A,'post',{...ref,token:split.request,party:customer});
  assert.equal(aPost.invoices[0].party,customer);
  assert.ok(!JSON.stringify(aPost).includes(supplier));
  const bPost = await account(B,'post',{...ref,token:count.request,party:supplier});
  assert.equal(bPost.invoices[0].party,supplier);
  assert.ok(!JSON.stringify(bPost).includes(customer));
  const pay = {...ref,amount:'10.25',method:'cash'};
  assert.equal((await account(A,'report',pay)).error,'unavailable');
  assert.equal((await account(B,'report',{...pay,amount:30})).error,'excess');
  assert.equal((await account(B,'report',pay)).revision,2);
  assert.equal((await account(B,'report',pay)).error,'stale');
  assert.equal((await account(A)).total,29.5);
  assert.equal((await account(A,'post',{...ref,token:split.request,party:customer})).error,'stale');
  const approval = {...ref,revision:2,payment:(await account(A)).invoices[0].payments[0].id};
  assert.equal((await account(B,'accept',approval)).error,'unavailable');
  assert.equal((await account(A,'accept',approval)).revision,3);
  assert.equal((await account(A,'accept',approval)).error,'stale');
  await db.query("update b2b_invoices set due=now()-interval '8 days' where receipt=$1",[ref.receipt]);
  for (const who of [A,B]) {
    const view = await account(who);
    assert.deepEqual(view.aging,[19.25,0,0,0]);
    assert.deepEqual([view.total,view.overdue,view.invoices[0].daysLate],[19.25,19.25,8]);
  }
  assert.equal((await account(B,'report',{...pay,revision:3,amount:19.25})).revision,4);
  const last = (await account(A)).invoices[0].payments[1];
  assert.equal((await account(A,'decline',{...ref,revision:4,payment:last.id})).revision,5);
  assert.equal((await account(B)).total,19.25);
  assert.equal((await account(B,'report',{...pay,revision:5,amount:19.25,method:'card'})).revision,6);
  const replacement = (await account(A)).invoices[0].payments.find((x:any)=>x.status==='pending');
  assert.equal((await account(A,'accept',{...ref,revision:6,payment:replacement.id})).revision,7);
  assert.equal((await account(B)).total,0);
  assert.equal((await account(B,'report',{...pay,revision:7,amount:1})).error,'excess');
  await db.exec(`update products set price_wholesale=1.45 where global_id='${P1}'`);
  const repeat = await trade(B,'repeat',{order,revision});
  assert.equal(repeat.total,41.5);
  assert.equal((await trade(B,'detail',{order})).total_usd,39.5);
  assert.equal((await trade(B,'submit',draft)).error,'requote');
  await connection(A,'close',{id,revision});
  assert.equal((await trade(B,'repeat',{order,revision:revision+1})).error,'unavailable');
  assert.equal((await trade(B,'detail',{order})).history.length,4);
  assert.equal(Number((await db.query<any>("select stock from products where global_id=$1",[P1])).rows[0].stock),100);
});
