// A wholesaler and a retailer, each on their own register, trading through the real cloud SQL: promotions, boxes
// that arrive as pieces, items the retailer never had, partial deliveries, and accounts that agree on both sides.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startCloudServer, type CloudServer } from './helpers/cloudServer.js';
import { startRegister, type Register } from './helpers/registers.js';

let cloud: CloudServer, whole: Register, shop: Register;
let store: number, link: string;
let n = 0;
const key = () => (++n).toString(16).padStart(32, 'a');

const connections = (r: Register, cmd = 'list', payload = {}) => r.ok('POST', '/api/commerce/connections', { cmd, payload });
const relation = async (r: Register) => (await connections(r)).connections.find((c: any) => c.id === link || !link);
const catalog = async (r: Register, search = '') => {
  const rel = await relation(r);
  return (await r.ok('POST', '/api/commerce/catalog', { cmd: 'view', payload: { id: link, revision: rel.revision, search, page: 0 } })).items as any[];
};
const trade = (r: Register, cmd: string, payload: any) => r.api('POST', '/api/commerce/trade', { cmd, payload: { id: link, ...payload } });
const detail = async (r: Register, order: string) => (await r.ok('POST', '/api/commerce/trade', { cmd: 'detail', payload: { id: link, order } }));
/** lines: offer title + unit → quantity */
async function order(lines: Record<string, number>) {
  const items = await catalog(shop), rel = await relation(shop);
  const wanted = Object.fromEntries(Object.entries(lines).map(([name, qty]) => {
    const item = items.find((i) => `${i.title}/${i.unit}` === name);
    assert.ok(item, `${name} is not offered: ${items.map((i) => `${i.title}/${i.unit}`)}`);
    return [item.offer, { qty, price: item.price }];
  }));
  const r = await trade(shop, 'submit', { revision: rel.revision, request: key(), lines: wanted });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as { order: string; added?: string[] };
}
const act = async (r: Register, cmd: string, id: string, qty: (l: any) => any, extra: any = {}) => {
  const d = await detail(r, id);
  const res = await trade(r, cmd, { order: id, revision: d.revision, request: key(), lines: Object.fromEntries(d.lines.map((l: any) => [l.offer, qty(l)])), ...extra });
  assert.equal(res.status, 200, `${cmd}: ${JSON.stringify(res.body)}`);
  return res.body;
};
const confirm = (id: string) => act(whole, 'confirm', id, (l) => ({ qty: l.ordered }));
const ship = async (id: string, qty = (l: any) => ({ qty: l.confirmed - l.shipped - l.cancelled, rest: 'backorder' }) as any, extra = {}) => (await act(whole, 'ship', id, qty, extra)).event as string;
const match = async (id: string) => shop.ok('POST', '/api/commerce/match', { id: link, lines: (await detail(shop, id)).lines });
const receive = async (id: string, shipment: string, change: (l: any, m: any, sent: number) => any = () => ({}), extra = {}) => {
  const d = await detail(shop, id), m = await match(id), sent = d.history.find((h: any) => h.id === shipment).quantities;
  return act(shop, 'receive', id, (l) => ({ qty: sent[l.offer], product: m[l.offer].product || 'new', pieces: m[l.offer].pieces ?? undefined, ...change(l, m[l.offer], sent[l.offer]) }), { shipment, ...extra });
};
const mine = async (name: string) => (await shop.sql('SELECT * FROM products WHERE name=? AND deleted_at IS NULL', name))[0];
const theirs = async (name: string) => (await whole.sql('SELECT * FROM products WHERE name=? AND deleted_at IS NULL', name))[0];
const bills = async (r: Register) => (await r.ok('POST', '/api/commerce/account', { cmd: 'list', payload: { id: link, page: 0 } })).invoices as any[];
const post = async (r: Register, event: string) => {
  const rel = await relation(r), bill = (await bills(r)).find((b) => b.receipt === event);
  const own = rel.selling ? bill.shipment : bill.receipt;
  return r.ok('POST', '/api/commerce/account', { cmd: 'post', payload: { id: link, receipt: bill.receipt, revision: bill.revision, party: rel.party, event: own } });
};

before(async () => {
  cloud = await startCloudServer();
  await cloud.addBusiness('Bekaa Wholesale', 'whole@example.com', 'pass-1234');
  await cloud.addBusiness('Corner Shop', 'shop@example.com', 'pass-1234');
  await cloud.cloud.q("update tenants set online_license_type='lifetime'");
  [whole, shop] = await Promise.all([startRegister(cloud.url, 'whole@example.com', 'pass-1234'), startRegister(cloud.url, 'shop@example.com', 'pass-1234')]);
  for (const r of [whole, shop]) await r.ok('PUT', '/api/commerce/status', { enabled: true });
  const add = (r: Register, body: any) => r.ok('POST', '/api/products', { stock: 0, unit: 'pcs', category: 'Drinks', ...body });
  const items = [
    await add(whole, { name: 'Cola 330', barcodes: ['5281001'], price: 1, price_wholesale: 0.6, cost: 0.5, stock: 1000, units: [{ name: 'Box', factor: 24, price: 22, price_wholesale: 14.4, barcode: '5281024' }] }),
    await add(whole, { name: 'Juice 1L', barcodes: ['5282001'], price: 2, price_wholesale: 1.5, cost: 1, stock: 500, unit: 'pcs', units: [{ name: 'Carton', factor: 12, price: 22, price_wholesale: 18, barcode: '5282012' }] }),
    // Counted by the box, and the wholesaler says what is inside.
    await add(whole, { name: 'Chips 50g', barcodes: ['5283040'], price: 24, price_wholesale: 20, cost: 15, stock: 100, unit: 'box', content_qty: 40, content_unit: 'pcs', content_barcode: '5283001', category: 'Snacks' }),
    // Counted by the carton, contents unknown.
    await add(whole, { name: 'Matches', barcodes: ['5284010'], price: 6, price_wholesale: 5, cost: 4, stock: 100, unit: 'carton', category: 'Household' }),
  ];
  // The shop already sells this cola under another name, by the same barcode, in "unit"s; and juice without barcode.
  await add(shop, { name: 'Cola can', barcodes: ['5281001'], price: 1, cost: 0.55, stock: 10, unit: 'unit' });
  await add(shop, { name: 'Juice 1L', price: 2.2, cost: 1.6, stock: 12, unit: 'حبة' });
  store = (await whole.ok('POST', '/api/commerce/stores', { name: 'Bekaa Wholesale', mode: 'wholesale' })).id;
  for (const p of items) await whole.ok('PUT', `/api/commerce/stores/${store}/listings/${p.id}`, { published: true });
  await whole.ok('POST', '/api/stakeholders', { name: 'Corner Shop', type: 'customer' });
  await shop.ok('POST', '/api/stakeholders', { name: 'Bekaa Wholesale', type: 'supplier' });
  await Promise.all([whole.sync(), shop.sync()]);
  const code = (await connections(whole, 'join')).code;
  await connections(shop, 'join');
  link = (await connections(shop, 'request', { code })).connections[0].id;
  await connections(whole, 'approve', { id: link, revision: (await relation(whole)).revision, level: 'wholesale', days: '30', minimum: '0', credit: '1000' });
  for (const r of [whole, shop]) {
    const [party] = await r.sql("SELECT global_id FROM stakeholders WHERE name IN ('Corner Shop','Bekaa Wholesale') AND type IN ('customer','supplier')");
    await connections(r, 'link', { id: link, revision: (await relation(r)).revision, party: party.global_id });
  }
  const storeId = (await whole.sql('SELECT global_id FROM stores WHERE id=?', store))[0].global_id;
  await whole.ok('POST', '/api/commerce/catalog', { cmd: 'share', payload: { id: link, revision: (await relation(whole)).revision, store: storeId, page: 0 } });
});
after(async () => { await whole?.close(); await shop?.close(); await cloud?.close(); });

test('buy 10 boxes, get 1 free: shown in the marketplace, added to the order, shipped and received as pieces', async () => {
  const cola = await theirs('Cola 330'), box = (await whole.sql('SELECT id FROM product_units WHERE product_id=?', cola.id))[0];
  await whole.ok('POST', '/api/commerce/promotions', { product_id: cola.id, unit_scope: 'unit', uom_id: box.id, buy_qty: 10, free_qty: 1, channel: 'b2b' });
  await whole.sync();
  const offers = await catalog(shop, 'cola');
  assert.deepEqual(offers.map((o) => [o.unit, o.price, o.promo?.buy, o.promo?.free]), [['pcs', 0.6, undefined, undefined], ['Box', 14.4, 10, 1]]);

  const { order: id, added } = await order({ 'Cola 330/Box': 20 });
  assert.equal(added, undefined, 'the barcode shows the shop already has it');
  let d = await detail(shop, id);
  assert.equal(d.total_usd, 288);
  assert.deepEqual(d.lines.map((l: any) => [l.unit, l.ordered, l.price, !!l.free_of]), [['Box', 20, 14.4, false], ['Box', 2, 0, true]]);
  await confirm(id);
  const sent = await ship(id);
  assert.equal((await theirs('Cola 330')).stock, 1000 - 22 * 24);
  const m = Object.values(await match(id)) as any[];
  assert.deepEqual(m.map((x) => [x.name, x.unit, x.pieces, x.sure, x.how]), [['Cola can', 'unit', 24, true, 'linked'], ['Cola can', 'unit', 24, true, 'linked']]);

  // One paid box is missing.
  const event = (await receive(id, sent, (l, _m, q) => (l.free_of ? {} : { qty: q - 1, reason: 'missing' }))).event;
  const own = await mine('Cola can');
  assert.equal(own.stock, 10 + 21 * 24);
  const paid = 19 * 14.4;
  assert.ok(Math.abs(own.cost - (10 * 0.55 + paid) / (10 + 21 * 24)) < 1e-6, `free boxes lower the cost: ${own.cost}`);

  // Accounts: both sides, only what was paid for; free boxes at price 0.
  await post(shop, event); await post(whole, event);
  const buy = await shop.sql("SELECT i.quantity,i.unit_price,i.uom_name,i.uom_factor,i.uom_qty,t.total_amount FROM transaction_items i JOIN transactions t ON t.id=i.transaction_id WHERE t.type='purchase' ORDER BY i.id");
  assert.deepEqual(buy.map((x) => [x.quantity, Math.round(x.unit_price * 24 * 100) / 100, x.uom_name, x.uom_factor, x.uom_qty]), [[456, 14.4, 'Box', 24, 19], [48, 0, 'Box', 24, 2]]);
  assert.ok(Math.abs(buy[0].total_amount - paid) < 1e-9);
  const sell = await whole.sql("SELECT i.quantity,i.unit_price,i.unit_cost FROM transaction_items i JOIN transactions t ON t.id=i.transaction_id WHERE t.type='sale' ORDER BY i.id");
  assert.deepEqual(sell.map((x) => [x.quantity, x.unit_cost]), [[456, 0.5], [48, 0.5]], 'the free boxes count as cost of the sale');
  const balance = async (r: Register, name: string) => (await r.sql('SELECT balance FROM stakeholders WHERE name=?', name))[0].balance;
  assert.ok(Math.abs(Math.abs(await balance(shop, 'Bekaa Wholesale')) - paid) < 1e-6);
  assert.ok(Math.abs(Math.abs(await balance(whole, 'Corner Shop')) - paid) < 1e-6);
});

test('fewer than the promotion needs brings nothing free, and ordering again works the free part out anew', async () => {
  const { order: small } = await order({ 'Cola 330/Box': 9 });
  assert.equal((await detail(shop, small)).lines.length, 1);
  const { order: big } = await order({ 'Cola 330/Box': 10 });
  const rel = await relation(shop);
  const again = await trade(shop, 'repeat', { order: big, revision: rel.revision });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(again.body.lines.map((l: any) => [l.ordered, l.promo]), [[10, { buy: 10, free: 1 }]]);
  for (const id of [small, big]) await act(shop, 'cancel', id, () => ({}), { reason: 'cancelled', lines: undefined });
});

test('an item the shop never had is added on the first order, with barcodes, box, cost and price', async () => {
  // Same name, no barcode, Arabic unit name: matched, not duplicated.
  const { order: juice } = await order({ 'Juice 1L/Carton': 2 });
  assert.equal((await shop.sql("SELECT COUNT(*) n FROM products WHERE name='Juice 1L'"))[0].n, 1);
  assert.equal((Object.values(await match(juice)) as any[])[0].pieces, 12);

  const { order: id, added } = await order({ 'Chips 50g/box': 3 });
  assert.deepEqual(added, ['Chips 50g']);
  const chips = await mine('Chips 50g');
  assert.deepEqual([chips.unit, chips.barcode, chips.stock, chips.cost, chips.price, chips.category, chips.needs_review], ['pcs', '5283001', 0, 0.5, 0.6, 'Snacks', 1]);
  assert.deepEqual(await shop.sql('SELECT name,factor,barcode,price FROM product_units WHERE product_id=?', chips.id), [{ name: 'box', factor: 40, barcode: '5283040', price: 24 }]);
  await confirm(id);
  await receive(id, await ship(id));
  assert.equal((await mine('Chips 50g')).stock, 120, '3 boxes of 40');
  // A second order finds it again: still one product.
  await order({ 'Chips 50g/box': 1 });
  assert.equal((await shop.sql("SELECT COUNT(*) n FROM products WHERE name='Chips 50g'"))[0].n, 1);
});

test('when nobody said what a carton holds, the first delivery asks once and remembers', async () => {
  const { order: id, added } = await order({ 'Matches/carton': 2 });
  assert.deepEqual(added, ['Matches']);
  await confirm(id);
  const sent = await ship(id);
  assert.deepEqual((Object.values(await match(id)) as any[]).map((x) => [x.pieces, x.sure]), [[null, false]]);
  const d = await detail(shop, id);
  const asked = await trade(shop, 'receive', { order: id, revision: d.revision, request: key(), shipment: sent, lines: { [d.lines[0].offer]: { qty: 2, product: (await mine('Matches')).global_id } } });
  assert.equal(asked.body.code, 'B2B_pieces');
  assert.equal((await mine('Matches')).stock, 0);
  await receive(id, sent, () => ({ pieces: 10 }));
  const matches = await mine('Matches');
  assert.deepEqual([matches.stock, matches.cost, matches.unit, matches.barcode], [20, 0.5, 'pcs', null]);
  assert.deepEqual(await shop.sql('SELECT name,factor,barcode FROM product_units WHERE product_id=?', matches.id), [{ name: 'carton', factor: 10, barcode: '5284010' }]);
  const { order: second } = await order({ 'Matches/carton': 1 });
  assert.deepEqual((Object.values(await match(second)) as any[]).map((x) => [x.pieces, x.sure, x.how]), [[10, true, 'linked']]);
});

test('the wholesaler chooses the units it sells by; a listing or a product without them is not lost', async () => {
  await whole.ok('POST', '/api/settings', { b2b_units: JSON.stringify(['box']) });
  await whole.sync();
  assert.deepEqual((await catalog(shop)).map((o) => `${o.title}/${o.unit}`).sort(), ['Chips 50g/box', 'Cola 330/Box', 'Juice 1L/Carton', 'Matches/carton']);
  await whole.ok('POST', '/api/settings', { b2b_units: JSON.stringify(['pallet']) });
  await whole.sync();
  assert.equal((await catalog(shop)).length, 6, 'nothing sold by the pallet: every unit stays');
  await whole.ok('POST', '/api/settings', { b2b_units: '' });
  await whole.sync();
});

test('a partial delivery with a backorder: paid and free boxes, twice, and the stock is exact', async () => {
  const before = (await mine('Cola can')).stock;
  const { order: id } = await order({ 'Cola 330/Box': 10 });
  await confirm(id);
  const first = await ship(id, (l) => (l.free_of ? { qty: 0, rest: 'backorder' } : { qty: 6, rest: 'backorder' }), { reason: 'backordered' });
  await receive(id, first);
  assert.equal((await mine('Cola can')).stock, before + 6 * 24);
  const second = await ship(id);
  await receive(id, second);
  assert.equal((await mine('Cola can')).stock, before + 11 * 24);
  assert.equal((await detail(shop, id)).state, 'shipped');
});

test('what each side can see stays its own', async () => {
  const d = await detail(shop, (await order({ 'Cola 330/Box': 1 })).order);
  assert.ok(!JSON.stringify(d).includes('"cost"'), 'the wholesaler cost never leaves');
  await whole.ok('POST', '/api/settings', { b2b_share_details: '0' });
  await whole.sync();
  assert.equal((await detail(shop, (await order({ 'Cola 330/Box': 1 })).order)).lines[0].details, undefined);
  const rows = await cloud.cloud.q('select count(*)::int n from product_promotions');
  assert.equal(rows[0].n, 1);
  await shop.sync();
  assert.equal((await shop.sql('SELECT COUNT(*) n FROM product_promotions'))[0].n, 0, 'the shop does not receive the wholesaler promotions table');
});

test('without internet: ordering and receiving are refused with a clear reason and nothing changes; later they go through', async () => {
  const { order: id } = await order({ 'Cola 330/Box': 1 });
  await confirm(id);
  const sent = await ship(id), before = (await mine('Cola can')).stock;
  const d = await detail(shop, id), m = (await match(id))[d.lines[0].offer], rel = await relation(shop);
  const lines = { [d.lines[0].offer]: { qty: 1, product: m.product, pieces: m.pieces } }, request = key();
  cloud.online = false;
  try {
    const got = await trade(shop, 'receive', { order: id, revision: d.revision, request, shipment: sent, lines });
    assert.notEqual(got.status, 200);
    const asked = await trade(shop, 'submit', { revision: rel.revision, request: key(), lines: { [d.lines[0].offer]: { qty: 1, price: 14.4 } } });
    assert.notEqual(asked.status, 200);
    assert.equal((await mine('Cola can')).stock, before);
    // The shop keeps selling.
    const own = await mine('Cola can');
    await shop.ok('POST', '/api/transactions', { type: 'sale', items: [{ id: own.id, quantity: 1 }], currency: 'USD', exchange_rate: 1, payments: [{ method: 'cash', amount: own.price, currency: 'USD', exchange_rate: 1 }] });
  } finally { cloud.online = true; }
  const again = await trade(shop, 'receive', { order: id, revision: d.revision, request, shipment: sent, lines });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  await trade(shop, 'receive', { order: id, revision: d.revision, request, shipment: sent, lines }); // a second press
  assert.equal((await mine('Cola can')).stock, before - 1 + 24, 'received once');
});

test('two tills of the shop: an item added by one till\'s order is one product on both, with its stock and box size', async () => {
  await whole.ok('POST', '/api/settings', { b2b_share_details: '1' });
  const p = await whole.ok('POST', '/api/products', { name: 'Tissue', barcodes: ['5285001'], unit: 'pcs', price: 1, price_wholesale: 0.5, cost: 0.3, stock: 600, units: [{ name: 'Box', factor: 30, price: 28, price_wholesale: 15, barcode: '5285030' }] });
  await whole.ok('PUT', `/api/commerce/stores/${store}/listings/${p.id}`, { published: true });
  await whole.sync();
  const { order: id, added } = await order({ 'Tissue/Box': 2 });
  assert.deepEqual(added, ['Tissue']);
  await confirm(id); await receive(id, await ship(id));
  await shop.sync();
  const second = await startRegister(cloud.url, 'shop@example.com', 'pass-1234');
  try {
    await second.sync();
    const rows = await second.sql("SELECT id,stock,barcode,needs_review FROM products WHERE name='Tissue' AND deleted_at IS NULL");
    assert.deepEqual(rows.map((r) => [r.stock, r.barcode, r.needs_review]), [[60, '5285001', 1]]);
    assert.deepEqual((await second.sql('SELECT name,factor FROM product_units WHERE product_id=?', rows[0].id)), [{ name: 'Box', factor: 30 }]);
    // Checked on the second till, seen as checked on the first; and the second till knows the item for the next order.
    await second.ok('PUT', `/api/products/${rows[0].id}`, { name: 'Tissue soft', barcodes: ['5285001'], unit: 'pcs', price: 0.9, cost: 0.5, stock: 60, units: (await second.sql('SELECT id,name,factor,price,barcode FROM product_units WHERE product_id=?', rows[0].id)) });
    await second.sync(); await shop.sync();
    const first = await mine('Tissue soft');
    assert.deepEqual([first?.price, !!first?.needs_review], [0.9, false]);
    const again = await order({ 'Tissue/Box': 1 });
    const found = Object.values(await second.ok('POST', '/api/commerce/match', { id: link, lines: (await detail(second, again.order)).lines })) as any[];
    assert.deepEqual(found.map((x) => [x.name, x.pieces, x.sure]), [['Tissue soft', 30, true]]);
  } finally { await second.close(); }
});

test('a register-only promotion: used on sales here, unknown online, and the free line reaches the cloud and the second till', async () => {
  const p = await whole.ok('POST', '/api/products', { name: 'Soap', barcodes: ['5286001'], unit: 'pcs', price: 2, price_wholesale: 1, cost: 0.5, stock: 100 });
  await whole.ok('PUT', `/api/commerce/stores/${store}/listings/${p.id}`, { published: true });
  const save = (body: any) => whole.ok('POST', '/api/commerce/promotions', { product_id: p.id, buy_qty: 10, free_qty: 1, ...body });
  const { id } = await save({ channel: 'none', at_register: true });
  await whole.sync();
  assert.equal((await catalog(shop, 'soap'))[0].promo, undefined, 'customers don\'t see it');
  const plain = await detail(whole, (await order({ 'Soap/pcs': 10 })).order);
  assert.deepEqual(plain.lines.map((l: any) => [l.ordered, Number(l.price)]), [[10, 1]], 'and an online order gets nothing free');
  await new Promise((r) => setTimeout(r, 1500)); // a change in the same second as the last sync waits for the next change
  const sale = await whole.ok('POST', '/api/transactions', { items: [{ id: p.id, quantity: 10 }, { id: p.id, quantity: 1, promo: true }], currency: 'USD', exchange_rate: 1, payments: [{ amount: 20, method: 'cash', currency: 'USD', exchange_rate: 1 }] });
  await whole.sync();
  const rows = await cloud.cloud.q("select i.quantity,i.unit_price,i.promo_buy,i.promo_free from transaction_items i join products p on p.global_id=i.product_id where p.name='Soap' and i.quantity<=10 order by i.quantity desc");
  assert.deepEqual(rows.map((r: any) => [r.quantity, r.unit_price, r.promo_buy, r.promo_free].map((v) => v === null ? null : Number(v))), [[10, 2, null, null], [1, 0, 10, 1]]);
  const second = await startRegister(cloud.url, 'whole@example.com', 'pass-1234');
  try {
    await second.sync();
    const [mineToo] = (await second.ok('GET', '/api/products')).filter((x: any) => x.name === 'Soap');
    assert.deepEqual([mineToo.stock, mineToo.promos?.map((x: any) => [x.buy, x.free])], [89, [[10, 1]]]);
    assert.deepEqual((await second.sql('SELECT quantity,promo_buy FROM transaction_items WHERE product_id=? ORDER BY quantity DESC', mineToo.id)).map((r) => [r.quantity, r.promo_buy]), [[10, null], [1, 10]]);
    // Switched off on the second till: the first one stops giving it after the next sync.
    await new Promise((r) => setTimeout(r, 1500));
    const [row] = await second.ok('GET', `/api/commerce/promotions?product_id=${mineToo.id}`);
    await second.ok('POST', '/api/commerce/promotions', { id: row.id, product_id: mineToo.id, buy_qty: 10, free_qty: 1, channel: 'none', at_register: true, active: false });
    await second.sync(); await whole.sync();
    assert.equal((await whole.ok('GET', '/api/products')).find((x: any) => x.id === p.id).promos, undefined);
  } finally { await second.close(); }
  // Online only: the other way round.
  await save({ id, channel: 'b2b', at_register: false }); await whole.sync();
  assert.deepEqual((await catalog(shop, 'soap'))[0].promo, { buy: 10, free: 1, ends: null });
  assert.equal((await whole.api('POST', '/api/transactions', { items: [{ id: p.id, quantity: 10 }, { id: p.id, quantity: 1, promo: true }], currency: 'USD', exchange_rate: 1, payments: [] })).body.code, 'PROMO_CHANGED');
  assert.ok(sale.id);
  await whole.ok('DELETE', `/api/commerce/promotions/${id}`);
});

test('promotions have permissions and stay in their own business', async () => {
  await shop.ok('POST', '/api/users', { name: 'Cash Ier', pin: '7391', role: 'cashier' });
  const [cashier] = await shop.sql("SELECT id FROM users WHERE name='Cash Ier'");
  assert.equal((await shop.api('POST', '/api/commerce/promotions', { product_id: 1, buy_qty: 1, free_qty: 1 }, cashier.id)).status, 403);
  const [promo] = await whole.sql('SELECT id FROM product_promotions WHERE deleted_at IS NULL');
  assert.equal((await shop.api('DELETE', `/api/commerce/promotions/${promo.id}`)).status, 404);
  for (const bad of [{ buy_qty: 0, free_qty: 1 }, { buy_qty: 1.5, free_qty: 1 }, { buy_qty: 10, free_qty: -1 }, { buy_qty: 10, free_qty: 1, starts_at: '2026-12-31', ends_at: '2026-12-30' }]) {
    const r = await whole.api('POST', '/api/commerce/promotions', { product_id: (await theirs('Cola 330')).id, ...bad });
    assert.deepEqual([r.status, r.body.code], [400, 'PROMO_INVALID'], JSON.stringify(bad));
  }
  // Ended and switched-off promotions disappear from the marketplace.
  const cola = (await theirs('Cola 330')).id, [row] = await whole.sql('SELECT * FROM product_promotions WHERE product_id=? AND deleted_at IS NULL', cola);
  const save = (extra: any) => whole.ok('POST', '/api/commerce/promotions', { id: row.id, product_id: cola, unit_scope: 'unit', uom_id: row.uom_id, buy_qty: 10, free_qty: 1, channel: 'b2b', ...extra });
  const shown = async () => { await whole.sync(); return !!(await catalog(shop, 'cola')).find((o) => o.unit === 'Box')!.promo; };
  assert.equal(await shown(), true);
  await save({ active: false }); assert.equal(await shown(), false);
  await save({ starts_at: '2020-01-01', ends_at: '2020-02-01' }); assert.equal(await shown(), false);
  await save({ starts_at: '2099-01-01' }); assert.equal(await shown(), false);
  await save({ channel: 'store' }); assert.equal(await shown(), false);
  await save({}); assert.equal(await shown(), true);
  await whole.ok('DELETE', `/api/commerce/promotions/${row.id}`); assert.equal(await shown(), false);
});
