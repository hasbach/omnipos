// The register side of the online monitor, against the real cloud SQL over HTTP: a sale made on the monitor
// arrives here with its user, payments and stock change (once), and a photographed invoice is read here, reviewed
// on the phone and lands on the Purchases page.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startCloudServer, type CloudServer } from './helpers/cloudServer.js';

let cloud: CloudServer;
let app: any, sync: any, inbox: any, session: any;
let tenantId: number, shop: string;
const phone = () => ({ uid: shop, session: '00000000-0000-4000-8000-000000000777' });
const rpc = (fn: string, args: any) => cloud.cloud.rpc(phone(), fn, args);
let clock = Date.now();
const cycle = async () => { clock += 10 * 60_000; await sync.runSyncCycleAt(clock); };
const poll = async () => { inbox.resetMonitorInbox(); await inbox.checkMonitorInbox(session.getActiveSession()); };
const realFetch = globalThis.fetch;

before(async () => {
  cloud = await startCloudServer();
  process.env.SUPABASE_URL = cloud.url;
  const { createTestApp } = await import('./helpers/testApp.js');
  app = await createTestApp();
  sync = await import('../server/sync.js');
  inbox = await import('../server/monitorInbox.js');
  session = await import('../server/session.js');
  shop = await cloud.addBusiness('Corner Shop', 'corner@example.com', 'secret-pass');
  const login = await app.api('POST', '/api/auth/login', { body: { email: 'corner@example.com', password: 'secret-pass' } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  tenantId = session.getActiveSession().localId;
  app.db.prepare("UPDATE users SET pin='1234' WHERE tenant_id=?").run(tenantId);
  const add = (body: any) => app.api('POST', '/api/products', { tenantId, body });
  const milk = await add({ name: 'Milk 1L', barcode: '111', price: 2, cost: 1, stock: 50, category: 'Dairy', units: [{ name: 'Carton', factor: 12, price: 20, barcode: '111-12' }] });
  assert.equal(milk.status, 200, JSON.stringify(milk.body));
  await add({ name: 'Cheese', barcode: '222', price: 5, cost: 3, stock: 20, category: 'Dairy' });
  await app.api('POST', '/api/stakeholders', { tenantId, body: { name: 'Dairy Farm', type: 'supplier' } });
  await app.api('POST', '/api/stakeholders', { tenantId, body: { name: 'Nadim', type: 'customer' } });
  await app.api('POST', '/api/users', { tenantId, body: { name: 'Lina', pin: '4321', role: 'cashier' } });
  await cycle();
  await poll();
});
after(async () => { globalThis.fetch = realFetch; await app.close(); await cloud.close(); });

const signIn = async (name: string, pin: string) => {
  const ctx = await rpc('monitor_context', {});
  return (await rpc('monitor_login', { p_user: ctx.users.find((u: any) => u.name === name).id, p_pin: pin })).token as string;
};
const stock = (name: string) => app.db.prepare('SELECT stock FROM products WHERE tenant_id=? AND name=?').get(tenantId, name).stock;

test('a sale made on the monitor reaches the register: user, split payment, unit, balance and stock, exactly once', async () => {
  const t = await signIn('Lina', '4321');
  const products = (await rpc('monitor_catalog', { p_token: t })).rows;
  const setup = await rpc('monitor_setup', { p_token: t });
  const milk = products.find((p: any) => p.name === 'Milk 1L');
  const sale = { key: 'phone-sale-1', customer: setup.customers.find((c: any) => c.name === 'Nadim').id, total: 22,
    items: [{ product: milk.id, unit: milk.units[0].id, quantity: 1 }, { product: milk.id, quantity: 1 }],
    payments: [{ method: 'cash', currency: 'USD', amount: 12 }, { method: 'credit', currency: 'USD', amount: 10 }] };
  assert.ok((await rpc('monitor_sale', { p_token: t, p_sale: sale })).id);
  assert.equal(stock('Milk 1L'), 50);
  // Meanwhile the register sells one itself: the case where the cloud's own stock change used to be lost.
  const id = app.db.prepare("SELECT id FROM products WHERE tenant_id=? AND name='Milk 1L'").get(tenantId).id;
  await app.api('POST', '/api/transactions', { tenantId, body: { type: 'sale', items: [{ id, quantity: 1 }], currency: 'USD', exchange_rate: 1, payments: [{ method: 'cash', amount: 2, currency: 'USD', exchange_rate: 1 }] } });
  await cycle();
  await poll(); await poll(); await poll();
  assert.equal(stock('Milk 1L'), 50 - 13 - 1);
  const tx = app.db.prepare("SELECT t.*,u.name user_name,s.name party,s.balance FROM transactions t JOIN users u ON u.id=t.user_id JOIN stakeholders s ON s.id=t.stakeholder_id WHERE t.terminal_id='MONITOR'").get();
  assert.deepEqual([tx.user_name, tx.party, tx.balance, tx.total_amount, tx.terminal_sequence], ['Lina', 'Nadim', -10, 22, 1]);
  const items = app.db.prepare('SELECT quantity,uom_name,uom_qty,unit_cost FROM transaction_items WHERE transaction_id=? ORDER BY quantity DESC').all(tx.id);
  assert.deepEqual(items, [{ quantity: 12, uom_name: 'Carton', uom_qty: 1, unit_cost: 1 }, { quantity: 1, uom_name: null, uom_qty: null, unit_cost: 1 }]);
  await cycle();
  assert.equal(Number((await cloud.cloud.q("select stock from products where name='Milk 1L'"))[0].stock), 36, 'cloud and register agree');
  assert.equal((await rpc('monitor_catalog', { p_token: t })).rows.find((p: any) => p.id === milk.id).stock, 36);
});

const image = Buffer.from('x'.repeat(300)).toString('base64');
const invoice = { supplier_name: 'Dairy Farm', invoice_number: 'F-77', invoice_date: '2026-12-29', currency: 'USD', total: 46,
  lines: [{ name: 'Milk 1L', barcode: '111', quantity: 3, unit: 'carton', unit_price: 10 }, { name: 'Goat cheese 200g', quantity: 4, unit_price: 4 }] };

test('a register without the AI key never takes a photo, and says so to the phone', async () => {
  const t = await signIn('Lina', '4321');
  await rpc('monitor_scan_add', { p_token: t, p_media_type: 'image/jpeg', p_image: image });
  await poll();
  const list = await rpc('monitor_scans', { p_token: t });
  assert.equal(list.scans[0].status, 'uploaded');
  assert.equal(list.reader, null);
  assert.ok(list.register);
});

test('photo -> read on the register -> reviewed on the phone -> Purchases page -> gone when used', async () => {
  const t = await signIn('Lina', '4321');
  app.db.prepare("INSERT OR REPLACE INTO local_tenant_settings(tenant_id,key,value) VALUES (?,'anthropic_api_key','test-key')").run(tenantId);
  let asked: any = null;
  globalThis.fetch = (async (url: any, init: any) => {
    if (!String(url).startsWith('https://api.anthropic.com')) return realFetch(url, init);
    asked = JSON.parse(init.body);
    return new Response(JSON.stringify({ content: [{ type: 'tool_use', name: 'record_invoice', input: invoice }] }), { status: 200 });
  }) as any;
  await poll();
  assert.equal(asked.messages[0].content[0].source.data, image, 'the photo itself was read');
  const { scans } = await rpc('monitor_scans', { p_token: t });
  assert.equal(scans[0].status, 'read');
  assert.equal(scans[0].supplier, 'Dairy Farm');
  const full = await rpc('monitor_scan', { p_token: t, p_id: scans[0].id });
  const [milk, cheese] = full.result.lines;
  assert.ok(full.result.supplier && milk.product && milk.unit_id && milk.sure, 'supplier, product and unit recognised');
  assert.equal(cheese.product, null, 'an unknown item is left for the person to choose');
  assert.ok(!JSON.stringify(full).includes('test-key'));

  const products = (await rpc('monitor_catalog', { p_token: t })).rows;
  const review = { ...full.result, lines: [milk, { ...cheese, product: products.find((p: any) => p.name === 'Cheese').id }] };
  assert.equal((await rpc('monitor_scan_save', { p_token: t, p_id: full.id, p_revision: 1, p_review: review, p_send: true })).error, 'changed');
  assert.equal((await rpc('monitor_scan_save', { p_token: t, p_id: full.id, p_revision: full.revision, p_review: review, p_send: true })).status, 'sent');

  const list = await app.api('GET', '/api/monitor-scans', { tenantId });
  assert.equal(list.body.scans.length, 1);
  assert.equal(list.body.scans[0].user_name, 'Lina');
  const open = await app.api('GET', `/api/monitor-scans/${full.id}`, { tenantId });
  const d = open.body.draft;
  assert.ok(open.body.image.startsWith('data:image/jpeg;base64,'));
  const local = (name: string) => app.db.prepare('SELECT id FROM products WHERE tenant_id=? AND name=?').get(tenantId, name).id;
  assert.deepEqual(d.lines.map((l: any) => [l.product_id, l.uom_id !== 'base' && l.uom_id !== '', l.quantity, l.unit_price]), [[local('Milk 1L'), true, 3, 10], [local('Cheese'), false, 4, 4]]);
  assert.equal(d.supplier_id, app.db.prepare("SELECT id FROM stakeholders WHERE name='Dairy Farm'").get().id);
  // A cashier may scan on the phone but not open purchases on the desktop.
  const lina = app.db.prepare("SELECT id FROM users WHERE name='Lina'").get().id;
  assert.equal((await app.api('GET', '/api/monitor-scans', { tenantId, userId: lina })).status, 403);
  await app.api('POST', `/api/monitor-scans/${full.id}/done`, { tenantId, body: {} });
  assert.equal((await app.api('GET', '/api/monitor-scans', { tenantId })).body.scans.length, 0);
  assert.equal((await app.api('GET', `/api/monitor-scans/${full.id}`, { tenantId })).status, 404);
});

test('a photo the AI cannot read comes back to the phone, which can still type it in and send it', async () => {
  const t = await signIn('Lina', '4321');
  const s = await rpc('monitor_scan_add', { p_token: t, p_media_type: 'image/jpeg', p_image: image });
  globalThis.fetch = (async (url: any, init: any) => (String(url).startsWith('https://api.anthropic.com') ? new Response('{}', { status: 401 }) : realFetch(url, init))) as any;
  await poll();
  const failed = await rpc('monitor_scan', { p_token: t, p_id: s.id });
  assert.deepEqual([failed.status, failed.error], ['failed', 'scan_key_rejected']);
  const products = (await rpc('monitor_catalog', { p_token: t })).rows;
  const typed = { currency: 'USD', total: 10, lines: [{ name: 'Milk', product: products[0].id, quantity: 1, unit_price: 10 }] };
  assert.equal((await rpc('monitor_scan_save', { p_token: t, p_id: s.id, p_revision: failed.revision, p_review: typed, p_send: true })).status, 'sent');
});

test('offline: the register keeps working and picks everything up when the connection returns', async () => {
  globalThis.fetch = realFetch;
  const t = await signIn('Lina', '4321');
  const cheese = (await rpc('monitor_catalog', { p_token: t })).rows.find((p: any) => p.name === 'Cheese');
  await rpc('monitor_sale', { p_token: t, p_sale: { key: 'phone-sale-2', total: 10, items: [{ product: cheese.id, quantity: 2 }], payments: [{ method: 'card', currency: 'USD', amount: 10 }] } });
  cloud.online = false;
  await poll();
  assert.equal(stock('Cheese'), 20);
  assert.deepEqual((await app.api('GET', '/api/monitor-scans', { tenantId })).body, { available: false, scans: [] });
  cloud.online = true;
  await poll(); await cycle(); await poll();
  assert.equal(stock('Cheese'), 18);
});
