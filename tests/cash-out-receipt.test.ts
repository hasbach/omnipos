// Cash Out receipt (quick Market, 2026-12-03): the printed CASH OUT slip showed the opening balance
// and then $0.00 on every line, Expected and Actual included. The cash-out response and the
// cashier_shifts rows use cash_sales / expected_cash / actual_cash..., but the X-report printer reads
// total_sales / closing_balance / actual_balance. shiftToReport maps one onto the other.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestApp, seedTenant, seedProduct } from "./helpers/testApp.js";
import { shiftToReport } from "../src/pages/settlement/shiftReport.js";
import { effectiveOf } from "../src/pages/settlement/types.js";

let app: Awaited<ReturnType<typeof createTestApp>>;
before(async () => { app = await createTestApp(); });
after(async () => { await app.close(); });

const close = (a: number, b: number, msg: string) => assert.ok(Math.abs(a - b) < 0.005, `${msg}: expected ${b}, got ${a}`);

test("a cashier's Cash Out maps to a receipt with every figure filled in", async () => {
  const tenantId = seedTenant(app.db, "Receipt Co", `receipt-${Date.now()}@example.com`);
  const cashier = Number(app.db.prepare("INSERT INTO users (tenant_id, name, role) VALUES (?, 'cashier1', 'cashier')").run(tenantId).lastInsertRowid);
  const productId = seedProduct(app.db, tenantId, { barcode: "RCPT-1", name: "Item", price: 10, stock: 100 });

  const sale = await app.api("POST", "/api/transactions", {
    tenantId,
    body: { type: "sale", user_id: cashier, items: [{ id: productId, quantity: 3 }], currency: "USD", exchange_rate: 1, payments: [{ amount: 30, method: "cash", currency: "USD", exchange_rate: 1 }] },
  });
  assert.equal(sale.status, 200, JSON.stringify(sale.body));
  for (const [type, amount] of [["in", 5], ["out", 2]] as const) {
    const r = await app.api("POST", "/api/cash-flow", { tenantId, body: { user_id: cashier, type, amount, currency: "USD", exchange_rate: 1, reason: `${type}` } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }

  const out = await app.api("POST", "/api/tenant/cashout", { tenantId, body: { user_id: cashier, actual_cash: 32, notes: "[Breakdown: 32 USD]" } });
  assert.equal(out.status, 200, JSON.stringify(out.body));

  for (const [label, shift] of [
    ["cash-out response", out.body.shift],
    ["cashier-shifts row", (await app.api("GET", "/api/tenant/cashier-shifts", { tenantId })).body[0]],
  ] as const) {
    const report = shiftToReport(shift);
    close(report.total_sales, 30, `${label} sales`);
    close(report.total_cash_in, 5, `${label} manual in`);
    close(report.total_cash_out, 2, `${label} manual out`);
    close(report.closing_balance, report.opening_balance + 33, `${label} expected`);
    close(report.actual_balance, 32, `${label} actual`);
    const eff = effectiveOf(report as any);
    close(eff.expected, report.closing_balance, `${label} printed expected`);
    close(eff.actual, 32, `${label} printed actual`);
    assert.equal(report.notes, "[Breakdown: 32 USD]");
    assert.equal(report.cashier, "cashier1", `${label} names the cashier`);
  }
});
