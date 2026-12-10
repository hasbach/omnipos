// Golden equivalence for the set-based statement rewrite. Every statement view (ledger, unpaid orders,
// account activity) and the invoice lists' later-payment allocation must return JSON-IDENTICAL output to
// the frozen pre-rewrite implementation in tests/helpers/legacyStatement.ts, on fixtures that cover the
// money edge cases: LBP payments with sub-cent residue, credit / store_credit payments, refunds linked to
// their originals, debt tickets (0 items), exchange_rate 0, settled (archived) transactions, deleted
// products, bundles, units of measure, balance-log adjustments, legacy cash_flow collections, duplicate
// party names and a large Walk-in party.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestApp, seedTenant, seedProduct } from "./helpers/testApp.js";

let app: Awaited<ReturnType<typeof createTestApp>>;
let stmt: typeof import("../server/statement.js");
let settle: typeof import("../server/invoiceSettlement.js");
let legacy: typeof import("./helpers/legacyStatement.js");
let tenantId: number;
let otherTenant: number;
let userId: number;
const products: number[] = [];
let goneProduct: number;
const parties: number[] = [];

// Deterministic PRNG (mulberry32) so a failure always reproduces.
function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let nextTxId = 1000;
const stamp = (day: number, minute = 0, iso = false) => {
  const d = new Date(Date.UTC(2026, 0, 1, 8, 0, 0) + day * 86400000 + minute * 60000);
  const s = d.toISOString().slice(0, 19);
  return iso ? `${s}Z` : s.replace("T", " ");
};

interface TxSpec {
  archived?: boolean; type: "sale" | "purchase" | "refund"; total: number; date: string; party: number;
  items?: Array<{ product: number; qty: number; price: number; bundle?: { id: number; name: string; qty: number; line: number }; uom?: { id: number; name: string; factor: number; qty: number }; discount?: [string, number] }>;
  payments?: Array<{ amount: number; method: string; currency?: string; rate: number; date?: string | null }>;
  original?: number; terminal?: [string, number]; discount?: [string, number]; tenant?: number;
}

function insertTx(s: TxSpec): number {
  const db = app.db;
  const id = nextTxId++;
  const txT = s.archived ? "archived_transactions" : "transactions";
  const itT = s.archived ? "archived_transaction_items" : "transaction_items";
  const pT = s.archived ? "archived_payments" : "payments";
  db.prepare(`INSERT INTO ${txT} (id, tenant_id, stakeholder_id, user_id, type, total_amount, currency, exchange_rate, discount_type, discount_value, status, terminal_id, terminal_sequence, original_transaction_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'USD', 1, ?, ?, 'completed', ?, ?, ?, ?)`)
    .run(id, s.tenant ?? tenantId, s.party, userId, s.type, s.total, s.discount?.[0] ?? null, s.discount?.[1] ?? null,
      s.terminal?.[0] ?? null, s.terminal?.[1] ?? null, s.original ?? null, s.date);
  for (const it of s.items || []) {
    db.prepare(`INSERT INTO ${itT} (${s.archived ? "id, " : ""}transaction_id, product_id, quantity, unit_price, discount_type, discount_value, bundle_id, bundle_name, bundle_qty, bundle_line, uom_id, uom_name, uom_factor, uom_qty)
      VALUES (${s.archived ? "?, " : ""}?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(...(s.archived ? [nextItemId++] : []), id, it.product, it.qty, it.price, it.discount?.[0] ?? null, it.discount?.[1] ?? null,
        it.bundle?.id ?? null, it.bundle?.name ?? null, it.bundle?.qty ?? null, it.bundle?.line ?? null,
        it.uom?.id ?? null, it.uom?.name ?? null, it.uom?.factor ?? null, it.uom?.qty ?? null);
  }
  for (const p of s.payments || []) {
    db.prepare(`INSERT INTO ${pT} (${s.archived ? "id, " : ""}transaction_id, amount, method, currency, exchange_rate, created_at) VALUES (${s.archived ? "?, " : ""}?, ?, ?, ?, ?, ?)`)
      .run(...(s.archived ? [nextPayId++] : []), id, p.amount, p.method, p.currency || "USD", p.rate, p.date === undefined ? s.date : p.date);
  }
  return id;
}
let nextItemId = 500000;
let nextPayId = 500000;

function log(party: number, source: string, delta: number, date: string, note: string | null = null, ref: number | null = null) {
  app.db.prepare(`INSERT INTO stakeholder_balance_log (tenant_id, stakeholder_id, created_at, source, reference_id, delta, balance_before, balance_after, user_id, note)
    VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`).run(tenantId, party, date, source, ref, delta, userId, note);
}
function cashFlow(archived: boolean, counterparty: string, category: string, reason: string, amount: number, currency: string, rate: number, date: string) {
  app.db.prepare(`INSERT INTO ${archived ? "archived_cash_flow (id, " : "cash_flow ("}tenant_id, user_id, type, amount, currency, exchange_rate, reason, created_at, category, counterparty)
    VALUES (${archived ? `${nextPayId++}, ` : ""}?, ?, 'in', ?, ?, ?, ?, ?, ?, ?)`).run(tenantId, userId, amount, currency, rate, reason, date, category, counterparty);
}
function party(name: string, type: "customer" | "supplier", balance: number, tenant = tenantId): number {
  const id = Number(app.db.prepare("INSERT INTO stakeholders (tenant_id, name, type, balance) VALUES (?, ?, ?, ?)").run(tenant, name, type, balance).lastInsertRowid);
  if (tenant === tenantId) parties.push(id);
  return id;
}

before(async () => {
  app = await createTestApp();
  stmt = await import("../server/statement.js");
  settle = await import("../server/invoiceSettlement.js");
  legacy = await import("./helpers/legacyStatement.js");
  tenantId = seedTenant(app.db, "Golden Co", "golden@example.com");
  otherTenant = seedTenant(app.db, "Other Co", "golden-other@example.com");
  userId = (app.db.prepare("SELECT id FROM users WHERE tenant_id = ?").get(tenantId) as any).id;
  for (let i = 0; i < 6; i++) products.push(seedProduct(app.db, tenantId, { barcode: `G-${i}`, name: `Golden ${i}`, price: 3 + i, stock: 1000 }));
  goneProduct = seedProduct(app.db, tenantId, { barcode: "G-GONE", name: "Gone", price: 9 });

  // --- Hand-built customer covering every event kind -------------------------------------------------
  const c = party("Mixed Customer", "customer", -137.42);
  log(c, "opening", -40, stamp(0));
  log(c, "history_start", -999, stamp(0, 1)); // excluded from the statement
  const s1 = insertTx({ party: c, type: "sale", total: 25, date: stamp(1), terminal: ["MAIN", 7], items: [{ product: products[0], qty: 5, price: 5 }],
    payments: [{ amount: 10, method: "cash", rate: 1 }] });
  // LBP payment with sub-cent residue: 530,000 LBP @ 89,500 = 5.9218 vs 5.925 total => settled, residue folded.
  insertTx({ party: c, type: "sale", total: 5.925, date: stamp(2, 5, true), items: [{ product: products[1], qty: 1.5, price: 3.95 }],
    payments: [{ amount: 530000, method: "cash", currency: "LBP", rate: 89500 }] });
  // Two LBP payments, the second paid later (payment date > tx date).
  insertTx({ party: c, type: "sale", total: 12.34, date: stamp(3), discount: ["percentage", 10], items: [{ product: products[2], qty: 2, price: 6.17, discount: ["percentage", 10] }],
    payments: [{ amount: 500000, method: "cash", currency: "LBP", rate: 89500 }, { amount: 605000, method: "card", currency: "LBP", rate: 89500, date: stamp(5) }] });
  // store_credit + credit payments (not real money).
  insertTx({ party: c, type: "sale", total: 30, date: stamp(4), items: [{ product: products[3], qty: 5, price: 6 }],
    payments: [{ amount: 10, method: "store_credit", rate: 1 }, { amount: 20, method: "credit", rate: 1 }] });
  // exchange_rate 0: the row shows at rate 1, balance math (SQL) skips it.
  insertTx({ party: c, type: "sale", total: 8, date: stamp(5), items: [{ product: products[4], qty: 1, price: 8 }],
    payments: [{ amount: 8, method: "cash", rate: 0 }] });
  // Deleted product (INNER JOIN drops the line from the description) + bundle + unit of measure.
  insertTx({ party: c, type: "sale", total: 40, date: stamp(6), items: [
    { product: goneProduct, qty: 1, price: 9 },
    { product: products[0], qty: 2, price: 4, bundle: { id: 77, name: "Breakfast", qty: 2, line: 1 } },
    { product: products[1], qty: 2, price: 3, bundle: { id: 77, name: "Breakfast", qty: 2, line: 1 } },
    { product: products[2], qty: 24, price: 0.75, uom: { id: 3, name: "Carton", factor: 12, qty: 2 } },
  ] });
  // Item-less sale with only a deleted product: total > 0 so NOT a debt ticket.
  insertTx({ party: c, type: "sale", total: 9, date: stamp(6, 30), items: [{ product: goneProduct, qty: 1, price: 9 }] });
  // Refund linked to s1 with a cash payout; and an unlinked refund.
  insertTx({ party: c, type: "refund", total: 5, date: stamp(7), original: s1, items: [{ product: products[0], qty: 1, price: 5 }],
    payments: [{ amount: 2, method: "cash", rate: 1 }] });
  insertTx({ party: c, type: "refund", total: 3, date: stamp(7, 10), items: [{ product: products[1], qty: 1, price: 3 }] });
  // Debt ticket (0 total, no items) with a USD and an LBP collection.
  insertTx({ party: c, type: "sale", total: 0, date: stamp(8), payments: [{ amount: 15, method: "cash", rate: 1 }, { amount: 895000, method: "cash", currency: "LBP", rate: 89500 }] });
  // Settled (archived) sales and refund, one with a NULL payment date.
  const a1 = insertTx({ archived: true, party: c, type: "sale", total: 17.5, date: stamp(0, 30), terminal: ["BAR", 3], items: [{ product: products[5], qty: 2, price: 8.75 }],
    payments: [{ amount: 5, method: "cash", rate: 1, date: null }] });
  insertTx({ archived: true, party: c, type: "refund", total: 4, date: stamp(1, 30), original: a1, items: [{ product: products[5], qty: 0.5, price: 8 }] });
  insertTx({ archived: true, party: c, type: "sale", total: 11.111, date: stamp(2), items: [{ product: products[1], qty: 1, price: 11.111 }],
    payments: [{ amount: 994000, method: "cash", currency: "LBP", rate: 89500 }] });
  // Balance-log adjustments (no reference) and one that IS tied to a transaction (excluded).
  log(c, "balance_collection", 20, stamp(9), "20 USD");
  log(c, "balance_collection", 10, stamp(9, 5), "895000 LBP");
  log(c, "manual_edit", -2.5, stamp(10), "fix");
  log(c, "import", -1.25, stamp(10, 1));
  log(c, "recalculation", 3, stamp(10, 2), null, s1);
  // Legacy cash_flow collections BEFORE the first log row (none here: first log is day 0) and after.
  cashFlow(false, "Mixed Customer", "customer_collection", "Balance collection from Mixed Customer", 5, "USD", 1, stamp(11));

  // --- Supplier with purchases, legacy cash_flow payments before its first log ------------------------
  const sp = party("Golden Supplier", "supplier", -310.5);
  cashFlow(true, "Golden Supplier", "supplier_payment", "Payment to supplier Golden Supplier", 1790000, "LBP", 89500, stamp(1));
  cashFlow(false, "Golden Supplier", "supplier_payment", "Payment to supplier Golden Supplier", 12, "USD", 0, stamp(2));
  cashFlow(false, "Golden Supplier", "supplier_payment", "Something else", 99, "USD", 1, stamp(2));
  log(sp, "supplier_payment", 30, stamp(3), "30 USD");
  insertTx({ party: sp, type: "purchase", total: 120, date: stamp(0, 10), items: [{ product: products[0], qty: 40, price: 3 }], payments: [{ amount: 20, method: "cash", rate: 1 }] });
  insertTx({ archived: true, party: sp, type: "purchase", total: 75.333, date: stamp(1, 20), terminal: ["MAIN", 12], discount: ["fixed", 2], items: [{ product: products[1], qty: 19, price: 4.07 }] });
  insertTx({ party: sp, type: "purchase", total: 200, date: stamp(4, 0, true), items: [{ product: products[2], qty: 40, price: 5 }],
    payments: [{ amount: 4475000, method: "cash", currency: "LBP", rate: 89500 }, { amount: 50, method: "credit", rate: 1 }] });
  insertTx({ party: sp, type: "sale", total: 0, date: stamp(5), payments: [{ amount: 25, method: "cash", rate: 1 }] }); // supplier debt ticket

  // --- Two parties sharing a name: legacy cash_flow rows can't be attributed ------------------------
  for (const bal of [-10, -20]) {
    const d = party("Twin Name", "customer", bal);
    log(d, "balance_collection", 5, stamp(6), "5 USD");
    insertTx({ party: d, type: "sale", total: 30, date: stamp(5), items: [{ product: products[3], qty: 5, price: 6 }] });
  }
  cashFlow(false, "Twin Name", "customer_collection", "Balance collection from Twin Name", 4, "USD", 1, stamp(1));

  // --- Credit balance, zero balance, no-activity parties --------------------------------------------
  const cr = party("Credit Party", "customer", 12.5);
  insertTx({ party: cr, type: "sale", total: 10, date: stamp(2), items: [{ product: products[0], qty: 2, price: 5 }], payments: [{ amount: 22.5, method: "cash", rate: 1 }] });
  party("Empty Party", "customer", 0);
  party("Opening Only", "supplier", -55);

  // --- Random parties + a large Walk-in -------------------------------------------------------------
  const rand = rng(20261210);
  const pick = <T,>(a: T[]) => a[Math.floor(rand() * a.length)];
  const money = (max: number) => Math.round(rand() * max * 1000) / 1000;
  const randomParty = (name: string, type: "customer" | "supplier", nTx: number) => {
    const ptx: number[] = [];
    let effect = 0;
    for (let i = 0; i < nTx; i++) {
      const archived = rand() < 0.4;
      const roll = rand();
      const day = Math.floor(rand() * 60);
      const date = stamp(day, Math.floor(rand() * 600), rand() < 0.2);
      const kind = type === "supplier" ? (roll < 0.85 ? "purchase" : roll < 0.95 ? "refund" : "ticket") : (roll < 0.8 ? "sale" : roll < 0.93 ? "refund" : "ticket");
      if (kind === "ticket") {
        insertTx({ archived, party: partyId, type: "sale", total: 0, date, payments: [{ amount: money(50), method: "cash", rate: 1 }] });
        continue;
      }
      const total = money(80) + 0.5;
      const payments: TxSpec["payments"] = [];
      const nPay = Math.floor(rand() * 3);
      for (let k = 0; k < nPay; k++) {
        const m = pick(["cash", "cash", "card", "credit", "store_credit"]);
        if (rand() < 0.4) payments.push({ amount: Math.round((total / nPay) * 89500 / 1000) * 1000, method: m, currency: "LBP", rate: 89500, date: rand() < 0.3 ? stamp(day + 2) : undefined });
        else payments.push({ amount: Math.round((total / nPay) * 100) / 100, method: m, rate: rand() < 0.05 ? 0 : 1 });
      }
      const items: TxSpec["items"] = [];
      const nItems = 1 + Math.floor(rand() * 3);
      for (let k = 0; k < nItems; k++) items.push({ product: rand() < 0.05 ? goneProduct : pick(products), qty: 1 + Math.floor(rand() * 4), price: money(20) });
      const original = kind === "refund" && ptx.length && rand() < 0.7 ? pick(ptx) : undefined;
      const id = insertTx({ archived, party: partyId, type: kind as any, total, date, payments, items, original, terminal: rand() < 0.5 ? ["T" + Math.floor(rand() * 3), i + 1] : undefined,
        discount: rand() < 0.2 ? ["percentage", 5] : undefined });
      if (kind !== "refund") ptx.push(id);
      effect += kind === "refund" ? total : -total;
    }
    if (rand() < 0.5) log(partyId, type === "supplier" ? "supplier_payment" : "balance_collection", money(60), stamp(Math.floor(rand() * 60)), `${money(60)} USD`);
    if (rand() < 0.3) log(partyId, "manual_edit", -money(20), stamp(Math.floor(rand() * 60)), "adj");
    // A balance near the unpaid total, sometimes beyond it (previous balance) or in credit.
    const bal = Math.round((effect * (0.2 + rand() * 0.9) - (rand() < 0.2 ? money(40) : 0)) * 100) / 100;
    app.db.prepare("UPDATE stakeholders SET balance = ? WHERE id = ?").run(rand() < 0.1 ? -bal : bal, partyId);
  };
  let partyId = 0;
  for (let i = 0; i < 14; i++) {
    const type = i % 3 === 0 ? "supplier" : "customer";
    partyId = party(`Random ${i}`, type, 0);
    randomParty(`Random ${i}`, type, 5 + Math.floor(rand() * 40));
  }
  partyId = (app.db.prepare("SELECT id FROM stakeholders WHERE tenant_id = ? AND name = 'Walk-in Customer'").get(tenantId) as any).id;
  parties.push(partyId);
  randomParty("Walk-in Customer", "customer", 600);

  // Another tenant's party (must stay invisible) and a transaction there on a shared id range.
  const o = party("Other Tenant Party", "customer", -5, otherTenant);
  insertTx({ tenant: otherTenant, party: o, type: "sale", total: 5, date: stamp(1), items: [{ product: products[0], qty: 1, price: 5 }] });

  // The "Gone" product row is removed: its lines drop out of ledger descriptions (INNER JOIN) but still
  // print as "Item" on open / activity statements (LEFT JOIN).
  // (Foreign keys are off only for this one delete, to reproduce a row lost outside the app.)
  const fk = app.db.pragma("foreign_keys", { simple: true });
  app.db.pragma("foreign_keys = OFF");
  app.db.prepare("DELETE FROM products WHERE id = ?").run(goneProduct);
  app.db.pragma(`foreign_keys = ${fk ? "ON" : "OFF"}`);
});
after(async () => { await app.close(); });

const same = (actual: unknown, expected: unknown, msg: string) => assert.equal(JSON.stringify(actual), JSON.stringify(expected), msg);

test("buildStatement is JSON-identical to the pre-rewrite implementation", () => {
  for (const p of parties) same(stmt.buildStatement(tenantId, p), legacy.buildStatement(tenantId, p), `party ${p}`);
  same(stmt.buildStatement(tenantId, String(parties[0])), legacy.buildStatement(tenantId, String(parties[0])), "string id");
  same(stmt.buildStatement(tenantId, 999999), legacy.buildStatement(tenantId, 999999), "missing party");
  same(stmt.buildStatement(otherTenant, parties[0]), legacy.buildStatement(otherTenant, parties[0]), "other tenant");
  assert.ok(stmt.buildStatement(tenantId, parties[parties.length - 1]).length > 600, "Walk-in fixture is large");
});

test("buildOpenStatement is JSON-identical to the pre-rewrite implementation", () => {
  let withOrders = 0;
  for (const p of parties) {
    const got = stmt.buildOpenStatement(tenantId, p);
    same(got, legacy.buildOpenStatement(tenantId, p), `party ${p}`);
    if (got && got.orders.length) withOrders++;
  }
  assert.ok(withOrders >= 8, `fixtures exercise open orders (${withOrders})`);
  same(stmt.buildOpenStatement(tenantId, 999999), legacy.buildOpenStatement(tenantId, 999999), "missing party");
});

test("buildActivityStatement is JSON-identical to the pre-rewrite implementation", () => {
  const ranges: Array<[string, string]> = [["2000-01-01", "2100-01-01"], ["2026-01-03", "2026-01-20"], ["2026-02-01", "2026-02-10"], ["2030-01-01", "2030-12-31"]];
  for (const p of parties) for (const [from, to] of ranges) {
    same(stmt.buildActivityStatement(tenantId, p, from, to), legacy.buildActivityStatement(tenantId, p, from, to), `party ${p} ${from}..${to}`);
  }
});

test("applyLaterPayments is JSON-identical to the pre-rewrite implementation", () => {
  const rows = () => app.db.prepare(`
    SELECT * FROM (
      SELECT t.id, t.type, t.stakeholder_id, t.total_amount, 0 AS archived,
        (SELECT IFNULL(SUM(amount / exchange_rate), 0) FROM payments WHERE transaction_id = t.id AND method != 'credit') AS paid_amount
      FROM transactions t WHERE t.tenant_id = ?
      UNION ALL
      SELECT t.id, t.type, t.stakeholder_id, t.total_amount, 1 AS archived,
        (SELECT IFNULL(SUM(amount / exchange_rate), 0) FROM archived_payments WHERE transaction_id = t.id AND method != 'credit') AS paid_amount
      FROM archived_transactions t WHERE t.tenant_id = ?
    ) ORDER BY id DESC`).all(tenantId, tenantId) as any[];
  const got = settle.applyLaterPayments(tenantId, rows());
  same(got, legacy.applyLaterPayments(tenantId, rows()), "invoice list rows");
  assert.ok(got.some((r: any) => r.paid_later > 0), "fixtures exercise later payments");
  // Rows without a type (the /api/purchases list adds none) and an unknown party.
  const bare = () => [{ id: 1, stakeholder_id: 999999, total_amount: 10, paid_amount: 0 }, { id: 2, stakeholder_id: null, total_amount: 10, paid_amount: 0 }];
  same(settle.applyLaterPayments(tenantId, bare() as any), legacy.applyLaterPayments(tenantId, bare() as any), "edge rows");
});

test("openOrderRemainders matches the open statement's id / remaining pairs", () => {
  for (const p of parties) {
    const open = legacy.buildOpenStatement(tenantId, p);
    const expected = open ? [...new Map(open.orders.map((o) => [Number(o.id), Number(o.remaining) || 0])).entries()] : null;
    const got = stmt.openOrderRemainders(tenantId, p);
    same(got ? [...got.entries()] : null, expected, `party ${p}`);
  }
});
