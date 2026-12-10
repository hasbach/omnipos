// Lookup indexes on the local SQLite database: global_id on every synced table (sync push marks, pull
// upserts and FK translation look rows up by it), the importer's products barcode / LOWER(name)
// matching, and created_at ranges on cash_flow / payments. Plus the connection pragmas.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestApp, seedTenant } from "./helpers/testApp.js";

let app: Awaited<ReturnType<typeof createTestApp>>;
let tenantId: number;

before(async () => {
  app = await createTestApp();
  tenantId = seedTenant(app.db, "Index Co", "index-co@example.com");
});
after(async () => { await app.close(); });

const plan = (sql: string, ...params: any[]) =>
  (app.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as any[]).map((r) => r.detail).join(" | ");

const SYNCED = [
  "products", "transactions", "transaction_items", "payments", "stakeholders", "product_barcodes", "product_units",
  "cash_flow", "archived_transactions", "archived_transaction_items", "archived_payments", "archived_cash_flow",
];

test("every synced and archived table has a non-unique global_id index used by sync lookups", () => {
  for (const t of SYNCED) {
    const idx = (app.db.prepare(`PRAGMA index_list(${t})`).all() as any[]).find((i) => i.name === `idx_${t}_global_id`);
    assert.ok(idx, `${t} has idx_${t}_global_id`);
    assert.equal(idx.unique, 0, `${t}'s global_id index is not unique`);
    assert.match(plan(`UPDATE ${t} SET last_synced_at = CURRENT_TIMESTAMP WHERE global_id = ?`, "x"), new RegExp(`idx_${t}_global_id`));
    assert.match(plan(`SELECT rowid FROM ${t} WHERE global_id = ?`, "x"), new RegExp(`idx_${t}_global_id`));
  }
  assert.match(plan("SELECT id FROM products WHERE global_id = ? AND tenant_id = ?", "x", tenantId), /idx_products_global_id/);
  // Local-only tables are left alone.
  assert.equal((app.db.prepare("PRAGMA index_list(sync_tombstones)").all() as any[]).some((i) => i.name === "idx_sync_tombstones_global_id"), false);
});

test("duplicate global_ids (legacy data) are still accepted", () => {
  const ins = app.db.prepare("INSERT INTO stakeholders (tenant_id, name, type, global_id) VALUES (?, ?, 'customer', ?)");
  ins.run(tenantId, "Dup A", "dup-gid");
  assert.doesNotThrow(() => ins.run(tenantId, "Dup B", "dup-gid"));
  assert.equal((app.db.prepare("SELECT COUNT(*) n FROM stakeholders WHERE global_id = 'dup-gid'").get() as any).n, 2);
});

test("importer barcode and case-insensitive name matching use the products indexes", () => {
  assert.match(plan("SELECT * FROM products WHERE tenant_id = ? AND barcode = ?", tenantId, "1"), /idx_products_tenant_barcode/);
  assert.match(plan("SELECT * FROM products WHERE tenant_id = ? AND LOWER(name) = LOWER(?)", tenantId, "x"), /idx_products_tenant_lower_name/);
});

test("cash_flow and payments created_at ranges use the new indexes", () => {
  assert.match(plan("SELECT * FROM cash_flow WHERE tenant_id = ? AND created_at >= ?", tenantId, "2026-01-01"), /idx_cf_tenant_created/);
  assert.match(plan("SELECT * FROM archived_cash_flow WHERE tenant_id = ? AND created_at >= ?", tenantId, "2026-01-01"), /idx_acf_tenant_created/);
  assert.match(plan("SELECT * FROM payments WHERE created_at >= ? AND created_at < ?", "2026-01-01", "2026-01-02"), /idx_pay_created/);
  assert.match(plan("SELECT * FROM archived_payments WHERE created_at >= ? AND created_at < ?", "2026-01-01", "2026-01-02"), /idx_apay_created/);
});

test("connection pragmas: bigger page cache, in-memory temp store", () => {
  assert.equal(app.db.pragma("cache_size", { simple: true }), -32000);
  assert.equal(app.db.pragma("temp_store", { simple: true }), 2);
});

test("import dry-run still matches by barcode and name and reports conflicts", async () => {
  const p1 = app.db.prepare("INSERT INTO products (tenant_id, barcode, name, price, stock) VALUES (?, ?, ?, 1, 0)");
  const soap = Number(p1.run(tenantId, "IDX-1", "Index Soap").lastInsertRowid);
  const shampoo = Number(p1.run(tenantId, "IDX-2", "Index Shampoo").lastInsertRowid);
  p1.run(tenantId, "IDX-3", "Index Gel");
  const res = await app.api("POST", "/api/import/products", {
    tenantId,
    body: { mode: "upsert", dry_run: true, rows: [
      { barcode: "IDX-1", name: "Index Soap", price: 2 },             // matched by barcode -> update
      { name: "INDEX SHAMPOO", price: 3 },                           // no barcode, matched by LOWER(name) -> update
      { barcode: "IDX-NEW", barcodes: "IDX-1", name: "x", price: 1 }, // IDX-1 already used earlier in the file
      { barcode: "IDX-3", barcodes: "IDX-2", name: "Gel", price: 1 }, // matched IDX-3, but IDX-2 is another product's
      { barcode: "IDX-NEW2", name: "Brand New", price: 1 },          // nothing matches -> create
    ] },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const r = res.body.results;
  assert.deepEqual(r.map((x: any) => x.action), ["update", "update", "error", "error", "create"], JSON.stringify(res.body));
  assert.equal(r[0].id, soap);
  assert.equal(r[1].id, shampoo);
  assert.ok(res.body.errors.some((e: any) => e.row === 3 && e.code === "DUPLICATE_IN_FILE"), JSON.stringify(res.body.errors));
  assert.ok(res.body.errors.some((e: any) => e.row === 4 && e.code === "BARCODE_TAKEN"), JSON.stringify(res.body.errors));
});
