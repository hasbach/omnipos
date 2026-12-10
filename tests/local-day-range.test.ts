// The sargable local-day filter (server/localDayRange.ts) pairs date(created_at,'localtime') with a
// padded raw created_at range so the (tenant_id, created_at) index can be used. These tests pin that
// the rows matched are exactly the same as with the bare date(...,'localtime') predicate — near
// local midnight, across DST, for odd stored formats, for every UTC offset — and that reports still
// put sales near local midnight on the right local day, live and after settlement.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { localDayRange, localDayRangeParams, utcCeil, utcFloor } from "../server/localDayRange.js";
import { createTestApp, seedTenant, seedProduct } from "./helpers/testApp.js";

// --- Pure predicate equivalence -------------------------------------------------------------------

function seedTimes(mem: any): void {
  mem.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, created_at TEXT)");
  const ins = mem.prepare("INSERT INTO t (created_at) VALUES (?)");
  const days: string[] = [];
  // Around both DST switches and a month/year boundary.
  for (const [start, n] of [["2026-03-24", 12], ["2026-10-20", 14], ["2026-12-28", 8]] as const) {
    for (let i = 0; i < n; i++) days.push(mem.prepare("SELECT date(?, ?) AS d").get(start, `+${i} days`).d);
  }
  for (const d of days) {
    for (let m = 0; m < 24 * 60; m += 20) {
      const ts = mem.prepare("SELECT datetime(?, ?) AS ts").get(`${d} 00:00:00`, `+${m} minutes`).ts as string;
      ins.run(ts);
      ins.run(ts.replace(" ", "T") + "Z");
      ins.run(ts + ".123");
      ins.run(ts.replace(" ", "T") + "+00:00");
      ins.run(ts + "+14:00");
      ins.run(ts + "-12:00");
    }
    // Local midnight +-1s, in whatever timezone this machine runs in.
    const midnightUtc = mem.prepare("SELECT datetime(?, 'utc') AS ts").get(`${d} 00:00:00`).ts as string;
    for (const delta of ["-1 seconds", "+0 seconds", "+1 seconds"]) {
      ins.run(mem.prepare("SELECT datetime(?, ?) AS ts").get(midnightUtc, delta).ts);
    }
  }
  // Odd values date() rejects (NULL) or reads as a bare day. (A bare Julian-day number such as
  // '2461000.5' is the one shape the raw range can't cover — no writer stores created_at that way.)
  for (const odd of [null, "", "garbage", "2026-03-27", "2026-03-27 5:00"]) ins.run(odd);
}

const RANGES: Array<[string, string]> = [
  ["2026-03-27", "2026-03-27"], ["2026-03-29", "2026-03-29"], ["2026-03-25", "2026-04-02"],
  ["2026-10-25", "2026-10-25"], ["2026-10-26", "2026-10-31"], ["2026-12-31", "2027-01-01"],
  ["2027-01-01", "2026-12-31"], // from > to: empty either way
  ["2026-02-30", "2026-03-27"], ["2026-03-27", "2026-03-32"], ["garbage", "2026-03-30"], ["", "zzz"],
];

const ids = (rows: any[]) => rows.map((r) => r.id).join(",");

test("localDayRange matches exactly the rows date(created_at,'localtime') BETWEEN matches", () => {
  const mem = new Database(":memory:");
  seedTimes(mem);
  for (const [from, to] of RANGES) {
    const oldRows = mem.prepare("SELECT id FROM t WHERE date(created_at,'localtime') BETWEEN ? AND ? ORDER BY id").all(from, to);
    const newRows = mem.prepare(`SELECT id FROM t WHERE ${localDayRange("created_at")} ORDER BY id`).all(...localDayRangeParams(from, to));
    assert.equal(ids(newRows), ids(oldRows), `range ${from}..${to}`);
    const oldFrom = mem.prepare("SELECT id FROM t WHERE date(created_at,'localtime') >= ? ORDER BY id").all(from);
    const newFrom = mem.prepare("SELECT id FROM t WHERE created_at >= ? AND date(created_at,'localtime') >= ? ORDER BY id").all(utcFloor(from), from);
    assert.equal(ids(newFrom), ids(oldFrom), `from ${from}`);
    const oldTo = mem.prepare("SELECT id FROM t WHERE date(created_at,'localtime') <= ? ORDER BY id").all(to);
    const newTo = mem.prepare("SELECT id FROM t WHERE created_at < ? AND date(created_at,'localtime') <= ? ORDER BY id").all(utcCeil(to), to);
    assert.equal(ids(newTo), ids(oldTo), `to ${to}`);
  }
  mem.close();
});

test("the padding holds for every UTC offset from -12:00 to +14:00, not just this machine's", () => {
  // SQLite's 'localtime' follows the process timezone, which can't be switched reliably mid-run
  // (notably on Windows), so simulate each zone with a fixed offset modifier instead.
  const mem = new Database(":memory:");
  seedTimes(mem);
  for (const minutes of [-720, -600, -300, -210, 0, 120, 180, 345, 525, 780, 840]) {
    const mod = `${minutes >= 0 ? "+" : ""}${minutes} minutes`;
    for (const [from, to] of RANGES) {
      const oldRows = mem.prepare("SELECT id FROM t WHERE date(created_at, ?) BETWEEN ? AND ? ORDER BY id").all(mod, from, to);
      const newRows = mem.prepare("SELECT id FROM t WHERE created_at >= ? AND created_at < ? AND date(created_at, ?) BETWEEN ? AND ? ORDER BY id")
        .all(utcFloor(from), utcCeil(to), mod, from, to);
      assert.equal(ids(newRows), ids(oldRows), `offset ${mod}, range ${from}..${to}`);
    }
  }
  mem.close();
});

test("utcFloor/utcCeil pad real days and leave anything else unbounded", () => {
  assert.equal(utcFloor("2026-03-01"), "2026-02-27");
  assert.equal(utcCeil("2026-12-31"), "2027-01-03");
  assert.equal(utcFloor("2026-02-30"), ""); // not a real day: no lower bound
  assert.equal(utcCeil("2026-02-30"), "￿"); // ... and no upper bound
  assert.equal(utcFloor("2026-12-10T05:00:00Z"), "");
  assert.equal(utcFloor(undefined), "");
  assert.equal(utcCeil(["2026-01-01"]), "￿");
});

// --- Reports near local midnight, live and archived -----------------------------------------------

let app: Awaited<ReturnType<typeof createTestApp>>;
let tenantId: number;
let productId: number;

before(async () => {
  app = await createTestApp();
  tenantId = seedTenant(app.db, "Local Day Co", "local-day@example.com");
  productId = seedProduct(app.db, tenantId, { barcode: "LDR-1", name: "Gadget", price: 1 });
});

after(async () => {
  await app.close();
});

const DAY = "2026-06-15";

test("sales either side of local midnight land on the right local day, before and after settlement", async () => {
  const at = (sql: string, ...args: any[]) => (app.db.prepare(sql).get(...args) as any).ts as string;
  const midnight = at("SELECT datetime(?, 'utc') AS ts", `${DAY} 00:00:00`);
  const nextMidnightUtc = at("SELECT datetime(date(?, '+1 day') || ' 00:00:00', 'utc') AS ts", DAY);
  assert.ok(midnight && nextMidnightUtc);
  const stamps: Array<[number, string]> = [
    [1, at("SELECT datetime(?, '-1 seconds') AS ts", midnight)], // previous local day
    [2, midnight], // first second of DAY
    [4, at("SELECT datetime(?, '-1 seconds') AS ts", nextMidnightUtc)], // last second of DAY
    [8, nextMidnightUtc], // next local day
  ];
  for (const [qty, stamp] of stamps) {
    const sale = await app.api("POST", "/api/transactions", {
      tenantId,
      body: {
        type: "sale", items: [{ id: productId, quantity: qty }], currency: "USD", exchange_rate: 1,
        payments: [{ amount: qty, method: "cash", currency: "USD", exchange_rate: 1 }],
      },
    });
    assert.equal(sale.status, 200, JSON.stringify(sale.body));
    const txId = sale.body.id ?? sale.body.transactionId ?? sale.body.transaction_id;
    assert.ok(txId, JSON.stringify(sale.body));
    app.db.prepare("UPDATE transactions SET created_at = ? WHERE id = ?").run(stamp, txId);
    app.db.prepare("UPDATE payments SET created_at = ? WHERE transaction_id = ?").run(stamp, txId);
    app.db.prepare("INSERT INTO cash_flow (tenant_id, type, amount, currency, exchange_rate, category, reason, created_at) VALUES (?, 'out', ?, 'USD', 1, 'expense', 'test', ?)")
      .run(tenantId, qty * 10, stamp);
  }

  const check = async (label: string) => {
    const summary = await app.api("GET", `/api/reports/summary?from=${DAY}&to=${DAY}`, { tenantId });
    assert.equal(summary.status, 200, JSON.stringify(summary.body));
    assert.equal(summary.body.sales, 6, `${label}: summary sales`);
    assert.equal(summary.body.sale_count, 2, `${label}: sale_count`);
    assert.equal(summary.body.collected, 6, `${label}: collected`);
    assert.equal(summary.body.cash_out, 60, `${label}: cash_out`);
    assert.equal(summary.body.expenses_out, 60, `${label}: expenses`);

    const daily = await app.api("GET", `/api/reports/daily-sales?date=${DAY}`, { tenantId });
    assert.equal(daily.status, 200);
    assert.deepEqual(daily.body.map((t: any) => t.total_amount).sort((a: number, b: number) => a - b), [2, 4], `${label}: daily-sales`);

    const byPay = await app.api("GET", `/api/reports/daily-sales-by-payment?date=${DAY}`, { tenantId });
    assert.equal(byPay.body.reduce((s: number, r: any) => s + r.total_usd, 0), 6, `${label}: by payment`);

    const cf = await app.api("GET", `/api/cash-flow/analytics?from=${DAY}&to=${DAY}`, { tenantId });
    assert.equal(cf.status, 200, JSON.stringify(cf.body));
    assert.equal(cf.body.totals.out, 60, `${label}: cash-flow analytics`);

    const recent = await app.api("GET", `/api/transactions/recent?date_from=${DAY}&date_to=${DAY}`, { tenantId });
    assert.equal(recent.status, 200);
    assert.deepEqual(recent.body.map((t: any) => t.total_amount).sort((a: number, b: number) => a - b), [2, 4], `${label}: recent`);
  };

  await check("live");
  const settle = await app.api("POST", "/api/tenant/settlement", { tenantId, body: {} });
  assert.equal(settle.status, 200, JSON.stringify(settle.body));
  assert.equal((app.db.prepare("SELECT COUNT(*) c FROM transactions WHERE tenant_id = ?").get(tenantId) as any).c, 0);
  await check("archived");
});

test("the report date filters can use the (tenant_id, created_at) index", () => {
  for (const table of ["transactions", "archived_transactions"]) {
    const plan = app.db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM ${table} WHERE tenant_id = ? AND ${localDayRange("created_at")}`)
      .all(1, ...localDayRangeParams(DAY, DAY)) as any[];
    const detail = plan.map((p) => p.detail).join(" | ");
    assert.match(detail, /created_at>\? AND created_at<\?/, `${table}: ${detail}`);
  }
});
