// Two-phase incremental pull (egress): once a table has a synced_at cursor, its pages are slim
// (global_id, updated_at, synced_at[, deleted_at][, parent embed]) and only rows this register does not
// already hold in that version - and could take - are fetched in full with `.in('global_id', ...)`.
// Covers: echo/overlap rows fetch nothing, mixed pages fetch only what changed (applied in keyset order),
// deferred children still hold the cursor, a phase-2 error leaves the cursor alone, a row changed between
// the phases, dirty-row protection, deleted products, and the unchanged first-pull / updated_at paths.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestApp, seedTenant } from "./helpers/testApp.js";

let app: Awaited<ReturnType<typeof createTestApp>>;
let sync: typeof import("../server/sync.js");
let tenant: number;
const GID = "bbbbbbbb-0000-4000-8000-000000000002";

type Req = { table: string; select: string; filters: Array<[string, string, any]> };
let requests: Req[] = [];
let cloud: Record<string, any[]> = {};
let cloudHasSyncedAt = true;
let fetchError: any = null; // returned by phase-2 (`.in('global_id')`) requests
let afterSlim: ((req: Req) => void) | null = null;

const ms = (v: any) => Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(String(v)) ? String(v) : String(v) + "Z");
const sat = (r: any) => r.synced_at ?? new Date(ms(r.updated_at)).toISOString();

// In-memory PostgREST: honours the column list (so a slim page really is slim), keyset filters,
// `.in`, the parent embed and the tenant filter.
function makeFake() {
  return {
    from(table: string) {
      const req: Req = { table, select: "*", filters: [] };
      const orderCols: string[] = [];
      let limit = Infinity;
      const q: any = {
        select(cols: string) { req.select = cols; return q; },
        gte(c: string, v: any) { req.filters.push(["gte", c, v]); return q; },
        or(expr: string) { req.filters.push(["or", "", expr]); return q; },
        eq(c: string, v: any) { req.filters.push(["eq", c, v]); return q; },
        in(c: string, v: any) { req.filters.push(["in", c, v]); return q; },
        order(c: string) { orderCols.push(c); return q; },
        limit(n: number) { limit = n; return q; },
        then(resolve: any, reject: any) {
          requests.push(req);
          const done = (v: any) => Promise.resolve(v).then(resolve, reject);
          const usesSyncedAt = orderCols.includes("synced_at") || req.filters.some(([, c, v]) => c === "synced_at" || /synced_at/.test(String(v)));
          if (usesSyncedAt && !cloudHasSyncedAt) return done({ data: null, error: { code: "42703", message: 'column "synced_at" does not exist' } });
          if (fetchError && req.filters.some(([op, c]) => op === "in" && c === "global_id")) return done({ data: null, error: fetchError });
          const col = orderCols[0] === "updated_at" ? "updated_at" : "synced_at";
          const val = (r: any) => (col === "synced_at" ? sat(r) : r.updated_at);
          let rows = [...(cloud[table] || [])];
          for (const [op, c, v] of req.filters) {
            if (op === "gte") rows = rows.filter((r) => ms(val(r)) >= ms(v));
            else if (op === "in") rows = rows.filter((r) => v.includes(r[c]));
            else if (op === "or") {
              const m = /^(\w+)\.gt\.(.+?),and\(\1\.eq\.(.+?),global_id\.gt\.(.+)\)$/.exec(v)!;
              rows = rows.filter((r) => ms(val(r)) > ms(m[2]) || (ms(val(r)) === ms(m[3]) && String(r.global_id) > m[4]));
            } else if (op === "eq") {
              rows = c.includes(".") ? rows.filter((r) => r.__tenant === v) : rows.filter((r) => r[c] === v);
            }
          }
          rows.sort((a, b) => ms(val(a)) - ms(val(b)) || String(a.global_id).localeCompare(String(b.global_id)));
          const embed = (req.select.match(/(\w+)!inner/) || [])[1];
          const cols = req.select.trim().startsWith("*") ? null : req.select.split(",").map((s) => s.trim()).filter((s) => !s.includes("!inner"));
          rows = rows.slice(0, limit).map((r) => {
            const o: any = { ...r };
            delete o.__tenant;
            if (cloudHasSyncedAt) o.synced_at = sat(r); else delete o.synced_at;
            const out: any = cols ? Object.fromEntries(cols.map((k) => [k, o[k] ?? null])) : o;
            if (embed) out[embed] = { tenant_id: r.__tenant };
            return out;
          });
          const res = done({ data: rows, error: null });
          if (cols) afterSlim?.(req);
          return res;
        },
      };
      return q;
    },
  } as any;
}

const pages = (table: string) => requests.filter((r) => r.table === table && !r.filters.some(([op, c]) => op === "in" && c === "global_id"));
const fetches = (table: string) => requests.filter((r) => r.table === table && r.filters.some(([op, c]) => op === "in" && c === "global_id"));
const fetchedIds = (table: string) => fetches(table).flatMap((r) => r.filters.find(([op]) => op === "in")![2]);
const cursor = (table: string) => app.db.prepare("SELECT synced_at, global_id FROM sync_cursor WHERE tenant_id = ? AND table_name = ?").get(tenant, table) as any;
let n = 0;
const uuid = () => `00000000-0000-4000-9000-${String(++n).padStart(12, "0")}`;
const product = (gid: string, name: string, updated: string, extra: any = {}) => ({
  global_id: gid, tenant_id: GID, barcode: `TP-${gid.slice(-6)}`, name, price: 1, stock: 1, category: "x", updated_at: updated, ...extra,
});
const localProduct = (gid: string) => app.db.prepare("SELECT * FROM products WHERE global_id = ?").get(gid) as any;
const pull = (tables: string[]) => sync.pullFromCloud(makeFake(), tenant, GID, tables);
// Stamps inside the orphan-defer window (24 h), spaced well beyond the 2-minute cursor overlap.
const BASE = Date.now() - 6 * 60 * 60 * 1000;
const at = (minutes: number) => new Date(BASE + minutes * 60_000).toISOString().replace("Z", "");

before(async () => {
  app = await createTestApp();
  sync = await import("../server/sync.js");
  tenant = seedTenant(app.db, "Two Phase Co", "twophase@example.com");
  app.db.prepare("UPDATE tenants SET global_id = ? WHERE id = ?").run(GID, tenant);
});
after(async () => { await app.close(); });
beforeEach(() => {
  requests = []; cloud = {}; cloudHasSyncedAt = true; fetchError = null; afterSlim = null;
  sync.resetEmbedProbe(); sync.resetSyncedAtProbe(); sync.clearSyncCursors(); sync.__setPullPageSize();
});

test("first pull (no cursor) pages full rows; the next pull is slim and fetches nothing for held rows", async () => {
  const ids = [uuid(), uuid(), uuid()];
  cloud.products = ids.map((g, i) => product(g, `Echo-${i}`, at(i)));
  await pull(["products"]);
  assert.equal(pages("products").length, 1);
  assert.equal(pages("products")[0].select, "*", "first pull: full rows in one request, as before");
  assert.equal(fetches("products").length, 0);
  for (const g of ids) assert.ok(localProduct(g));
  const firstCursor = cursor("products");
  assert.equal(firstCursor.global_id, ids[2]);

  // The same rows come back (overlap / this register's own pushes): one slim page, no phase 2.
  requests = [];
  const before = sync.getRequestCounts().pull;
  const result = await pull(["products"]);
  assert.equal(pages("products").length, 1);
  assert.doesNotMatch(pages("products")[0].select, /\*/, "slim columns only");
  assert.match(pages("products")[0].select, /global_id/);
  assert.equal(fetches("products").length, 0, "held rows are never fetched in full");
  assert.equal(sync.getRequestCounts().pull - before, 1);
  assert.deepEqual(result.products, { inserted: 0, updated: 0 });
  assert.deepEqual(cursor("products"), firstCursor, "cursor stays at the page end");
});

test("an echo of this register's own push is skipped without a full fetch, and the cursor advances", async () => {
  const seed = uuid();
  cloud.products = [product(seed, "Seed", at(10))];
  await pull(["products"]); // sets the cursor
  // A local sale-time edit pushed by this register: the cloud copy carries our updated_at verbatim.
  const mine = uuid();
  app.db.prepare("INSERT INTO products (tenant_id, barcode, name, price, stock, category, global_id) VALUES (?, 'TP-MINE', 'Mine', 1, 5, 'x', ?)").run(tenant, mine);
  app.db.prepare("UPDATE products SET last_synced_at = datetime(updated_at, '+1 second') WHERE global_id = ?").run(mine);
  const stamp = (localProduct(mine).updated_at as string).replace(" ", "T");
  cloud.products.push(product(mine, "Mine", stamp, { barcode: "TP-MINE", stock: 5, synced_at: new Date(BASE + 20 * 60_000).toISOString() }));
  requests = [];
  await pull(["products"]);
  assert.equal(fetches("products").length, 0);
  assert.equal(cursor("products").global_id, mine, "cursor moves to the page end");
  assert.equal(localProduct(mine).stock, 5);
});

test("a mixed page fetches only new and changed rows, in chunks, applied in keyset order", async () => {
  sync.__setPullPageSize(3);
  const held = [uuid(), uuid()];
  cloud.products = held.map((g, i) => product(g, `Held-${i}`, at(30 + i)));
  await pull(["products"]);
  requests = [];
  const changed = held[1];
  cloud.products[1] = product(changed, "Held-1 changed", at(40));
  const fresh = [uuid(), uuid(), uuid()];
  cloud.products.push(...fresh.map((g, i) => product(g, `Fresh-${i}`, at(41 + i))));
  await pull(["products"]);
  assert.deepEqual(new Set(fetchedIds("products")), new Set([changed, ...fresh]), "the unchanged row is not fetched");
  assert.ok(!fetchedIds("products").includes(held[0]));
  assert.equal(localProduct(changed).name, "Held-1 changed");
  for (const g of fresh) assert.ok(localProduct(g), "new row stored");
  assert.equal(cursor("products").global_id, fresh[2]);
  // Every phase-2 request asks for ids of ONE slim page only.
  for (const f of fetches("products")) assert.ok(f.filters.find(([op]) => op === "in")![2].length <= 3);
});

test("a child whose parent is unknown is still deferred: the cursor stops before it", async () => {
  const txKnown = uuid();
  app.db.prepare("INSERT INTO transactions (tenant_id, total_amount, currency, exchange_rate, global_id) VALUES (?, 1, 'USD', 1, ?)").run(tenant, txKnown);
  const p0 = uuid();
  cloud.payments = [{ global_id: p0, transaction_id: txKnown, amount: 1, method: "cash", currency: "USD", exchange_rate: 1, updated_at: at(50), __tenant: GID }];
  await pull(["payments"]);
  assert.equal(cursor("payments").global_id, p0);

  const txLate = uuid();
  const pA = uuid(), pB = uuid(), pC = uuid();
  cloud.payments.push(
    { global_id: pA, transaction_id: txKnown, amount: 2, method: "cash", currency: "USD", exchange_rate: 1, updated_at: at(60), __tenant: GID },
    { global_id: pB, transaction_id: txLate, amount: 3, method: "cash", currency: "USD", exchange_rate: 1, updated_at: at(61), __tenant: GID },
    { global_id: pC, transaction_id: txKnown, amount: 4, method: "cash", currency: "USD", exchange_rate: 1, updated_at: at(62), __tenant: GID },
  );
  requests = [];
  await pull(["payments"]);
  assert.match(pages("payments")[0].select, /transactions!inner\(tenant_id\)/, "slim page keeps the tenant embed");
  assert.match(fetches("payments")[0].select, /^\*, transactions!inner\(tenant_id\)$/);
  assert.ok(!fetchedIds("payments").includes(p0), "held child not fetched");
  assert.equal(cursor("payments").global_id, pA, "cursor stops just before the deferred child");
  assert.equal(app.db.prepare("SELECT COUNT(*) c FROM payments WHERE global_id = ?").get(pB).c, 0);
  const stored = app.db.prepare("SELECT * FROM payments WHERE global_id = ?").get(pA) as any;
  assert.ok(stored && !("transactions" in stored), "embedded parent object is never written");

  // The parent arrives: the next pull applies the deferred child.
  app.db.prepare("INSERT INTO transactions (tenant_id, total_amount, currency, exchange_rate, global_id) VALUES (?, 1, 'USD', 1, ?)").run(tenant, txLate);
  await pull(["payments"]);
  assert.equal(app.db.prepare("SELECT COUNT(*) c FROM payments WHERE global_id = ?").get(pB).c, 1);
  assert.equal(cursor("payments").global_id, pC);
});

test("a phase-2 error leaves the cursor unchanged and the next pull retries", async () => {
  const seed = uuid();
  cloud.products = [product(seed, "Seed", at(70))];
  await pull(["products"]);
  const before = cursor("products");
  const g = uuid();
  cloud.products.push(product(g, "After error", at(80)));
  fetchError = { code: "XX000", message: "boom" };
  await pull(["products"]);
  assert.equal(localProduct(g), undefined);
  assert.deepEqual(cursor("products"), before, "the cursor is not moved past an unfetched row");
  fetchError = null;
  await pull(["products"]);
  assert.equal(localProduct(g).name, "After error");
  assert.equal(cursor("products").global_id, g);
});

test("a row changed between the phases is applied in its newer version and re-checked next cycle", async () => {
  const seed = uuid();
  cloud.products = [product(seed, "Seed", at(90))];
  await pull(["products"]);
  const g = uuid();
  cloud.products.push(product(g, "v1", at(100)));
  afterSlim = () => {
    afterSlim = null;
    cloud.products = cloud.products.map((r) => (r.global_id === g ? product(g, "v2", at(110)) : r));
  };
  await pull(["products"]);
  assert.equal(localProduct(g).name, "v2", "newer version applied");
  assert.equal(cursor("products").synced_at, new Date(ms(at(100))).toISOString(), "cursor = the slim page end, not the newer stamp");
  requests = [];
  await pull(["products"]);
  assert.equal(pages("products").length, 1, "the newer stamp is read again");
  assert.equal(fetches("products").length, 0, "and skipped: that version is held");
});

test("dirty local rows are not fetched or overwritten; a cloud product deletion still wins", async () => {
  const seed = uuid();
  cloud.products = [product(seed, "Seed", at(120))];
  await pull(["products"]);
  const dirty = uuid(), deleted = uuid();
  for (const [g, b] of [[dirty, "TP-DIRTY"], [deleted, "TP-DEL"]]) {
    app.db.prepare("INSERT INTO products (tenant_id, barcode, name, price, stock, category, global_id) VALUES (?, ?, 'Local edit', 1, 1, 'x', ?)").run(tenant, b, g);
    app.db.prepare("UPDATE products SET last_synced_at = NULL WHERE global_id = ?").run(g); // never pushed
  }
  cloud.products.push(product(dirty, "Cloud copy", at(130), { barcode: "TP-DIRTY" }));
  cloud.products.push(product(deleted, "Cloud deleted", at(131), { barcode: "TP-DEL", deleted_at: at(131) }));
  requests = [];
  await pull(["products"]);
  assert.match(pages("products")[0].select, /deleted_at/);
  assert.deepEqual(fetchedIds("products"), [deleted], "the pending local edit is not fetched");
  assert.equal(localProduct(dirty).name, "Local edit");
  assert.equal(localProduct(dirty).last_synced_at, null);
  assert.equal(localProduct(deleted), undefined, "deleted locally");
  assert.ok(sync.isTombstoned("products", deleted));
});

test("without a cloud synced_at the updated_at fallback still pages full rows", async () => {
  cloudHasSyncedAt = false;
  const g = uuid();
  // (newer than every clean local row, so it is past the fallback updated_at cursor)
  cloud.products = [product(g, "Fallback", new Date(Date.now() + 60_000).toISOString().replace("Z", ""))];
  app.db.prepare("INSERT INTO sync_cursor (tenant_id, table_name, synced_at, global_id) VALUES (?, 'products', ?, '')").run(tenant, new Date(BASE).toISOString());
  await pull(["products"]);
  assert.equal(localProduct(g).name, "Fallback");
  assert.equal(fetches("products").length, 0);
  assert.ok(requests.some((r) => r.select === "*"), "the updated_at pull selects full rows");
});
