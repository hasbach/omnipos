// PRODUCTS_UPDATED stock deltas: after a sale, refund, deleted invoice or stock correction the server
// broadcasts { stock: [{ id, stock, cost, cost_lbp, updated_at }] } for every touched product (a sold bundle's
// components included), read after commit, so registers patch those rows instead of re-downloading
// the whole catalog. Events without the payload still mean "refetch everything".
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestApp, seedTenant, seedProduct } from "./helpers/testApp.js";
import { createCoalescedRefresh, applyStockPatch } from "../src/lib/posRefresh.js";

let app: Awaited<ReturnType<typeof createTestApp>>;
let tenantId: number;
const notices: Array<{ data: any; tenantId: number }> = [];

before(async () => {
  app = await createTestApp({ broadcast: (data, t) => notices.push({ data, tenantId: t }) });
  tenantId = seedTenant(app.db, "Delta Co", "delta-co@example.com");
});
after(async () => { await app.close(); });
beforeEach(() => { notices.length = 0; });

const cash = (amount: number) => [{ amount, method: "cash", currency: "USD", exchange_rate: 1 }];
const productEvents = () => notices.filter(n => n.data.type === "PRODUCTS_UPDATED");
// The single PRODUCTS_UPDATED event since the last reset, checked against the DB: it must list exactly
// `ids`, each with its current (post-commit) stock, cost, cost_lbp and updated_at.
function assertStockEvent(ids: number[]) {
  const events = productEvents();
  assert.equal(events.length, 1, JSON.stringify(notices));
  assert.equal(events[0].tenantId, tenantId);
  const stock = events[0].data.stock as any[];
  assert.ok(Array.isArray(stock), "PRODUCTS_UPDATED carries a stock payload");
  assert.deepEqual(stock.map(s => s.id).sort((a, b) => a - b), [...ids].sort((a, b) => a - b));
  for (const s of stock) {
    const row = app.db.prepare("SELECT stock, cost, cost_lbp, updated_at FROM products WHERE id = ?").get(s.id) as any;
    assert.equal(s.stock, row.stock, `stock of product ${s.id}`);
    assert.equal(s.cost, row.cost, `cost of product ${s.id}`);
    assert.equal(s.cost_lbp, row.cost_lbp, `cost_lbp of product ${s.id}`);
    assert.equal(s.updated_at, row.updated_at, `updated_at of product ${s.id}`);
  }
  return stock;
}

test("a sale with a bundle broadcasts the post-sale stock of every line and bundle component", async () => {
  const loose = seedProduct(app.db, tenantId, { barcode: "DL-1", name: "Loose", price: 2, stock: 30 });
  const partA = seedProduct(app.db, tenantId, { barcode: "DL-2", name: "Part A", price: 5, stock: 20 });
  const partB = seedProduct(app.db, tenantId, { barcode: "DL-3", name: "Part B", price: 3, stock: 20 });
  const bundle = await app.api("POST", "/api/products", { tenantId, body: {
    name: "Combo", price: 7, category: "Deals", currency: "USD", unit: "pcs", barcodes: ["DL-B"],
    is_bundle: 1, bundle_items: [{ component_id: partA, quantity: 1 }, { component_id: partB, quantity: 2 }],
  } });
  assert.equal(bundle.status, 200, JSON.stringify(bundle.body));
  notices.length = 0;

  const sale = await app.api("POST", "/api/transactions", { tenantId, body: {
    type: "sale", items: [{ id: loose, quantity: 3 }, { id: bundle.body.id, quantity: 2 }],
    currency: "USD", exchange_rate: 1, payments: cash(20) } });
  assert.equal(sale.status, 200, JSON.stringify(sale.body));
  const stock = assertStockEvent([loose, partA, partB]);
  const byId = new Map(stock.map(s => [s.id, s.stock]));
  assert.equal(byId.get(loose), 27);
  assert.equal(byId.get(partA), 18);
  assert.equal(byId.get(partB), 16);

  // Refund one loose item: the refund's PRODUCTS_UPDATED carries the restocked count.
  notices.length = 0;
  const refund = await app.api("POST", "/api/transactions", { tenantId, body: {
    type: "refund", original_transaction_id: sale.body.id, items: [{ id: loose, quantity: 1 }],
    currency: "USD", exchange_rate: 1, payments: cash(2) } });
  assert.equal(refund.status, 200, JSON.stringify(refund.body));
  assert.equal(assertStockEvent([loose])[0].stock, 28);
});

test("deleting (voiding) an invoice broadcasts the restored stock", async () => {
  const p = seedProduct(app.db, tenantId, { barcode: "DL-4", name: "Voided", price: 4, stock: 10 });
  const sale = await app.api("POST", "/api/transactions", { tenantId, body: {
    type: "sale", items: [{ id: p, quantity: 4 }], currency: "USD", exchange_rate: 1, payments: cash(16) } });
  assert.equal(sale.status, 200, JSON.stringify(sale.body));
  notices.length = 0;
  const del = await app.api("DELETE", `/api/transactions/${sale.body.id}`, { tenantId });
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal(assertStockEvent([p])[0].stock, 10);
});

test("a purchase and its deletion broadcast the re-blended cost with the stock", async () => {
  const p = seedProduct(app.db, tenantId, { barcode: "DL-8", name: "Bought", price: 3, stock: 10 });
  app.db.prepare("UPDATE products SET cost = 1 WHERE id = ?").run(p);
  notices.length = 0;
  const purchase = await app.api("POST", "/api/transactions", { tenantId, body: {
    type: "purchase", items: [{ id: p, quantity: 10, price: 2 }], currency: "USD", exchange_rate: 1, payments: [] } });
  assert.equal(purchase.status, 200, JSON.stringify(purchase.body));
  const [bought] = assertStockEvent([p]);
  assert.equal(bought.stock, 20);
  assert.equal(bought.cost, 1.5, "WAC of 10 @ 1.00 and 10 @ 2.00");

  notices.length = 0;
  const del = await app.api("DELETE", `/api/transactions/${purchase.body.id}`, { tenantId });
  assert.equal(del.status, 200, JSON.stringify(del.body));
  const [restored] = assertStockEvent([p]);
  assert.equal(restored.stock, 10);
  assert.equal(restored.cost, 1, "deleting the purchase reverses the blended cost");
});

test("stock adjust and bulk adjust broadcast only the changed products", async () => {
  const p = seedProduct(app.db, tenantId, { barcode: "DL-5", name: "Counted", price: 1, stock: 5 });
  const adj = await app.api("POST", "/api/stock/adjust", { tenantId, body: { product_id: p, new_qty: 9, reason: "count" } });
  assert.equal(adj.status, 200, JSON.stringify(adj.body));
  assert.equal(assertStockEvent([p])[0].stock, 9);

  const neg = seedProduct(app.db, tenantId, { barcode: "DL-6", name: "Negative", price: 1, stock: -2 });
  const already = seedProduct(app.db, tenantId, { barcode: "DL-7", name: "Already zero", price: 1, stock: 0 });
  notices.length = 0;
  const bulk = await app.api("POST", "/api/stock/bulk-adjust", { tenantId, body: { product_ids: [neg, already], new_qty: 0, reason: "zero" } });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.body));
  assert.equal(bulk.body.updated, 1);
  assert.equal(assertStockEvent([neg])[0].stock, 0);
});

test("applyStockPatch patches listed rows and keeps the array when nothing matches", () => {
  const list = [{ id: 1, stock: 5, name: "a", updated_at: "x" }, { id: 2, stock: 7, name: "b", updated_at: "y" }];
  const next = applyStockPatch(list, [{ id: 2, stock: 3, updated_at: "z" }]);
  assert.notEqual(next, list);
  assert.equal(next[0], list[0]);
  assert.deepEqual(next[1], { id: 2, stock: 3, name: "b", updated_at: "z" });
  assert.equal(applyStockPatch(list, [{ id: 99, stock: 1 }]), list);
  const costed = applyStockPatch([{ id: 3, stock: 1, cost: 1, cost_lbp: 89500 }], [{ id: 3, stock: 11, cost: 1.5, cost_lbp: 134250 }]);
  assert.deepEqual(costed[0], { id: 3, stock: 11, cost: 1.5, cost_lbp: 134250 });
  assert.equal(applyStockPatch(list, []), list);
});

test("createCoalescedRefresh collapses a burst into one load and queues one more while in flight", async () => {
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
  let calls = 0;
  let release: (() => void) | null = null;
  const r = createCoalescedRefresh(() => { calls++; return new Promise<void>(res => { release = res; }); }, 10);
  r.schedule(); r.schedule(); r.schedule();
  await wait(30);
  assert.equal(calls, 1, "a burst runs one load");
  r.schedule(); r.schedule(); // while the first load is still in flight
  await wait(30);
  assert.equal(calls, 1, "no parallel load");
  release!();
  await wait(30);
  assert.equal(calls, 2, "exactly one follow-up load after the in-flight one");
  release!();
  r.schedule(); r.cancel();
  await wait(30);
  assert.equal(calls, 2, "cancel drops a pending run");
});
