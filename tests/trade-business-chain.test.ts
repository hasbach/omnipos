// Every kind of business in one chain, each on its own register: manufacturer → importer → distributor →
// wholesaler → retailer, plus a service business that buys and a second shop that must see nothing. The first
// one adds an item; everyone after gets it by ordering. The chain ends at a retail counter: a cashier signs in on
// the online monitor and sells single pieces with a split payment.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startCloudServer, type CloudServer } from './helpers/cloudServer.js';
import { startRegister, type Register } from './helpers/registers.js';

const ROLES = ['manufacturer', 'importer', 'distributor', 'wholesaler', 'retailer', 'service'] as const;
type Role = typeof ROLES[number] | 'other';
let cloud: CloudServer;
const reg = {} as Record<Role, Register>;
const uid = {} as Record<Role, string>;
let n = 0;
const key = () => (++n).toString(16).padStart(32, 'c');

class Link {
  id = '';
  constructor(public seller: Role, public buyer: Role) {}
  rel = async (r: Register) => (await r.ok('POST', '/api/commerce/connections', { cmd: 'list', payload: {} })).connections.find((c: any) => c.id === this.id);
  private cmd = (r: Register, cmd: string, payload = {}) => r.ok('POST', '/api/commerce/connections', { cmd, payload });
  async open() {
    const s = reg[this.seller], b = reg[this.buyer];
    await s.ok('POST', '/api/stakeholders', { name: `C-${this.buyer}`, type: 'customer' });
    await b.ok('POST', '/api/stakeholders', { name: `S-${this.seller}`, type: 'supplier' });
    await Promise.all([s.sync(), b.sync()]);
    const code = (await this.cmd(s, 'join')).code;
    await this.cmd(b, 'join');
    const known = new Set((await this.cmd(b, 'list')).connections.map((c: any) => c.id));
    this.id = (await this.cmd(b, 'request', { code })).connections.find((c: any) => !known.has(c.id)).id;
    await this.cmd(s, 'approve', { id: this.id, revision: (await this.rel(s)).revision, level: 'wholesale', days: '30', minimum: '0', credit: '100000' });
    for (const [r, name] of [[s, `C-${this.buyer}`], [b, `S-${this.seller}`]] as const) {
      const [p] = await r.sql('SELECT global_id FROM stakeholders WHERE name=? AND deleted_at IS NULL', name);
      await this.cmd(r, 'link', { id: this.id, revision: (await this.rel(r)).revision, party: p.global_id });
    }
    const store = (await s.sql("SELECT global_id FROM stores WHERE deleted_at IS NULL AND name='Trade' LIMIT 1"))[0].global_id;
    await s.ok('POST', '/api/commerce/catalog', { cmd: 'share', payload: { id: this.id, revision: (await this.rel(s)).revision, store, page: 0 } });
  }
  trade = (r: Register, cmd: string, payload: any) => r.ok('POST', '/api/commerce/trade', { cmd, payload: { id: this.id, ...payload } });
  detail = (r: Register, order: string) => this.trade(r, 'detail', { order });
  catalog = async () => (await reg[this.buyer].ok('POST', '/api/commerce/catalog', { cmd: 'view', payload: { id: this.id, revision: (await this.rel(reg[this.buyer])).revision, search: '', page: 0 } })).items as any[];
  /** Orders, confirms, ships and receives; returns what the buyer was told was added. */
  async buy(unit: string, qty: number) {
    const s = reg[this.seller], b = reg[this.buyer];
    const item = (await this.catalog()).find((i) => i.unit === unit);
    assert.ok(item, `${this.seller} offers ${JSON.stringify((await this.catalog()).map((i) => i.unit))}, not ${unit}`);
    const { order, added } = await this.trade(b, 'submit', { revision: (await this.rel(b)).revision, request: key(), lines: { [item.offer]: { qty, price: item.price } } });
    const step = async (r: Register, cmd: string, line: (l: any) => any, extra = {}) => {
      const d = await this.detail(r, order);
      return this.trade(r, cmd, { order, revision: d.revision, request: key(), lines: Object.fromEntries(d.lines.map((l: any) => [l.offer, line(l)])), ...extra });
    };
    await step(s, 'confirm', (l) => ({ qty: l.ordered }));
    const { event } = await step(s, 'ship', (l) => ({ qty: l.confirmed, rest: 'backorder' }));
    const m = await b.ok('POST', '/api/commerce/match', { id: this.id, lines: (await this.detail(b, order)).lines });
    await step(b, 'receive', (l) => ({ qty: l.shipped, product: m[l.offer].product, pieces: m[l.offer].pieces }), { shipment: event });
    return { order, added, item, match: Object.values(m) as any[], lines: (await this.detail(b, order)).lines as any[] };
  }
}
const product = async (role: Role) => (await reg[role].sql("SELECT * FROM products WHERE name='Rose water' AND deleted_at IS NULL"))[0];
/** A business that received the item publishes it for the next one. */
async function publish(role: Role, wholesale: Record<string, number> & { base: number }) {
  const r = reg[role], p = await product(role);
  const units = await r.sql('SELECT id,name,factor,barcode,price FROM product_units WHERE product_id=? AND deleted_at IS NULL', p.id);
  const barcodes = p.barcode ? [p.barcode] : [];
  await r.ok('PUT', `/api/products/${p.id}`, { name: p.name, barcodes, price: Math.max(p.price, wholesale.base), price_wholesale: wholesale.base, cost: p.cost, stock: p.stock, unit: p.unit, category: p.category,
    units: units.map((u) => ({ ...u, price_wholesale: wholesale[u.name] ?? 0 })) });
  await r.ok('PUT', `/api/commerce/stores/${(await r.sql("SELECT id FROM stores WHERE name='Trade'"))[0].id}/listings/${p.id}`, { published: true });
  await r.sync();
}

before(async () => {
  cloud = await startCloudServer();
  const all: Role[] = [...ROLES, 'other'];
  for (const role of all) uid[role] = await cloud.addBusiness(role, `${role}@example.com`, 'pass-1234');
  await cloud.cloud.q("update tenants set online_license_type='lifetime'");
  await Promise.all(all.map(async (role) => {
    const r = reg[role] = await startRegister(cloud.url, `${role}@example.com`, 'pass-1234');
    await r.ok('PUT', '/api/commerce/status', { enabled: true });
    await r.ok('POST', '/api/commerce/stores', { name: 'Trade', mode: 'wholesale' });
  }));
});
after(async () => { await Promise.all(Object.values(reg).map((r) => r.close())); await cloud?.close(); });

const links = {} as Record<string, Link>;
async function connect(seller: Role, buyer: Role) { const l = new Link(seller, buyer); await l.open(); return links[`${seller}>${buyer}`] = l; }

test('manufacturer sells pallets of boxes; the importer gets the item with everything, counted in pieces', async () => {
  const made = await reg.manufacturer.ok('POST', '/api/products', { name: 'Rose water', barcodes: ['5290012'], unit: 'box', price: 30, price_wholesale: 12, cost: 8, stock: 1000, category: 'Pantry',
    content_qty: 12, content_unit: 'bottle', content_barcode: '5290001', units: [{ name: 'Pallet', factor: 50, price: 1400, price_wholesale: 550, barcode: '5290600' }] });
  const store = (await reg.manufacturer.sql("SELECT id FROM stores WHERE name='Trade'"))[0].id;
  await reg.manufacturer.ok('PUT', `/api/commerce/stores/${store}/listings/${made.id}`, { published: true });
  await reg.manufacturer.ok('POST', '/api/settings', { b2b_units: '["pallet","box"]' });
  // Buy 1 pallet, get 1 box free cannot be said in one unit; per pallet it is "buy 2 get 1".
  await reg.manufacturer.ok('POST', '/api/commerce/promotions', { product_id: made.id, unit_scope: 'any', buy_qty: 2, free_qty: 1 });
  const link = await connect('manufacturer', 'importer');
  const got = await link.buy('Pallet', 2);
  assert.deepEqual(got.added, ['Rose water']);
  assert.deepEqual(got.lines.map((l) => [l.ordered, l.price, !!l.free_of]), [[2, 550, false], [1, 0, true]]);
  const p = await product('importer');
  assert.deepEqual([p.unit, p.stock, p.barcode, p.category], ['bottle', 3 * 50 * 12, '5290001', 'Pantry']);
  assert.ok(Math.abs(p.cost - 1100 / 1800) < 1e-6, String(p.cost));
  assert.deepEqual((await reg.importer.sql('SELECT name,factor,barcode FROM product_units WHERE product_id=? ORDER BY factor', p.id)).map((u) => [u.name, u.factor, u.barcode]), [['box', 12, '5290012'], ['Pallet', 600, '5290600']]);
  assert.equal((await product('manufacturer')).stock, 1000 - 150);
});

test('importer → distributor → wholesaler: boxes in, pieces in stock, each with its own price and cost', async () => {
  await publish('importer', { base: 1.2, box: 14, Pallet: 650 });
  await (await connect('importer', 'distributor')).buy('box', 30);
  let p = await product('distributor');
  assert.deepEqual([p.stock, Math.round(p.cost * 1e4) / 1e4], [360, 1.1667]);
  await publish('distributor', { base: 1.5, box: 17 });
  await (await connect('distributor', 'wholesaler')).buy('box', 10);
  p = await product('wholesaler');
  assert.deepEqual([p.stock, p.needs_review, (await product('distributor')).stock], [120, 1, 240]);
  assert.equal((await reg.wholesaler.sql("SELECT COUNT(*) n FROM products WHERE name='Rose water'"))[0].n, 1);
});

test('a wholesaler that counts by the box sells to a shop that counts by the piece, and to a service business', async () => {
  // This wholesaler prefers to keep the item by the box: 120 bottles = 10 boxes.
  const p = await product('wholesaler');
  await reg.wholesaler.ok('PUT', `/api/products/${p.id}`, { name: p.name, barcodes: ['5290012'], unit: 'box', price: 24, price_wholesale: 20, cost: 17, stock: 10, category: p.category, units: [], content_qty: 12, content_unit: 'pcs', content_barcode: '5290001' });
  assert.ok(!(await product('wholesaler')).needs_review, 'saved by a person: checked');
  await reg.wholesaler.ok('PUT', `/api/commerce/stores/${(await reg.wholesaler.sql("SELECT id FROM stores WHERE name='Trade'"))[0].id}/listings/${p.id}`, { published: true });
  const cards = await connect('wholesaler', 'retailer');
  const got = await cards.buy('box', 2);
  assert.deepEqual(got.item.content, { qty: 12, unit: 'pcs' });
  const mine = await product('retailer');
  assert.deepEqual([mine.unit, mine.stock, mine.barcode], ['pcs', 24, '5290001']);
  assert.equal(Math.round(mine.cost * 1e4) / 1e4, 1.6667);
  await (await connect('wholesaler', 'service')).buy('box', 1);
  assert.equal((await product('service')).stock, 12);
  assert.equal((await product('wholesaler')).stock, 7);
});

test('retail counter: a cashier signs in on the monitor with a PIN and sells 3 pieces, cash and card', async () => {
  const shop = reg.retailer;
  await shop.ok('POST', '/api/users', { name: 'Rima', pin: '4826', role: 'cashier' });
  await shop.sync();
  const rpc = (fn: string, args: any) => cloud.cloud.rpc({ uid: uid.retailer, session: '00000000-0000-4000-8000-0000000000aa' }, fn, args);
  const ctx = await rpc('monitor_context', {});
  const token = (await rpc('monitor_login', { p_user: ctx.users.find((u: any) => u.name === 'Rima').id, p_pin: '4826' })).token;
  const row = (await rpc('monitor_catalog', { p_token: token })).rows.find((p: any) => p.name === 'Rose water');
  assert.deepEqual([row.stock, row.unit], [24, 'pcs']);
  const total = Math.round(3 * row.price * 100) / 100;
  const sold = await rpc('monitor_sale', { p_token: token, p_sale: { key: 'chain-sale-1', total, items: [{ product: row.id, quantity: 3 }], payments: [{ method: 'cash', currency: 'USD', amount: 2 }, { method: 'card', currency: 'USD', amount: Math.round((total - 2) * 100) / 100 }] } });
  assert.ok(sold.id, JSON.stringify(sold));
  await shop.sync(); await shop.sync();
  assert.equal((await product('retailer')).stock, 21);
  const [sale] = await shop.sql("SELECT t.id,t.total_amount,u.name FROM transactions t JOIN users u ON u.id=t.user_id WHERE t.type='sale'");
  assert.deepEqual([sale.total_amount, sale.name], [total, 'Rima']);
  assert.deepEqual((await shop.sql('SELECT method FROM payments WHERE transaction_id=? ORDER BY method', sale.id)).map((x) => x.method), ['card', 'cash']);
});

test('nobody outside the chain sees anything', async () => {
  await reg.other.sync();
  const rel = await reg.other.ok('POST', '/api/commerce/connections', { cmd: 'list', payload: {} });
  assert.deepEqual(rel.connections, []);
  assert.equal((await reg.other.sql("SELECT COUNT(*) n FROM products WHERE name='Rose water'"))[0].n, 0);
  const link = links['wholesaler>retailer'].id;
  for (const [url, body] of [['/api/commerce/catalog', { cmd: 'view', payload: { id: link, revision: 1, search: '', page: 0 } }], ['/api/commerce/trade', { cmd: 'list', payload: { id: link, page: 0 } }]] as const) {
    const r = await reg.other.api('POST', url, body);
    assert.notEqual(r.status, 200, `${url} answered ${JSON.stringify(r.body).slice(0, 200)}`);
  }
  // The shop's accounts and the importer's prices never travel up or down the chain.
  const seen = JSON.stringify(await links['wholesaler>retailer'].catalog());
  assert.ok(!seen.includes('importer') && !/"cost"/.test(seen));
});
