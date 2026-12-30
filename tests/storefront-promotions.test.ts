// 1.18 promotions in the public store: badges, free pieces in the cart, checkout message and status page, and a
// storefront that is newer than its database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../storefront/src/http.js';
import { loadConfig } from '../storefront/src/config.js';
import { SupabaseRpcSource, UpstreamError } from '../storefront/src/data.js';
import { FixtureSource, FixtureOrderGateway, demoFixture } from '../storefront/src/fixture.js';
import { CONFIG, checkoutPage, item, run } from './helpers/storefrontVm.js';

const key = 'k'.repeat(32);
function setup(ordering: 'online' | true = 'online') {
  const data = new FixtureSource(demoFixture(10, { ordering, promotions: true }));
  const gateway = new FixtureOrderGateway(data);
  const config = loadConfig({ ORDER_GATEWAY_KEY: 'test' });
  const get = async (url: string, method = 'GET', body = '') => String((await handle({ host: 'beirut-market.myomnipos.com', url, method, body, headers: { 'content-type': 'application/json' }, network: 'n' }, { config, data, gateway, assetVersion: 't' })).body);
  return { data, get, id: data.fx.listings[0].listing_id, pack: data.fx.listings[0].units[0].unit_id };
}

test('promotions show on the card and per unit on the product page, in the visitor\'s language', async () => {
  const { get, id } = setup();
  const home = await get('/');
  assert.equal(home.match(/class="sf-promo"/g)?.length, 1, 'only the product on promotion has a badge');
  assert.match(home, /Buy 10, get 1 free \(pcs\)/);
  const page = await get(`/p/${id}`);
  assert.match(page, /Buy 10, get 1 free \(pcs\)/); assert.match(page, /Buy 3, get 1 free \(Pack\)/);
  assert.match(await get('/?lang=ar'), /اشترِ 10 واحصل على 1 مجاناً/);
  assert.match(await get('/?lang=fr'), /10 achetés, 1 offert\(s\)/);
});

test('one badge without a unit name when every unit has the same offer', async () => {
  const { get, data, id, pack } = setup();
  data.fx.promotions = ['base', pack].map((unit) => ({ listing_id: id, unit, buy_qty: 5, free_qty: 2 }));
  assert.match(await get('/'), /Buy 5, get 2 free<\/span>/);
});

test('cart page carries the offers; free pieces follow the quantity and enter the WhatsApp message', async () => {
  const { get, id, pack } = setup(true);
  const payload = JSON.parse((await get('/cart')).match(/id="sf-order">(.*?)<\/script>/s)![1]);
  assert.deepEqual(payload.promos, { [`${id}:base`]: [10, 1], [`${id}:${pack}`]: [3, 1] });
  assert.equal((await get('/')).includes('"promos"'), false, 'other pages do not need the list');
  const p = checkoutPage(['pickup']);
  const { cart, checkout } = run({ page: p.page, checkout: true, config: { ...CONFIG, promos: { [item().id + ':base']: [10, 1] }, msg: { ...CONFIG.msg, plus_free: '+ {n} free' } } });
  cart.add(item(), 9); assert.equal(cart.freeOf(cart.load().lines[0]), 0);
  cart.add(item(), 1); assert.equal(cart.freeOf(cart.load().lines[0]), 1);
  cart.setQty(item().id, 'base', 25); assert.equal(cart.freeOf(cart.load().lines[0]), 2);
  assert.equal(cart.totals().usd, 37.5, 'free pieces cost nothing');
  assert.match(checkout.buildMessage({ name: 'J', fulfilment: 'pickup' }), /25 × Whole Milk 1L \(pcs\) \+ 2 free — \$37\.50/);
  cart.load().lines[0].unavailable = true; assert.equal(cart.freeOf(cart.load().lines[0]), 0);
});

test('an online order keeps its free pieces on the status page', async () => {
  const { get, id } = setup();
  const sent = { attempt: 'a', status_key: key, customer: { name: 'Jane', phone: '70123456', fulfilment: 'pickup' }, lines: [{ listing: id, unit: 'base', qty: 20, price: 1.5 }], expected_total_usd: 30, website: '' };
  assert.equal(JSON.parse(await get('/order', 'POST', JSON.stringify(sent))).code, 'created');
  const page = await get(`/o/${key}`);
  assert.match(page, /class="sf-promo">\+ 2 free/); assert.match(page, /\$30\.00/);
});

test('a database without the promotions function, or one that is down for it, still serves the store', async () => {
  const calls: string[] = [];
  const src = new SupabaseRpcSource('https://db.test', 'anon', (async (url: any) => { calls.push(String(url)); return new Response('{}', { status: 404 }); }) as any);
  await assert.rejects(src.promotions('shop'), UpstreamError);
  assert.match(calls[0], /store_public_promotions$/);
  const { data, get } = setup();
  data.promotions = async () => { throw new UpstreamError('missing', 404); };
  const home = await get('/');
  assert.match(home, /Whole Milk 1L/); assert.doesNotMatch(home, /sf-promo/);
});
