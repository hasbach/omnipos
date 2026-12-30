// "Account activity" between two dates must say what THAT PERIOD alone changed, not only the opening and
// closing balances, for customers and suppliers, on A4, the 80 mm page, and the receipt printer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestApp, seedTenant, seedProduct } from "./helpers/testApp.js";

let app: Awaited<ReturnType<typeof createTestApp>>;
let tenantId: number, cust: number, supp: number;

before(async () => {
  app = await createTestApp();
  tenantId = seedTenant(app.db, "Period Co", "period@example.com");
  const pid = seedProduct(app.db, tenantId, { barcode: "PD-1", name: "Rice", price: 10, stock: 500 });
  cust = (await app.api("POST", "/api/stakeholders", { tenantId, body: { name: "Nadim", type: "customer" } })).body.id;
  supp = (await app.api("POST", "/api/stakeholders", { tenantId, body: { name: "Mills", type: "supplier" } })).body.id;
  const post = async (type: string, party: number, qty: number, paid: number, at: string) => {
    const r = await app.api("POST", "/api/transactions", { tenantId, body: {
      type, stakeholder_id: party, items: [{ id: pid, quantity: qty, ...(type === "purchase" ? { price: 10, unit_price: 10, cost: 10 } : {}) }],
      currency: "USD", exchange_rate: 1, payments: paid ? [{ method: "cash", amount: paid, currency: "USD", exchange_rate: 1 }] : [] } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const id = app.db.prepare("SELECT MAX(id) id FROM transactions").get().id;
    app.db.prepare("UPDATE transactions SET created_at = ? WHERE id = ?").run(at, id);
    app.db.prepare("UPDATE payments SET created_at = ? WHERE transaction_id = ?").run(at, id);
  };
  // November: owes 100. December: buys 50, pays 20 (owes 30 more this month).
  for (const [type, party] of [["sale", cust], ["purchase", supp]] as const) {
    await post(type, party, 10, 0, "2026-11-10 10:00:00");
    await post(type, party, 5, 20, "2026-12-10 10:00:00");
  }
});
after(() => app.close());

const url = (id: number, extra = "", from = "2026-12-01", to = "2026-12-31") => `/api/reports/statement/${id}${extra ? "/html" : ""}?mode=activity&from=${from}&to=${to}${extra}`;

test("the document carries the period's own difference (closing - opening), for customer and supplier", async () => {
  for (const id of [cust, supp]) {
    const a = (await app.api("GET", url(id), { tenantId })).body.activity;
    assert.deepEqual([a.opening, a.difference, a.closing], [-100, -30, -130]);
    const quiet = (await app.api("GET", url(id, "", "2026-10-01", "2026-10-31"), { tenantId })).body.activity;
    assert.deepEqual([quiet.opening, quiet.difference, quiet.closing], [0, 0, 0]);
  }
});

test("A4 and receipt pages print the period totals and the difference between the movements and the closing balance", async () => {
  for (const format of ["a4", "receipt"]) {
    for (const [id, word] of [[cust, "Due"], [supp, "We owe"]] as const) {
      const html = String((await app.api("GET", url(id, `&format=${format}`), { tenantId })).body);
      const text = html.replace(/<style>[\s\S]*?<\/style>/, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      assert.match(text, new RegExp(`Difference \\(this period only\\) \\$30\\.00 ${word}`), `${format} ${word}`);
      assert.ok(text.indexOf("Difference (this period only)") < text.indexOf("Closing balance"));
      assert.ok(text.includes("$50.00") && text.includes("$20.00") && text.includes("Total debit"), format);
    }
  }
});

test("the receipt printer prints it too, in 80 and 58 mm and in each language", async () => {
  const { buildStatementDocument } = await import("../server/statementDocument.js");
  const { buildStatementBuffer } = await import("../server/printing/statement.js");
  const labels = { en: "Difference (this period only)", fr: "Différence (cette période seule)", ar: "الفرق (هذه الفترة فقط)" } as const;
  for (const language of ["en", "fr", "ar"] as const) {
    const doc = buildStatementDocument(tenantId, cust, { mode: "activity", from: "2026-12-01", to: "2026-12-31" }, { name: "P", address: "", phone: "", language })!;
    assert.equal(doc.labels.periodDifference, labels[language]);
    for (const paperWidth of [80, 58]) {
      const out = buildStatementBuffer({ doc, paperWidth }).toString("latin1");
      if (language === "en") { assert.ok(out.includes("Difference (this period"), `${paperWidth}`); assert.ok(out.includes("$30.00 Due")); }
    }
  }
});
