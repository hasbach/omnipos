// GET /api/reports/daily computes `changed_after_close` and `window_widened` for the whole list in
// a few set-based queries instead of running computeChanges (a full breakdown rebuild) per report.
// The detail endpoint still runs computeChanges, so it is the oracle: for every report the list's
// flags must equal the detail's `changes.changed` / `changes.window_widened`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestApp, seedTenant, seedProduct } from "./helpers/testApp.js";

let app: Awaited<ReturnType<typeof createTestApp>>;
before(async () => {
  app = await createTestApp();
});
after(async () => {
  await app.close();
});

const RATE = 90000;

async function seedTenantWithProduct(name: string, email: string) {
  const tenantId = seedTenant(app.db, name, email);
  app.db.prepare("INSERT INTO currencies (tenant_id, code, symbol, rate, is_default) VALUES (?, 'LBP', 'LL', ?, 0)").run(tenantId, RATE);
  const productId = seedProduct(app.db, tenantId, { barcode: `FLAGS-${tenantId}`, name: "Widget", price: 10, stock: 1000 });
  const userId = (app.db.prepare("SELECT id FROM users WHERE tenant_id = ? LIMIT 1").get(tenantId) as any).id;
  return { tenantId, productId, userId };
}

// One business day `day` (2026-01-<day>): sales and cash movements pinned to 10:00, the settlement
// pinned to 20:00, so every window is (previous settlement, this settlement].
async function tradeAndSettle(t: Awaited<ReturnType<typeof seedTenantWithProduct>>, day: number) {
  const dd = String(day).padStart(2, "0");
  const at = `2026-01-${dd} 10:00:00`;
  const closeAt = `2026-01-${dd} 20:00:00`;
  const sales: number[] = [];
  const sell = async (qty: number, payments: any[]) => {
    const r = await app.api("POST", "/api/transactions", {
      tenantId: t.tenantId,
      body: { type: "sale", items: [{ id: t.productId, quantity: qty }], currency: "USD", exchange_rate: 1, payments },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    app.db.prepare("UPDATE transactions SET created_at = ? WHERE id = ?").run(at, r.body.id);
    app.db.prepare("UPDATE payments SET created_at = ? WHERE transaction_id = ?").run(at, r.body.id);
    sales.push(r.body.id);
  };
  await sell(3, [{ amount: 30, method: "cash", currency: "USD", exchange_rate: 1 }]);
  await sell(1, [{ amount: 10, method: "card", currency: "USD", exchange_rate: 1 }]);
  await sell(1, [{ amount: 10 * RATE, method: "cash", currency: "LBP", exchange_rate: RATE }]);
  for (const [type, amount] of [["in", 5], ["out", 2]] as const) {
    const r = await app.api("POST", "/api/cash-flow", { tenantId: t.tenantId, body: { type, amount, currency: "USD", exchange_rate: 1, reason: "x" } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  app.db.prepare("UPDATE cash_flow SET created_at = ? WHERE tenant_id = ?").run(at, t.tenantId);

  const r = await app.api("POST", "/api/tenant/settlement", {
    tenantId: t.tenantId,
    body: { user_id: t.userId, counted: [{ currency: "USD", amount: 43, rate: 1 }], notes: `day ${day}` },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const reportId = r.body.report_id as number;
  app.db.prepare("UPDATE daily_reports SET created_at = ?, settled_at = ?, date = ? WHERE id = ?").run(closeAt, closeAt, `2026-01-${dd}`, reportId);
  return { reportId, sales };
}

const snapshotOf = (id: number) => JSON.parse((app.db.prepare("SELECT snapshot_json FROM daily_reports WHERE id = ?").get(id) as any).snapshot_json);
const writeSnapshot = (id: number, snap: any) => app.db.prepare("UPDATE daily_reports SET snapshot_json = ? WHERE id = ?").run(JSON.stringify(snap), id);

async function assertListMatchesDetail(tenantId: number) {
  const list = await app.api("GET", "/api/reports/daily", { tenantId });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const flags = new Map<number, { changed: boolean; widened: boolean }>();
  for (const row of list.body as any[]) {
    assert.equal("snapshot_json" in row, false, "the list no longer ships the snapshot");
    const d = await app.api("GET", `/api/settlements/${row.id}`, { tenantId });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal(row.changed_after_close, d.body.changes.changed, `report ${row.id} changed_after_close`);
    assert.equal(row.window_widened, d.body.changes.window_widened, `report ${row.id} window_widened`);
    assert.equal(row.changed_after_close, d.body.report.changed_after_close);
    flags.set(row.id, { changed: row.changed_after_close, widened: row.window_widened });
  }
  return flags;
}

test("list flags match the computeChanges-based detail flags for every settlement", async () => {
  const t = await seedTenantWithProduct("List Flags Co", "list-flags@example.com");
  const days: Awaited<ReturnType<typeof tradeAndSettle>>[] = [];
  for (let d = 1; d <= 7; d++) days.push(await tradeAndSettle(t, d));
  const [untouched, edited, latePay, widened, tamperedSales, tamperedOpening, tamperedExpected] = days;

  // A legacy report: no snapshot and no linked archive rows.
  app.db.prepare(`
    INSERT INTO daily_reports (tenant_id, user_id, date, opening_balance, total_sales, closing_balance, actual_balance, difference, created_at)
    VALUES (?, ?, '2025-12-31', 0, 5, 5, 5, 0, '2025-12-31 20:00:00')
  `).run(t.tenantId, t.userId);

  // (a) an archived invoice edited after closing (qty 3 -> 5, plus a late $20 cash payment).
  const detail = await app.api("GET", `/api/transactions/${edited.sales[0]}`, { tenantId: t.tenantId });
  const keepId = detail.body.payments[0].id;
  const edit = await app.api("PUT", `/api/transactions/${edited.sales[0]}`, {
    tenantId: t.tenantId,
    body: {
      items: [{ product_id: t.productId, quantity: 5, unit_price: 10 }],
      payments: [{ id: keepId }, { amount: 20, method: "cash", currency: "USD", exchange_rate: 1 }],
      reason: "customer bought two more",
    },
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));

  // (b) a late payment on an archived invoice, with no edit row: listed by the detail but not "changed".
  app.db.prepare("INSERT INTO archived_payments (transaction_id, amount, method, currency, exchange_rate, created_at) VALUES (?, 7, 'cash', 'USD', 1, '2026-01-03 21:00:00')")
    .run(latePay.sales[1]);

  // (c) a settlement recorded the old way (window since the last Cash Out): the window is widened.
  app.db.prepare("UPDATE daily_reports SET period_start = '2026-01-04 09:00:00' WHERE id = ?").run(widened.reportId);
  const w = snapshotOf(widened.reportId);
  w.register.expected = 999; // not compared once the window is widened
  writeSnapshot(widened.reportId, w);

  // (d) snapshot figures that no longer match the archive, without any edit row.
  const s = snapshotOf(tamperedSales.reportId);
  s.sales.by_method.card += 1;
  writeSnapshot(tamperedSales.reportId, s);
  const o = snapshotOf(tamperedOpening.reportId);
  o.register.opening += 1;
  writeSnapshot(tamperedOpening.reportId, o);
  // ... and a difference under the 0.005 tolerance, which is not a change.
  const e = snapshotOf(tamperedExpected.reportId);
  e.register.expected += 0.001;
  e.sales.total += 0.001;
  writeSnapshot(tamperedExpected.reportId, e);

  const flags = await assertListMatchesDetail(t.tenantId);
  assert.equal(flags.size, 8);
  assert.deepEqual(flags.get(untouched.reportId), { changed: false, widened: false });
  assert.deepEqual(flags.get(edited.reportId), { changed: true, widened: false });
  assert.deepEqual(flags.get(latePay.reportId), { changed: false, widened: false });
  assert.deepEqual(flags.get(widened.reportId), { changed: false, widened: true });
  assert.deepEqual(flags.get(tamperedSales.reportId), { changed: true, widened: false });
  assert.deepEqual(flags.get(tamperedOpening.reportId), { changed: true, widened: false });
  assert.deepEqual(flags.get(tamperedExpected.reportId), { changed: false, widened: false });

  // The detail view still carries the full diff.
  const d = (await app.api("GET", `/api/settlements/${edited.reportId}`, { tenantId: t.tenantId })).body;
  assert.ok(d.changes.diffs.some((x: any) => x.path === "sales.total"));
  assert.equal(d.changes.edited_invoices.length, 1);
  assert.equal(d.changes.late_payments.length, 1);
  assert.ok(d.recorded && d.rebuilt);
  const late = (await app.api("GET", `/api/settlements/${latePay.reportId}`, { tenantId: t.tenantId })).body;
  assert.equal(late.changes.late_payments.length, 1);
});

test("list flags follow the drawer account: a settled cash payment moved off the drawer changes Expected", async () => {
  const t = await seedTenantWithProduct("Drawer Flags Co", "drawer-flags@example.com");
  app.db.prepare("INSERT INTO cash_accounts (tenant_id, name, kind, is_default) VALUES (?, 'Drawer', 'drawer', 1)").run(t.tenantId);
  const safe = Number(app.db.prepare("INSERT INTO cash_accounts (tenant_id, name, kind, is_default) VALUES (?, 'Safe', 'savings', 0)").run(t.tenantId).lastInsertRowid);
  const day1 = await tradeAndSettle(t, 1);
  const day2 = await tradeAndSettle(t, 2);
  // Day 2's $30 cash payment re-pointed at the Safe after closing: the drawer rebuild drops it.
  app.db.prepare("UPDATE archived_payments SET account_id = ? WHERE transaction_id = ?").run(safe, day2.sales[0]);

  const flags = await assertListMatchesDetail(t.tenantId);
  assert.deepEqual(flags.get(day1.reportId), { changed: false, widened: false });
  assert.deepEqual(flags.get(day2.reportId), { changed: true, widened: false });
});

// The point of the set-based list is that it stays fast with years of settlements. A join order that
// rescans the window list per archived row is quadratic: 600 settlements x 40 archived sales took
// many seconds that way, and tens of milliseconds with the window list driving the loop.
test("the list stays fast with hundreds of settlements and archived rows", async () => {
  const t = await seedTenantWithProduct("Scale Flags Co", "scale-flags@example.com");
  const template = await tradeAndSettle(t, 1);
  const snapshot = (app.db.prepare("SELECT snapshot_json FROM daily_reports WHERE id = ?").get(template.reportId) as any).snapshot_json;
  const SETTLEMENTS = 600;
  const SALES = 40;
  const insReport = app.db.prepare(`
    INSERT INTO daily_reports (tenant_id, user_id, date, opening_balance, total_sales, closing_balance, actual_balance, difference, created_at, settled_at, snapshot_json)
    VALUES (?, ?, ?, 0, 0, 0, 0, 0, ?, ?, ?)
  `);
  const insTx = app.db.prepare(`
    INSERT INTO archived_transactions (tenant_id, type, total_amount, currency, exchange_rate, created_at, settlement_id)
    VALUES (?, 'sale', 10, 'USD', 1, ?, ?)
  `);
  const insPay = app.db.prepare("INSERT INTO archived_payments (transaction_id, amount, method, currency, exchange_rate, created_at) VALUES (?, 10, 'cash', 'USD', 1, ?)");
  const insCf = app.db.prepare("INSERT INTO archived_cash_flow (tenant_id, type, amount, currency, exchange_rate, reason, created_at, settlement_id) VALUES (?, 'in', 5, 'USD', 1, 'x', ?, ?)");
  app.db.transaction(() => {
    const base = Date.parse("2027-01-01T00:00:00Z");
    for (let i = 0; i < SETTLEMENTS; i++) {
      const day = new Date(base + i * 86400000).toISOString().slice(0, 10);
      const at = `${day} 10:00:00`;
      const closeAt = `${day} 20:00:00`;
      const reportId = Number(insReport.run(t.tenantId, t.userId, day, closeAt, closeAt, snapshot).lastInsertRowid);
      for (let j = 0; j < SALES; j++) insPay.run(Number(insTx.run(t.tenantId, at, reportId).lastInsertRowid), at);
      insCf.run(t.tenantId, at, reportId);
    }
  })();

  const started = performance.now();
  const list = await app.api("GET", "/api/reports/daily", { tenantId: t.tenantId });
  const elapsed = performance.now() - started;
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.length, SETTLEMENTS + 1);
  assert.ok(elapsed < 3000, `GET /api/reports/daily took ${Math.round(elapsed)} ms for ${SETTLEMENTS} settlements`);
});
