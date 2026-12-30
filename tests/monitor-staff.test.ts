// Online monitor for staff, in the cloud database itself: PIN sign-in, lock-out, role permissions, closed
// tables, the whole catalogue, and sales with units, split payment and the signed-in user.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createCloudDb, type CloudDb, type Who } from './helpers/cloudDb.js';
import { saleLineUnitPrice, uomUnitPrice } from '../server/pricing.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../server/permissions.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = id(1), B = id(2);
const browser: Who = { uid: A, session: id(901) };   // the monitor in shop A's browser
const register: Who = { uid: A, session: id(902) };  // shop A's desktop register
const other: Who = { uid: B, session: id(903) };
const U = { admin: id(11), cashier: id(12), manager: id(13), accountant: id(14), off: id(15), b: id(16) };
const P = { cola: id(21), water: id(22), rice: id(23), deal: id(24), b: id(25), hidden: id(26) };
const PACK = id(31), BOX = id(32);
const C = { walkin: id(41), nadim: id(42), whole: id(43), b: id(44) };
let db: CloudDb;

before(async () => {
  db = await createCloudDb();
  await db.q(`insert into tenants(global_id,name,email,password) values ('${A}','Shop A','a@x','h'),('${B}','Shop B','b@x','h')`);
  await db.q(`insert into users(global_id,tenant_id,name,pin,role,active) values ('${U.admin}','${A}','Admin','1111','admin',1),
    ('${U.cashier}','${A}','Lina','2222','cashier',1),('${U.manager}','${A}','Mona','3333','manager',1),
    ('${U.accountant}','${A}','Omar','4444','accountant',1),('${U.off}','${A}','Gone','5555','cashier',0),('${U.b}','${B}','Boss','1111','admin',1)`);
  await db.q(`insert into products(global_id,tenant_id,name,barcode,price,cost,stock,price_wholesale,category) values
    ('${P.cola}','${A}','Cola','5281',1.5,1,100,1.2,'Drinks'),('${P.water}','${A}','Water','5282',0.5,0.2,50,null,'Drinks'),
    ('${P.rice}','${A}','Rice',null,3,2,10,null,'Food'),('${P.b}','${B}','Other shop item','999',9,1,5,null,'x')`);
  await db.q(`insert into products(global_id,tenant_id,name,price,stock,is_bundle) values ('${P.deal}','${A}','Deal',4,0,1)`);
  await db.q(`insert into products(global_id,tenant_id,name,price,active) values ('${P.hidden}','${A}','Disabled',4,0)`);
  await db.q(`insert into product_bundle_items(tenant_id,bundle_id,component_id,quantity,sort_order) values ('${A}','${P.deal}','${P.cola}',2,0),('${A}','${P.deal}','${P.rice}',1,1)`);
  await db.q(`insert into product_units(global_id,tenant_id,product_id,name,factor,price,barcode,price_wholesale) values
    ('${PACK}','${A}','${P.cola}','Pack',6,8,'5281-6',null),('${BOX}','${A}','${P.cola}','Box',24,30,'5281-24',27)`);
  await db.q(`insert into product_barcodes(product_id,barcode) values ('${P.water}','ALT-1')`);
  await db.q(`insert into stakeholders(global_id,tenant_id,name,type,balance,price_level,local_rate,discount_percent) values
    ('${C.walkin}','${A}','Walk-in Customer','customer',0,'retail',null,null),('${C.nadim}','${A}','Nadim','customer',0,'retail',90000,10),
    ('${C.whole}','${A}','Corner shop','customer',0,'wholesale',null,null),('${C.b}','${B}','B client','customer',0,'retail',null,null)`);
  await db.q(`insert into currencies(tenant_id,local_id,code,symbol,rate,is_default) values ('${A}',1,'USD','$',1,1),('${A}',2,'LBP','LL',89500,0)`);
  await db.q(`insert into monitor_snapshot(tenant_id,summary) values ('${A}','{"sales":5}')`);
});
after(() => db.close());

const login = async (user: string, pin: string, who = browser) => db.rpc(who, 'monitor_login', { p_user: user, p_pin: pin });
const token = async (user: string, pin: string) => (await login(user, pin)).token as string;
let n = 0;
const sale = (t: string, s: any) => db.rpc(browser, 'monitor_sale', { p_token: t, p_sale: { key: `sale-key-${++n}`, ...s } });
const cash = (amount: number) => [{ method: 'cash', currency: 'USD', amount }];

test('before the monitor starts, the browser is an ordinary business session; afterwards every table is closed to it', async () => {
  assert.equal((await db.as(browser, 'select * from products')).length, 5);
  const ctx = await db.rpc(browser, 'monitor_context');
  assert.equal(ctx.staff, true);
  assert.equal(ctx.tenant.name, 'Shop A');
  assert.deepEqual(ctx.users.map((u: any) => u.name), ['Admin', 'Lina', 'Mona', 'Omar'], 'active users only, administrator first');
  assert.ok(!JSON.stringify(ctx).includes('2222') && !JSON.stringify(ctx).includes('pin'), 'PINs never leave the database');

  const tables = (await db.q(`select c.relname t from pg_class c join pg_namespace s on s.oid=c.relnamespace where s.nspname='public' and c.relkind='r' and c.relrowsecurity`)).map((r) => r.t);
  for (const t of tables) {
    const rows = await db.as(browser, `select * from ${t}`).catch((e) => { assert.match(e.message, /permission denied/, t); return []; });
    assert.equal(rows.length, 0, `${t} must be closed to the monitor's browser`);
  }
  await assert.rejects(db.as(browser, `insert into products(tenant_id,name,price) values ('${A}','x',1)`), /row-level security/);
  assert.equal((await db.as(browser, `update users set pin='0000' returning 1`)).length, 0);
  await assert.rejects(db.rpc(browser, 'record_online_sale', { p_items: [{ product_id: P.cola, quantity: 1 }], p_stakeholder_id: C.walkin, p_method: 'cash', p_idempotency_key: 'k' }), /not found/);
  // The register's own session is untouched.
  assert.equal((await db.as(register, 'select * from products')).length, 5);
  assert.equal((await db.as(register, `update products set reorder_point=1 where global_id='${P.rice}' returning 1`)).length, 1);
});

test('PIN sign-in: right PIN, wrong PIN, disabled user, other shop, and a lock after five wrong PINs', async () => {
  const ok = await login(U.cashier, '2222');
  assert.equal(ok.user.name, 'Lina');
  assert.equal(ok.token.length, 64);
  assert.equal((await db.q('select * from monitor_sessions where token_hash=$1', [ok.token])).length, 0, 'only the hash is stored');
  assert.equal((await login(U.off, '5555')).error, 'disabled');
  assert.equal((await login(U.b, '1111')).error, 'user');
  for (let left = 4; left > 0; left--) assert.deepEqual(await login(U.manager, '0000'), { error: 'pin', left });
  assert.equal((await login(U.manager, '0000')).error, 'locked');
  assert.equal((await login(U.manager, '3333')).error, 'locked', 'the right PIN waits too');
  await db.q(`update monitor_pin_failures set locked_until=now()-interval '1 second' where user_id='${U.manager}'`);
  assert.equal((await login(U.manager, '3333')).user.name, 'Mona');
  assert.equal((await db.q(`select failures from monitor_pin_failures where user_id='${U.manager}'`))[0].failures, 0);
});

test('the token is the user: signing out, disabling the user, another shop or an old session all stop it', async () => {
  const t = await token(U.cashier, '2222');
  await assert.rejects(db.rpc(browser, 'monitor_setup', { p_token: 'nope' }), /monitor_signin/);
  await assert.rejects(db.rpc(other, 'monitor_setup', { p_token: t }), /monitor_signin/);
  await assert.rejects(db.rpc(null, 'monitor_setup', { p_token: t }), /permission denied/);
  assert.equal((await db.rpc(browser, 'monitor_setup', { p_token: t })).user.name, 'Lina');
  await db.q(`update users set active=0 where global_id='${U.cashier}'`);
  await assert.rejects(db.rpc(browser, 'monitor_setup', { p_token: t }), /monitor_signin/);
  await db.q(`update users set active=1 where global_id='${U.cashier}'`);
  await db.q(`update monitor_sessions set expires_at=now() where user_id='${U.cashier}'`);
  await assert.rejects(db.rpc(browser, 'monitor_setup', { p_token: t }), /monitor_signin/);
  const t2 = await token(U.cashier, '2222');
  await db.rpc(browser, 'monitor_logout', { p_token: t2 });
  await assert.rejects(db.rpc(browser, 'monitor_setup', { p_token: t2 }), /monitor_signin/);
});

test('role permissions: the defaults match the desktop, and the roles page decides', async () => {
  const perms = async (role: string) => (await db.q('select _monitor_permissions($1,$2) p', [A, role]))[0].p as string[];
  const used = await perms('admin');
  for (const role of ['admin', 'manager', 'accountant', 'staff', 'cashier']) {
    assert.deepEqual((await perms(role)).sort(), DEFAULT_ROLE_PERMISSIONS[role].filter((k) => used.includes(k)).sort(), role);
  }
  const cashier = await token(U.cashier, '2222');
  const range = { p_from: new Date(Date.now() - 3600e3).toISOString(), p_to: new Date(Date.now() + 3600e3).toISOString() };
  await assert.rejects(db.rpc(browser, 'monitor_live', { p_token: cashier, ...range }), /monitor_denied/);
  const live = await db.rpc(browser, 'monitor_live', { p_token: await token(U.accountant, '4444'), ...range });
  assert.deepEqual(live.snapshot.summary, { sales: 5 });
  // Saved by an older register (version 5): the new scan permission is granted once, then the page decides.
  const save = (version: number, map: any) => db.q(`insert into settings(tenant_id,key,value,updated_at) values ('${A}','role_permissions',$1,clock_timestamp()),('${A}','role_permissions_version',$2,clock_timestamp())`, [JSON.stringify(map), String(version)]);
  await save(5, { cashier: ['pos.refund', 'live_monitor.view'] });
  assert.deepEqual((await perms('cashier')).sort(), ['live_monitor.view', 'purchases.scan']);
  await save(6, { cashier: ['live_monitor.view'] });
  assert.deepEqual(await perms('cashier'), ['live_monitor.view']);
  await assert.rejects(db.rpc(browser, 'monitor_scans', { p_token: cashier }), /monitor_denied/);
  // Live view without the money permissions: the feed, but no money figures.
  const limited = await db.rpc(browser, 'monitor_live', { p_token: cashier, ...range });
  assert.equal(limited.figures, false);
  assert.equal(limited.snapshot, null);
  await db.q(`delete from settings where tenant_id='${A}'`);
});

test('the catalogue comes back complete, however many items there are', async () => {
  await db.q(`insert into products(tenant_id,name,price,category) select '${A}','Item '||g,1,'Bulk' from generate_series(1,2500) g`);
  const t = await token(U.cashier, '2222');
  const all: any[] = [];
  let next: string | null = null, pages = 0;
  do {
    const page: any = await db.rpc(browser, 'monitor_catalog', { p_token: t, p_after: next });
    all.push(...page.rows); next = page.next; pages++;
  } while (next);
  assert.equal(pages, 3);
  assert.equal(all.length, 2504, 'every active product, none of the other shop, not the disabled one');
  assert.equal(new Set(all.map((p) => p.id)).size, 2504);
  const cola = all.find((p) => p.id === P.cola);
  assert.deepEqual(cola.units.map((u: any) => [u.name, u.factor, u.barcode]), [['Pack', 6, '5281-6'], ['Box', 24, '5281-24']]);
  assert.deepEqual(all.find((p) => p.id === P.water).barcodes, ['ALT-1']);
  assert.ok(!('cost' in cola), 'cost prices are not sent to the phone');
  await db.q(`delete from products where category='Bulk'`);
});

test('a sale: split payment, the signed-in user, units in pieces, cost, balance, and a retry that never doubles', async () => {
  const t = await token(U.cashier, '2222');
  // Nadim: 10% standing discount, own rate of 90,000. 1 box (30) + 7 single colas (1 pack 8 + 1.50) = 39.50 -> 35.55
  const body = { key: 'fixed-key-1', customer: C.nadim, total: 35.55,
    items: [{ product: P.cola, unit: BOX, quantity: 1 }, { product: P.cola, quantity: 7 }],
    payments: [{ method: 'cash', currency: 'USD', amount: 10 }, { method: 'cash', currency: 'LBP', amount: 900000 },
      { method: 'card', currency: 'USD', amount: 5.55 }, { method: 'credit', currency: 'USD', amount: 10 }] };
  const r = await db.rpc(browser, 'monitor_sale', { p_token: t, p_sale: body });
  assert.equal(r.total, 35.55, JSON.stringify(r));
  assert.deepEqual(await db.rpc(browser, 'monitor_sale', { p_token: t, p_sale: body }).then((x) => [x.id, x.replayed]), [r.id, true]);
  const tx = (await db.q('select * from transactions where global_id=$1', [r.id]))[0];
  assert.equal(tx.user_id, U.cashier);
  assert.deepEqual([tx.terminal_id, tx.terminal_sequence, tx.discount_type, Number(tx.discount_value), Number(tx.local_rate)], ['MONITOR', 1, 'percentage', 10, 90000]);
  const items = await db.q('select quantity::float q,unit_price::float p,unit_cost::float c,uom_name,uom_qty::float uq from transaction_items where transaction_id=$1 order by quantity desc', [r.id]);
  assert.deepEqual(items.map((i) => [i.q, i.c, i.uom_name, i.uq]), [[24, 1, 'Box', 1], [7, 1, null, null]]);
  assert.ok(Math.abs(items[0].p - 1.25) < 1e-9 && Math.abs(items[1].p - 9.5 / 7) < 1e-9);
  const pays = await db.q('select method,currency,amount::float a,exchange_rate::float r from payments where transaction_id=$1 order by a', [r.id]);
  assert.equal(pays.length, 4);
  assert.ok(Math.abs(pays.reduce((s, p) => s + p.a / p.r, 0) - 35.55) < 0.011);
  assert.equal(Number((await db.q('select balance from stakeholders where global_id=$1', [C.nadim]))[0].balance), -10, 'negative = the customer owes us');
  assert.equal((await db.q('select count(*)::int n from transactions'))[0].n, 1);
});

test('prices are the register prices for every level, quantity and unit', async () => {
  const t = await token(U.cashier, '2222');
  const cola = { price: 1.5, price_wholesale: 1.2 } as any;
  const units = [{ factor: 6, price: 8 }, { factor: 24, price: 30, price_wholesale: 27 }];
  for (const [customer, level] of [[C.walkin, 'retail'], [C.whole, 'wholesale']] as const) {
    for (const q of [1, 5, 6, 23, 31, 54]) {
      const total = saleLineUnitPrice(cola, level, q, units) * q;
      const r = await sale(t, { customer, items: [{ product: P.cola, quantity: q }], payments: cash(total), total });
      assert.ok(r.id, `${level} x${q}: ${JSON.stringify(r)}`);
    }
    for (const [unit, u] of [[PACK, units[0]], [BOX, units[1]]] as const) {
      const total = uomUnitPrice(cola, u, level) * 2;
      assert.ok((await sale(t, { customer, items: [{ product: P.cola, unit, quantity: 2 }], payments: cash(total), total })).id, `${level} ${u.factor}`);
    }
  }
});

test('a bundle is stored as its products, like on the register', async () => {
  const t = await token(U.cashier, '2222');
  const r = await sale(t, { items: [{ product: P.deal, quantity: 3 }], payments: cash(12), total: 12 });
  const items = await db.q('select product_id,quantity::float q,unit_price::float p,bundle_name,bundle_qty::float bq from transaction_items where transaction_id=$1 order by quantity desc', [r.id]);
  assert.deepEqual(items.map((i) => [i.product_id, i.q, i.bundle_name, i.bq]), [[P.cola, 6, 'Deal', 3], [P.rice, 3, 'Deal', 3]]);
  assert.ok(Math.abs(items.reduce((s, i) => s + i.q * i.p, 0) - 12) < 1e-6);
});

test('what a sale refuses: changed price, missing money, credit for a walk-in, foreign items, limits', async () => {
  const t = await token(U.cashier, '2222');
  const one = { items: [{ product: P.water, quantity: 2 }] };
  assert.deepEqual(await sale(t, { ...one, payments: cash(0.9), total: 0.9 }), { error: 'price', total: 1 });
  assert.equal((await sale(t, { ...one, payments: cash(0.5), total: 1 })).error, 'unpaid');
  assert.equal((await sale(t, { ...one, payments: [{ method: 'credit', currency: 'USD', amount: 1 }], total: 1 })).error, 'credit_customer');
  assert.equal((await sale(t, { ...one, payments: [{ method: 'store_credit', currency: 'USD', amount: 1 }], total: 1 })).error, 'payment');
  assert.equal((await sale(t, { items: [{ product: P.b, quantity: 1 }], payments: cash(9), total: 9 })).error, 'product');
  assert.equal((await sale(t, { items: [{ product: P.hidden, quantity: 1 }], payments: cash(4), total: 4 })).error, 'product');
  assert.equal((await sale(t, { ...one, customer: C.b, payments: cash(1), total: 1 })).error, 'customer');
  assert.equal((await sale(t, { items: [{ product: P.water, unit: BOX, quantity: 1 }], payments: cash(30), total: 30 })).error, 'unit');
  assert.equal((await sale(t, { items: [{ product: P.water, quantity: -1 }], payments: cash(1), total: 1 })).error, 'quantity');
  const set = (key: string, value: string) => db.q(`insert into settings(tenant_id,key,value,updated_at) values ('${A}',$1,$2,clock_timestamp())`, [key, value]);
  await set('allow_negative_stock', '0');
  assert.equal((await sale(t, { items: [{ product: P.water, quantity: 5000 }], payments: cash(2500), total: 2500 })).error, 'stock');
  await set('enforce_credit_limit', '1');
  await db.q(`update stakeholders set credit_limit=20 where global_id='${C.whole}'`);
  const q = 10, total = 12;
  await set('allow_negative_stock', '1');
  assert.ok((await sale(t, { customer: C.whole, items: [{ product: P.cola, quantity: q }], payments: [{ method: 'credit', currency: 'USD', amount: total }], total })).id);
  assert.equal((await sale(t, { customer: C.whole, items: [{ product: P.cola, quantity: q }], payments: [{ method: 'credit', currency: 'USD', amount: total }], total })).error, 'credit_limit');
  await db.q(`delete from settings where tenant_id='${A}'`);
});

test('promotions on a sale made here: the free box at price 0, in stock and cost, and never more than earned', async () => {
  const t = await token(U.cashier, '2222');
  const promo = id(71), listed = async () => (await db.rpc(browser, 'monitor_catalog', { p_token: t })).rows.find((p: any) => p.id === P.cola).promos;
  assert.deepEqual(await listed(), []);
  await db.q(`insert into product_promotions(global_id,tenant_id,product_id,unit_scope,uom_id,buy_qty,free_qty,channel) values ('${promo}','${A}','${P.cola}','unit','${BOX}',2,1,'all')`);
  assert.deepEqual(await listed(), [], 'saved for online only: not on sales here');
  const boxes = (quantity: number, free: any, extra: any = {}) => ({ items: [{ product: P.cola, unit: BOX, quantity, free }], payments: cash(30 * quantity), total: 30 * quantity, ...extra });
  assert.deepEqual(await sale(t, boxes(2, 1)), { error: 'promo', line: 1 });
  await db.q(`update product_promotions set at_register=1,channel='none' where global_id='${promo}'`);
  assert.deepEqual((await listed()).map((p: any) => [p.unit_scope, p.uom_id, p.buy, p.free]), [['unit', BOX, 2, 1]]);
  for (const bad of [boxes(1, 1), boxes(2, 2), boxes(2, 0.5), boxes(2, -1)]) assert.deepEqual(await sale(t, bad), { error: 'promo', line: 1 });
  assert.equal((await sale(t, { items: [{ product: P.cola, unit: PACK, quantity: 2, free: 1 }], payments: cash(16), total: 16 })).error, 'promo', 'the promotion is for boxes');
  await db.q(`insert into settings(tenant_id,key,value) values ('${A}','allow_below_cost','0')`);
  // Split payment, and the free box beside it.
  const r = await sale(t, boxes(4, 2, { payments: [...cash(100), { method: 'card', currency: 'USD', amount: 20 }] }));
  assert.equal(r.total, 120, JSON.stringify(r));
  const rows = await db.q(`select quantity,unit_price,unit_cost,uom_qty,promo_buy,promo_free from transaction_items where transaction_id='${r.id}' order by unit_price desc`);
  assert.deepEqual(rows.map((x: any) => Object.values(x).map((v) => v === null ? null : Number(v))), [[96, 1.25, 1, 4, null, null], [48, 0, 1, 2, 2, 1]]);
  assert.equal(Number((await db.q(`select sum(quantity) q from monitor_stock_moves where transaction_id='${r.id}'`))[0].q), 144, 'six boxes of 24 leave the shelf');
  assert.equal((await sale(t, boxes(2, undefined))).error, undefined, 'the seller may also give nothing');
  await db.q(`insert into settings(tenant_id,key,value) values ('${A}','allow_negative_stock','0')`);
  await db.q(`update products set stock=48+(select coalesce(sum(quantity),0) from monitor_stock_moves where product_id='${P.cola}' and applied_at is null) where global_id='${P.cola}'`);
  assert.deepEqual([(await sale(t, boxes(2, 1))).error, (await sale(t, boxes(2, 0))).error], ['stock', undefined]);
  await db.q(`update product_promotions set ends_at=now()-interval '1 minute' where global_id='${promo}'`);
  assert.deepEqual(await listed(), []);
  assert.equal((await sale(t, boxes(2, 1))).error, 'promo');
  await db.q(`delete from settings where tenant_id='${A}'`);
  await db.q(`delete from product_promotions where global_id='${promo}'`);
});

test('stock: a 1.18 register takes the change once; with only older registers the cloud stock is lowered directly', async () => {
  const t = await token(U.cashier, '2222');
  const stock = async () => Number((await db.q(`select stock from products where global_id='${P.water}'`))[0].stock);
  const before = await stock();
  await sale(t, { items: [{ product: P.water, quantity: 2 }], payments: cash(1), total: 1 });
  assert.equal(await stock(), before - 2, 'no 1.18 register yet: lowered in the cloud');
  assert.equal((await db.rpc(register, 'register_inbox', { p_register: 'register-one', p_can_read: false })).moves.length, 0);
  await sale(t, { items: [{ product: P.water, quantity: 3 }], payments: cash(1.5), total: 1.5 });
  assert.equal(await stock(), before - 2, 'the register owns this change');
  const shown = (await db.rpc(browser, 'monitor_catalog', { p_token: t })).rows.find((p: any) => p.id === P.water).stock;
  assert.equal(shown, before - 5, 'the phone already shows it');
  const first = await db.rpc(register, 'register_inbox', { p_register: 'register-one', p_can_read: false });
  assert.deepEqual(first.moves.map((m: any) => [m.product, m.quantity]), [[P.water, 3]]);
  assert.equal((await db.rpc(register, 'register_inbox', { p_register: 'register-two', p_can_read: false })).moves.length, 0, 'never two registers');
  assert.equal((await db.rpc(register, 'register_inbox', { p_register: 'register-one', p_can_read: false, p_applied: first.moves.map((m: any) => m.id) })).moves.length, 0);
  await assert.rejects(db.rpc(browser, 'register_inbox', { p_register: 'register-evil', p_can_read: false }), /register only/);
});

test('deleting a business in super admin also removes its monitor data', async () => {
  const left = async () => (await db.q(`select count(*)::int n from monitor_registers where tenant_id='${B}'`))[0].n;
  await db.rpc(other, 'register_inbox', { p_register: 'register-b-1', p_can_read: true });
  assert.equal(await left(), 1);
  await db.q(`delete from products where tenant_id='${B}'`); await db.q(`delete from users where tenant_id='${B}'`); await db.q(`delete from stakeholders where tenant_id='${B}'`);
  await db.q(`delete from tenants where global_id='${B}'`);
  assert.equal(await left(), 0);
});
