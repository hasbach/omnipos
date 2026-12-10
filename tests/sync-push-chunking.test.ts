// Push chunking: dirty rows go up in keyset chunks, each successful chunk is marked synced only for
// rows still at the pushed version (an edit made during the network await stays dirty), a row the
// cloud rejects is isolated by bisection instead of a request per row, and a network/5xx failure stops
// the table without any per-row retries. The Supabase client is a fake that records every upsert.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestApp, seedTenant } from "./helpers/testApp.js";

let app: Awaited<ReturnType<typeof createTestApp>>;
let sync: typeof import("../server/sync.js");
let tenant: number;

type Upsert = { table: string; rows: any[] };
let upserts: Upsert[] = [];
// Decides the cloud's answer to an upsert (default: success).
let onUpsert: (u: Upsert) => any = () => ({ error: null, status: 201 });

function fakeClient(): any {
  return {
    from(table: string) {
      let rows: any[] | null = null;
      const q: any = {
        upsert(payload: any) { rows = (Array.isArray(payload) ? payload : [payload]).map((r: any) => ({ ...r })); return q; },
        update() { return q; }, in() { return q; }, not() { return q; }, is() { return q; },
        then(resolve: any, reject: any) {
          if (!rows) return Promise.resolve({ data: [], error: null }).then(resolve, reject);
          const u = { table, rows };
          upserts.push(u);
          return Promise.resolve(onUpsert(u)).then(resolve, reject);
        },
      };
      return q;
    },
  };
}

const productUpserts = () => upserts.filter((u) => u.table === "products");
const pending = () => sync.countPendingPush(tenant).products ?? 0;
const product = (gid: string) => app.db.prepare("SELECT * FROM products WHERE global_id = ?").get(gid) as any;
let seq = 0;
function seedProducts(count: number, tag = "P"): string[] {
  const gids: string[] = [];
  const ins = app.db.prepare(
    "INSERT INTO products (tenant_id, barcode, name, price, stock, category, global_id, updated_at) VALUES (?, ?, ?, 1, 1, 'x', ?, '2026-01-01 00:00:00')",
  );
  app.db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const g = `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
      ins.run(tenant, `${tag}-${seq}`, `${tag} ${seq}`, g);
      gids.push(g);
    }
  })();
  return gids;
}

before(async () => {
  app = await createTestApp();
  sync = await import("../server/sync.js");
  tenant = seedTenant(app.db, "Chunk Co", "chunk@example.com");
  await sync.pushToCloud(fakeClient(), tenant); // settle the seed rows
});
after(async () => { await app.close(); });
beforeEach(() => {
  upserts = [];
  onUpsert = () => ({ error: null, status: 201 });
  sync.resetPushBackoff();
  sync.resetCloudColumnProbe();
  sync.__setPushChunkSize();
  app.db.prepare("UPDATE products SET last_synced_at = CURRENT_TIMESTAMP WHERE tenant_id = ?").run(tenant);
});

test("a 1,234-row backlog goes up in 3 chunked upserts and every row is marked synced", async () => {
  seedProducts(1234);
  assert.equal(pending(), 1234);
  await sync.pushToCloud(fakeClient(), tenant);
  assert.deepEqual(productUpserts().map((u) => u.rows.length), [500, 500, 234]);
  assert.equal(new Set(productUpserts().flatMap((u) => u.rows.map((r) => r.global_id))).size, 1234, "every row pushed once");
  assert.equal(pending(), 0);
});

test("one poisoned row is isolated by bisection; the others are synced and it stays dirty", async () => {
  const gids = seedProducts(300, "POISON-TEST");
  const bad = gids[137];
  onUpsert = (u) =>
    u.table === "products" && u.rows.some((r) => r.global_id === bad)
      ? { error: { code: "23503", message: "insert or update violates foreign key constraint" }, status: 409 }
      : { error: null, status: 201 };
  await sync.pushToCloud(fakeClient(), tenant);
  const n = productUpserts().length;
  assert.ok(n <= 2 * Math.ceil(Math.log2(300)) + 1, `O(log n) requests, got ${n}`);
  assert.equal(pending(), 1, "only the bad row is left");
  assert.equal(product(bad).last_synced_at, null);
  assert.ok(product(gids[0]).last_synced_at && product(gids[299]).last_synced_at);

  // The table is now in backoff: the next cycle doesn't retry it immediately.
  upserts = [];
  await sync.pushToCloud(fakeClient(), tenant);
  assert.equal(productUpserts().length, 0);
});

test("a network failure makes no per-row requests, leaves every row dirty and backs off", async () => {
  seedProducts(1234);
  onUpsert = (u) => (u.table === "products" ? { error: { message: "TypeError: fetch failed", code: "" }, status: 0 } : { error: null, status: 201 });
  await sync.pushToCloud(fakeClient(), tenant);
  assert.equal(productUpserts().length, 1, "stops at the first failed chunk");
  assert.equal(pending(), 1234);

  upserts = [];
  await sync.pushToCloud(fakeClient(), tenant);
  assert.equal(productUpserts().length, 0, "backoff holds the table");
});

test("a 5xx stops the table the same way", async () => {
  seedProducts(20);
  onUpsert = (u) => (u.table === "products" ? { error: { code: "XX000", message: "internal" }, status: 503 } : { error: null, status: 201 });
  await sync.pushToCloud(fakeClient(), tenant);
  assert.equal(productUpserts().length, 1);
  assert.equal(pending(), 20);
});

test("an edit committed while the upsert is in flight stays dirty and goes up next cycle", async () => {
  const [g] = seedProducts(1, "RACE");
  let raced = false;
  onUpsert = (u) => {
    if (u.table === "products" && !raced) {
      raced = true; // a concurrent sale changes stock during the network await (trigger bumps updated_at)
      app.db.prepare("UPDATE products SET stock = 99 WHERE global_id = ?").run(g);
    }
    return { error: null, status: 201 };
  };
  await sync.pushToCloud(fakeClient(), tenant);
  assert.equal(productUpserts()[0].rows[0].stock, 1, "the in-flight push carried the old stock");
  assert.equal(pending(), 1, "the newer edit is not marked synced");

  upserts = [];
  await sync.pushToCloud(fakeClient(), tenant);
  assert.equal(productUpserts().length, 1);
  assert.equal(productUpserts()[0].rows[0].stock, 99);
  assert.equal(pending(), 0);
});

test("the missing-column retry still strips the column, per chunk", async () => {
  sync.__setPushChunkSize(2);
  seedProducts(5, "COL");
  onUpsert = (u) =>
    u.table === "products" && u.rows.some((r) => "category" in r)
      ? { error: { code: "PGRST204", message: "Could not find the 'category' column of 'products' in the schema cache" }, status: 400 }
      : { error: null, status: 201 };
  await sync.pushToCloud(fakeClient(), tenant);
  const ok = productUpserts().filter((u) => !u.rows.some((r) => "category" in r));
  assert.deepEqual(ok.map((u) => u.rows.length), [2, 2, 1]);
  assert.equal(productUpserts().length, 4, "one rejected attempt, then the column is stripped for every chunk");
  assert.equal(pending(), 0);
});

test("scattered bad rows in chunk 1 never stall the table: later chunks and the good rows around them still sync", async () => {
  const gids = seedProducts(1200, "SCATTER");
  const bad = new Set([3, 47, 90, 141, 188, 230, 277, 333, 402, 471].map((i) => gids[i]));
  onUpsert = (u) =>
    u.table === "products" && u.rows.some((r) => bad.has(r.global_id))
      ? { error: { code: "23503", message: "insert or update violates foreign key constraint" }, status: 409 }
      : { error: null, status: 201 };
  const synced = (i: number) => !!product(gids[i]).last_synced_at;

  // Cycle 1: the split budget runs out inside chunk 1, but chunks 2 and 3 still go up whole.
  await sync.pushToCloud(fakeClient(), tenant);
  const first = productUpserts().length;
  assert.ok(first <= 3 + 64 + 1, `bounded requests, got ${first}`);
  for (let i = 500; i < 1200; i++) assert.ok(synced(i), `row ${i} (chunk 2/3) synced in cycle 1`);

  // Later cycles (backoff elapsed) finish chunk 1: isolated bad rows are held back, so each cycle makes progress.
  let cycles = 1;
  while (pending() > bad.size && cycles < 4) {
    sync.resetPushBackoff(); // let the backoff elapse
    cycles++;
    upserts = [];
    await sync.pushToCloud(fakeClient(), tenant);
    assert.ok(productUpserts().length <= 3 + 64 + 1, `bounded requests, got ${productUpserts().length}`);
  }
  assert.equal(pending(), bad.size, `only the bad rows are left after ${cycles} cycles`);
  for (const g of bad) assert.equal(product(g).last_synced_at, null);

  // Steady state: the known-bad rows are retried on their own, not re-bisected inside a 500-row chunk.
  sync.resetPushBackoff();
  upserts = [];
  await sync.pushToCloud(fakeClient(), tenant);
  assert.ok(productUpserts().length <= 2 * bad.size, `got ${productUpserts().length}`);
  assert.ok(productUpserts().every((u) => u.rows.every((r) => bad.has(r.global_id))), "only the bad rows are retried");
  assert.equal(pending(), bad.size);
});
