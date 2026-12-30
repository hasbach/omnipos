// Buy N, get M free on sales made by the business itself: what the register shows, what the server accepts, and what
// happens to stock, profit, returns, edits and settlement.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createTestApp, seedTenant } from './helpers/testApp.js';
import { dealFor, giftsAfterPaid, giftsFor, giftsToReturn, type ProductPromo } from '../src/lib/promotions.js';
import { buildReceiptBuffer } from '../server/printing/receipt.js';

let app: Awaited<ReturnType<typeof createTestApp>>;
let tenant: number, cashier: number, other: number, water: number, box: number, pack: number;
const one = (sql: string, ...args: any[]) => app.db.prepare(sql).get(...args) as any;
const all = (sql: string, ...args: any[]) => app.db.prepare(sql).all(...args) as any[];
const api = (method: string, url: string, body?: any, as: { tenantId?: number; userId?: number } = {}) => app.api(method, url, { tenantId: tenant, body, ...as });
const ok = async (method: string, url: string, body?: any, as?: any) => { const r = await api(method, url, body, as); assert.equal(r.status, 200, `${url}: ${JSON.stringify(r.body)}`); return r.body; };
const set = (key: string, value: string) => app.db.prepare('INSERT OR REPLACE INTO settings (tenant_id, key, value) VALUES (?, ?, ?)').run(tenant, key, value);
const stock = (id = water) => one('SELECT stock FROM products WHERE id = ?', id).stock;
const usd = (amount: number, method = 'cash') => ({ amount, method, currency: 'USD', exchange_rate: 1 });
const sell = (items: any[], extra: any = {}) => api('POST', '/api/transactions', { items, currency: 'USD', exchange_rate: 1, payments: [], ...extra }, { userId: cashier });
const paid = (quantity: number, uom_id: number | null = box, extra: any = {}) => ({ id: water, uom_id, quantity, ...extra });
const free = (quantity: number, uom_id: number | null = box, extra: any = {}) => ({ id: water, uom_id, quantity, unit_price: 0, promo: true, ...extra });
const promo = (body: any = {}, as?: any) => ok('POST', '/api/commerce/promotions', { product_id: water, unit_scope: 'unit', uom_id: box, buy_qty: 10, free_qty: 1, channel: 'none', at_register: true, active: true, ...body }, as);
const lines = (id: number, table = 'transaction_items') => all(`SELECT quantity, unit_price, unit_cost, uom_qty, promo_buy, promo_free FROM ${table} WHERE transaction_id = ? ORDER BY id`, id);
const customer = async (body: any) => (await ok('POST', '/api/stakeholders', { type: 'customer', ...body })).id;
let mainPromo: number;

before(async () => {
  app = await createTestApp();
  tenant = seedTenant(app.db, 'Promo Shop', 'promo@example.com');
  other = seedTenant(app.db, 'Neighbour', 'neighbour@example.com');
  app.db.prepare("INSERT INTO currencies (tenant_id, code, symbol, rate, is_default) VALUES (?, 'LBP', 'LL', 90000, 0)").run(tenant);
  cashier = Number(app.db.prepare("INSERT INTO users (tenant_id, name, role) VALUES (?, 'Lina', 'cashier')").run(tenant).lastInsertRowid);
  water = (await ok('POST', '/api/products', { name: 'Water', barcodes: ['W1'], price: 1, price_wholesale: 0.75, cost: 0.5, stock: 1000, unit: 'pcs', category: 'Drinks',
    units: [{ name: 'Pack', factor: 6, price: 5.4 }, { name: 'Box', factor: 24, price: 20, price_wholesale: 16 }] })).id;
  [pack, box] = all('SELECT id FROM product_units WHERE product_id = ? ORDER BY factor', water).map((u) => u.id);
  mainPromo = (await promo()).id;
});
after(async () => { await app.close(); });

test('what the paid lines earn: quantity, unit, dates, stock, the cashier\'s choice, and an online order\'s promise', () => {
  const p = (x: Partial<ProductPromo> = {}): ProductPromo => ({ unit_scope: 'any', uom_id: null, buy: 10, free: 1, starts_at: null, ends_at: null, ...x });
  assert.deepEqual(dealFor([p()], null), { buy: 10, free: 1 });
  assert.equal(dealFor([p({ unit_scope: 'base' })], 7), null);
  assert.deepEqual(dealFor([p({ unit_scope: 'base' })], null), { buy: 10, free: 1 });
  assert.equal(dealFor([p({ unit_scope: 'unit', uom_id: 7 })], null), null);
  assert.deepEqual(dealFor([p({ unit_scope: 'unit', uom_id: 7 }), p({ buy: 12, free: 2 })], 7), { buy: 12, free: 2 }, 'the more generous one');
  const now = Date.parse('2026-12-30T10:00:00Z');
  assert.equal(dealFor([p({ starts_at: '2026-12-31T00:00:00Z' })], null, now), null);
  assert.equal(dealFor([p({ ends_at: '2026-12-30T10:00:00Z' })], null, now), null);
  assert.equal(dealFor(undefined, null), null);

  const line = (quantity: number, x: any = {}) => ({ product: 1, uom: 7, quantity, factor: 24, ...x });
  const give = (cart: any[], room?: number, deal: any = { buy: 10, free: 1 }) => giftsFor(cart, () => deal, room === undefined ? undefined : (_l, given) => room - given).map((g) => [g.after, g.earned, g.quantity]);
  assert.deepEqual(give([line(9)]), []);
  assert.deepEqual(give([line(10)]), [[0, 1, 1]]);
  assert.deepEqual(give([line(25.5)]), [[0, 2, 2]]);
  assert.deepEqual(give([line(5), line(3, { product: 2 }), line(5)]), [[2, 1, 1]], 'two lines of the same item and unit count together');
  assert.deepEqual(give([line(5), line(5, { uom: null })]), [], 'boxes and pieces do not');
  assert.deepEqual(give([line(20, { gift: 0 })]), [[0, 2, 0]]);
  assert.deepEqual(give([line(20, { gift: 9 })]), [[0, 2, 2]], 'never more than earned');
  assert.deepEqual(give([line(20)], 47), [[0, 2, 1]], '47 pieces left: one box of 24');
  assert.deepEqual(give([line(20)], -5), [[0, 2, 0]]);
  assert.deepEqual(give([line(10), line(10, { uom: null, factor: 1 })], 24), [[0, 1, 1], [1, 1, 0]], 'the same piece is not given twice');
  assert.deepEqual(give([line(20)], undefined, { buy: 10, free: 1, most: 1 }), [[0, 1, 1]], 'an order promised one');

  const sold = [{ item_id: 1, product_id: 1, uom_id: 7, sold_qty: 20, remaining_qty: 20 }, { item_id: 2, product_id: 1, uom_id: 7, sold_qty: 2, remaining_qty: 2, promo_buy: 10, promo_free: 1 },
    { item_id: 3, product_id: 2, uom_id: null, sold_qty: 4, remaining_qty: 4 }];
  const row = (id: number, product_id: number, promo_buy: number | null = null) => ({ id, product_id, uom_id: null, promo_buy });
  assert.deepEqual(giftsAfterPaid([row(1, 1, 10), row(2, 2), row(3, 1), row(4, 2, 5), row(5, 3)]).map((r) => r.id), [2, 4, 3, 1, 5], 'lines pulled from another till, in any order');
  assert.deepEqual(giftsToReturn(sold, { 1: 1 }), { 2: 1 });
  assert.deepEqual(giftsToReturn(sold, { 1: 11 }), { 2: 2 });
  assert.deepEqual(giftsToReturn(sold, { 1: 0, 3: 2 }), { 2: 0 });
});

test('10 boxes and a free one: price 0 on the sale and the receipt, right stock, cost and profit, for a cashier', async () => {
  const listed = (await ok('GET', '/api/products', undefined, { userId: cashier })).find((p: any) => p.id === water);
  assert.deepEqual(listed.promos, [{ unit_scope: 'unit', uom_id: box, buy: 10, free: 1, starts_at: null, ends_at: null }]);
  const start = stock();
  // Split payment: dollars, a card, and the rest in the local currency.
  const sale = await sell([paid(10), free(1)], { payments: [usd(100), usd(50, 'card'), { amount: 50 * 90000, method: 'cash', currency: 'LBP', exchange_rate: 90000 }] });
  assert.equal(sale.status, 200, JSON.stringify(sale.body));
  assert.equal(one('SELECT total_amount FROM transactions WHERE id = ?', sale.body.id).total_amount, 200);
  assert.equal(stock(), start - 264, '11 boxes of 24 leave the shelf');
  const [a, b] = lines(sale.body.id);
  assert.ok(Math.abs(a.unit_price - 20 / 24) < 1e-9);
  assert.deepEqual([a.quantity, a.promo_buy], [240, null]);
  assert.deepEqual(b, { quantity: 24, unit_price: 0, unit_cost: 0.5, uom_qty: 1, promo_buy: 10, promo_free: 1 });
  const detail = await ok('GET', `/api/transactions/${sale.body.id}`);
  assert.deepEqual(detail.items.map((i: any) => [i.display_qty, i.display_unit_price, i.promo_buy]), [[10, 20, null], [1, 0, 10]]);
  assert.equal(detail.paid_amount, 200);
  const print = (language: string) => buildReceiptBuffer({ transaction: detail, language, storeName: 'Promo Shop' }).toString('latin1');
  assert.match(print('en'), /Water - Box x24[^]*200\.00[^]*Water - Box x24[^]*0\.00[^]*Free \(buy 10, get 1\)[^]*TOTAL[^]*200\.00/);
  assert.match(print('fr'), /10 achet/);
  // Profit: 200 taken, 264 pieces at 0.50.
  const cost = all('SELECT quantity, unit_cost FROM transaction_items WHERE transaction_id = ?', sale.body.id).reduce((s, i) => s + i.quantity * i.unit_cost, 0);
  assert.equal(200 - cost, 68);
});

test('a customer price, a line discount and the customer\'s own discount work on the paid boxes, with the free one beside them', async () => {
  const shop = await customer({ name: 'Corner', price_level: 'wholesale' });
  const items = [paid(10, box, { discount: { type: 'percentage', value: 10 } }), free(1, box, { discount: { type: 'percentage', value: 50 } })];
  assert.equal((await sell(items, { stakeholder_id: shop })).status, 403, 'a cashier without the discount right still has none');
  const sale = await api('POST', '/api/transactions', { items, currency: 'USD', exchange_rate: 1, payments: [], stakeholder_id: shop, discount: { type: 'percentage', value: 5 } });
  assert.equal(sale.status, 200, JSON.stringify(sale.body));
  assert.ok(Math.abs(one('SELECT total_amount FROM transactions WHERE id = ?', sale.body.id).total_amount - 10 * 16 * 0.9 * 0.95) < 1e-6);
  assert.ok(Math.abs(one('SELECT balance FROM stakeholders WHERE id = ?', shop).balance + 136.8) < 1e-6, 'the account owes the discounted price, nothing for the free box');
  // Priced in the local currency, as the register sends it.
  const local = await sell([paid(10), free(1)], { price_currency: 'LBP', payments: [{ amount: 200 * 90000, method: 'cash', currency: 'LBP', exchange_rate: 90000 }] });
  assert.equal(local.status, 200); assert.equal(one('SELECT total_amount FROM transactions WHERE id = ?', local.body.id).total_amount, 200);
});

test('minimum price and below-cost rules let the free item through, and still stop a free line nobody earned', async () => {
  set('allow_below_cost', '0'); set('enforce_min_price', '1');
  app.db.prepare('UPDATE products SET min_price = 0.7 WHERE id = ?').run(water);
  assert.equal((await sell([paid(10), free(1)])).status, 200);
  const count = one('SELECT COUNT(*) n FROM transactions').n, left = stock();
  const refused = async (items: any[], why: string) => { const r = await sell(items); assert.deepEqual([r.status, r.body.code], [409, 'PROMO_CHANGED'], `${why}: ${JSON.stringify(r.body)}`); };
  await refused([paid(9), free(1)], '9 is not 10');
  await refused([paid(10), free(2)], 'two for ten');
  await refused([paid(10), free(1), free(1)], 'split over two lines');
  await refused([paid(240, null), free(1)], 'pieces do not earn a free box');
  await refused([paid(10), free(1, pack)], 'another unit');
  await refused([paid(10, pack), free(1, pack)], 'the promotion is for boxes');
  await refused([free(1)], 'nothing paid');
  await refused([paid(10), free(-1)], 'negative');
  assert.deepEqual([one('SELECT COUNT(*) n FROM transactions').n, stock()], [count, left], 'nothing was written');
  await promo({ id: mainPromo, active: false }); await refused([paid(10), free(1)], 'switched off');
  await promo({ id: mainPromo, ends_at: '2020-01-01' }); await refused([paid(10), free(1)], 'ended');
  assert.equal((await ok('GET', '/api/products')).find((p: any) => p.id === water).promos, undefined);
  await promo({ id: mainPromo, starts_at: '2099-01-01' }); await refused([paid(10), free(1)], 'not started');
  await promo({ id: mainPromo });
  set('allow_below_cost', '1'); set('enforce_min_price', '0');
});

test('not enough stock: the free item needs stock like any other', async () => {
  set('allow_negative_stock', '0');
  const juice = (await ok('POST', '/api/products', { name: 'Juice', price: 3, cost: 1, stock: 10, unit: 'pcs', category: 'Drinks' })).id;
  await promo({ product_id: juice, unit_scope: 'any', uom_id: null });
  const item = (quantity: number, x = {}) => ({ id: juice, quantity, ...x });
  const short = await sell([item(10), item(1, { promo: true })]);
  assert.deepEqual([short.body.code, short.body.available, stock(juice)], ['INSUFFICIENT_STOCK', 10, 10]);
  assert.equal((await sell([item(10)])).status, 200, 'the ten can still be sold');
  assert.equal(stock(juice), 0);
  set('allow_negative_stock', '1');
  assert.equal((await sell([item(10), item(1, { promo: true })])).status, 200);
  assert.equal(stock(juice), -11);
});

test('returns: the free box can come back, alone or with the paid ones, and money is only given for what was paid', async () => {
  const buyer = await customer({ name: 'Returner' });
  const start = stock();
  const sale = (await sell([paid(20), free(2)], { stakeholder_id: buyer })).body.id;
  const refundable = async () => (await ok('GET', `/api/transactions/${sale}/refundable`)).lines;
  let [main, gift] = await refundable();
  assert.deepEqual([main.unit_refund, main.promo_buy, gift.unit_refund, gift.remaining_qty, gift.promo_buy, gift.promo_free], [20, null, 0, 2, 10, 1]);
  assert.deepEqual(giftsToReturn([main, gift], { [main.item_id]: 5 }), { [gift.item_id]: 1 });
  const back = (items: any[], payments: any[] = []) => api('POST', '/api/transactions', { type: 'refund', original_transaction_id: sale, stakeholder_id: buyer, items, currency: 'USD', exchange_rate: 1, payments });
  const r = await back([{ id: water, original_item_id: main.item_id, quantity: 5 }, { id: water, original_item_id: gift.item_id, quantity: 1 }]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(one('SELECT total_amount FROM transactions WHERE id = ?', r.body.id).total_amount, 100);
  assert.deepEqual(lines(r.body.id).map((l) => [l.quantity, l.unit_price > 0, l.promo_buy]), [[120, true, null], [24, false, 10]]);
  assert.equal(stock(), start - 22 * 24 + 6 * 24);
  assert.equal(one('SELECT balance FROM stakeholders WHERE id = ?', buyer).balance, -300);
  // Only the free one comes back: a return of nothing.
  const only = await back([{ id: water, original_item_id: gift.item_id, quantity: 1 }], [usd(0)]);
  assert.equal(only.status, 200, JSON.stringify(only.body));
  assert.equal(one('SELECT total_amount FROM transactions WHERE id = ?', only.body.id).total_amount, 0);
  assert.equal((await back([{ id: water, original_item_id: gift.item_id, quantity: 1 }])).status, 400, 'both free boxes are back already');
  // The customer may also keep the free goods.
  assert.equal((await back([{ id: water, original_item_id: main.item_id, quantity: 15 }])).status, 200);
  assert.equal(stock(), start);
  assert.equal(one('SELECT balance FROM stakeholders WHERE id = ?', buyer).balance, 0);
});

test('editing an invoice: free goods follow the paid quantity, also after the promotion ended', async () => {
  const buyer = await customer({ name: 'Edited' });
  const start = stock();
  // A wholesale invoice typed in the back office.
  const made = await ok('POST', '/api/transactions', { source: 'backoffice', type: 'sale', stakeholder_id: buyer, currency: 'USD', exchange_rate: 1, payments: [], items: [paid(10, box, { price: 18, unit_price: 18 }), free(1)] });
  assert.equal(one('SELECT total_amount FROM transactions WHERE id = ?', made.id).total_amount, 180);
  const edit = (items: any[]) => api('PUT', `/api/transactions/${made.id}`, { stakeholder_id: buyer, items: items.map(({ id, ...i }) => ({ product_id: id, ...i })), reason: 'test' });
  await promo({ id: mainPromo, active: false });
  set('allow_below_cost', '0');
  let r = await edit([paid(20, box, { unit_price: 18 }), free(2)]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.items.map((i: any) => [i.display_qty, i.price > 0, i.promo_buy, i.unit_cost]), [[20, true, null, 0.5], [2, false, 10, 0.5]]);
  assert.equal(stock(), start - 22 * 24);
  r = await edit([paid(9, box, { unit_price: 18 }), free(1)]);
  assert.deepEqual([r.status, r.body.code, r.body.field], [409, 'PROMO_CHANGED', 'items.1.quantity']);
  assert.equal(stock(), start - 22 * 24, 'refused edits change nothing');
  assert.equal((await edit([paid(9, box, { unit_price: 18 })])).status, 200);
  assert.equal(stock(), start - 9 * 24);
  // Without a running promotion an invoice that has no free goods can't get them; with one it can.
  assert.equal((await edit([paid(10, box, { unit_price: 18 }), free(1)])).body.code, 'PROMO_CHANGED');
  await promo({ id: mainPromo });
  r = await edit([paid(10, box, { unit_price: 18 }), free(1)]);
  assert.equal(r.status, 200);
  // A return points at the free line; after an edit it still does.
  const gift = (await ok('GET', `/api/transactions/${made.id}/refundable`)).lines.find((l: any) => l.promo_buy);
  await ok('POST', '/api/transactions', { type: 'refund', original_transaction_id: made.id, items: [{ id: water, original_item_id: gift.item_id, quantity: 1 }], currency: 'USD', exchange_rate: 1, payments: [] });
  assert.equal((await edit([paid(10, box, { unit_price: 17 }), free(1)])).status, 200);
  const after = (await ok('GET', `/api/transactions/${made.id}/refundable`)).lines;
  assert.deepEqual(after.map((l: any) => [!!l.promo_buy, l.refunded_qty]), [[false, 0], [true, 1]]);
  set('allow_below_cost', '1');
});

test('a settled day keeps the free lines, and they can still be returned and edited', async () => {
  const id = (await sell([paid(10), free(1)], { payments: [usd(200)] })).body.id;
  await ok('POST', '/api/tenant/settlement', {});
  assert.deepEqual(lines(id, 'archived_transaction_items').map((l) => [l.quantity, l.promo_buy, l.promo_free]), [[240, null, null], [24, 10, 1]]);
  const [, gift] = (await ok('GET', `/api/transactions/${id}/refundable`)).lines;
  assert.equal(gift.promo_buy, 10);
  const edited = await api('PUT', `/api/transactions/${id}`, { items: [{ product_id: water, uom_id: box, quantity: 20, unit_price: 20 }, { product_id: water, uom_id: box, quantity: 2, promo: true }], reason: 'x' });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual(lines(id, 'archived_transaction_items').map((l) => [l.quantity, l.promo_buy]), [[480, null], [48, 10]]);
});

test('where a promotion runs: register, online or both; one saved before stays online only; each business has its own', async () => {
  const [row] = (await ok('GET', '/api/commerce/promotions')).filter((p: any) => p.id === mainPromo);
  assert.deepEqual([row.channel, row.at_register], ['none', 1]);
  const nowhere = await api('POST', '/api/commerce/promotions', { product_id: water, buy_qty: 1, free_qty: 1, channel: 'none' });
  assert.deepEqual([nowhere.status, nowhere.body.code, nowhere.body.field], [400, 'PROMO_INVALID', 'channel']);
  const tea = (await ok('POST', '/api/products', { name: 'Tea', price: 3, cost: 1, stock: 50, unit: 'pcs', category: 'Drinks' })).id;
  const item = (quantity: number, x = {}) => ({ id: tea, quantity, ...x });
  // Written the way the version before wrote it: a channel, and nothing about the register.
  app.db.prepare("INSERT INTO product_promotions (tenant_id, product_id, buy_qty, free_qty, channel) VALUES (?, ?, 2, 1, 'all')").run(tenant, tea);
  assert.equal((await sell([item(2), item(1, { promo: true })])).body.code, 'PROMO_CHANGED');
  assert.equal((await sell([item(2)])).status, 200, 'sold as before, nothing free');
  const old = one('SELECT id FROM product_promotions WHERE product_id = ?', tea).id;
  await promo({ id: old, product_id: tea, unit_scope: 'any', uom_id: null, buy_qty: 2, channel: 'all' });
  assert.equal((await sell([item(2), item(1, { promo: true })])).status, 200);
  // Another business: its list has none of these, and it can't use them.
  const theirs = Number(app.db.prepare("INSERT INTO products (tenant_id, name, price, stock, category) VALUES (?, 'Tea', 3, 9, 'x')").run(other).lastInsertRowid);
  assert.ok((await ok('GET', '/api/products', undefined, { tenantId: other })).every((p: any) => !p.promos));
  const r = await api('POST', '/api/transactions', { items: [{ id: theirs, quantity: 2 }, { id: theirs, quantity: 1, promo: true }], currency: 'USD', exchange_rate: 1, payments: [] }, { tenantId: other });
  assert.equal(r.body.code, 'PROMO_CHANGED');
  // A deleted promotion stops at once.
  await ok('DELETE', `/api/commerce/promotions/${old}`);
  assert.equal((await sell([item(2), item(1, { promo: true })])).body.code, 'PROMO_CHANGED');
});

test('lines pulled on another till in any order: the free one still comes after its paid one, on screen, receipt and statements', async () => {
  const buyer = await customer({ name: 'Second till' });
  const juice = (await ok('POST', '/api/products', { name: 'Juice', barcodes: ['J1'], price: 3, cost: 1, stock: 50, unit: 'pcs' })).id;
  const sale = await sell([paid(10), free(1), { id: juice, quantity: 2 }], { stakeholder_id: buyer });
  assert.equal(sale.status, 200, JSON.stringify(sale.body));
  // The free line got the first number there.
  app.db.prepare('UPDATE transaction_items SET id = id + 100000 WHERE transaction_id = ? AND promo_buy IS NULL').run(sale.body.id);
  assert.deepEqual(lines(sale.body.id).map((l) => [l.quantity, l.promo_buy]), [[24, 10], [240, null], [2, null]]);
  assert.deepEqual((await ok('GET', `/api/transactions/${sale.body.id}`)).items.map((i: any) => i.quantity), [240, 24, 2]);
  assert.deepEqual((await ok('GET', `/api/transactions/${sale.body.id}/refundable`)).lines.map((l: any) => l.sold_qty), [10, 1, 2]);
  const statement = JSON.stringify(await ok('GET', `/api/reports/customer-statement/${buyer}`));
  assert.match(statement, /240x Water, 24x Water \(free\), 2x Juice/);
  const open = await app.api('GET', `/api/reports/statement/${buyer}`, { tenantId: tenant });
  assert.equal(open.status, 200);
  assert.deepEqual(open.body.open.orders[0].items.map((i: any) => [i.name, i.qty]), [['Water', 10], ['Water', 1], ['Juice', 2]]);

  const got: Buffer[] = [];
  const printer = net.createServer((s) => { s.on('data', (d) => got.push(d)); });
  await new Promise<void>((r) => printer.listen(0, '127.0.0.1', r));
  try {
    const id = app.db.prepare("INSERT INTO printers (tenant_id, name, type, connection, address, paper_width, is_default, enabled) VALUES (?, 'Till 2', 'receipt', 'network', ?, 80, 0, 1)").run(tenant, `127.0.0.1:${(printer.address() as any).port}`).lastInsertRowid;
    await ok('POST', '/api/print/receipt', { transactionId: sale.body.id, printerId: Number(id) });
    await new Promise((r) => setTimeout(r, 100));
    assert.match(Buffer.concat(got).toString('latin1'), /200\.00[^]*Free \(buy 10, get 1\)[^]*Juice[^]*TOTAL/);
  } finally { printer.close(); }
});

test('no internet is told apart from a refusal by the cloud, so an online order can be sold without it', async () => {
  const { createClient } = await import('@supabase/supabase-js');
  const session = await import('../server/session.js');
  const { callRpc } = await import('../server/cloudCall.js');
  const client = createClient('http://127.0.0.1:9', 'local', { auth: { persistSession: false } }); // nothing listens there
  session.__setClientFactory(() => ({ auth: { setSession: async () => ({ data: {}, error: null }), onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) }, rpc: (f: string, a: any) => client.rpc(f, a) }) as any);
  await session.setActiveSession(tenant, one('SELECT global_id FROM tenants WHERE id = ?', tenant).global_id, 'promo@example.com', { access_token: 't', refresh_token: 't' });
  try {
    const r = await callRpc(tenant, 'order_complete', {});
    assert.deepEqual([r.ok, (r as any).reason], [false, 'offline'], JSON.stringify(r));
    // Sales, with their free items, never needed it.
    assert.equal((await sell([paid(10), free(1)])).status, 200);
  } finally { session.__resetSessionStateForTests(); }
});
