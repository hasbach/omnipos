// Online monitor, in the browser: finding every product, categories, scanned codes and split payments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchCatalog, catalogCategories, findByCode } from '../src/lib/catalogSearch.js';
import { planPayments, saleTotal, payRate, type PayLine } from '../src/lib/monitorSale.js';

const product = (id: string, name: string, extra: any = {}) => ({ id, name, barcode: null, barcodes: [], category: null, units: [], ...extra });

test('a name search returns every match, in any word order, however long the list', () => {
  const many = Array.from({ length: 1800 }, (_, i) => product(`p${i}`, i % 3 === 0 ? `Juice Orange ${i}` : `Item ${i}`));
  assert.equal(searchCatalog(many, 'orange juice').length, 600);
  assert.equal(searchCatalog(many, '').length, 1800);
  assert.equal(searchCatalog(many, 'ORANGE  1797').length, 1);
});

test('Arabic spelling variants, accents and Arabic digits do not hide a product', () => {
  const list = [product('1', 'حليب كامل الدسم ١ لتر'), product('2', 'قهوة إيطالية'), product('3', 'Café moulu'), product('4', 'Water 0.5L')];
  assert.deepEqual(searchCatalog(list, 'قهوه ايطاليه').map((p) => p.id), ['2']);
  assert.deepEqual(searchCatalog(list, 'لتر 1').map((p) => p.id), ['1']);
  assert.deepEqual(searchCatalog(list, 'cafe').map((p) => p.id), ['3']);
});

test('categories are counted, and searching inside one stays inside it', () => {
  const list = [product('1', 'Cola', { category: 'Drinks' }), product('2', 'Cola candy', { category: 'Sweets' }), product('3', 'Misc')];
  assert.deepEqual(catalogCategories(list), [{ name: 'Drinks', count: 1 }, { name: 'Sweets', count: 1 }, { name: '', count: 1 }]);
  assert.deepEqual(searchCatalog(list, 'cola', 'Sweets').map((p) => p.id), ['2']);
  assert.deepEqual(searchCatalog(list, '', '').map((p) => p.id), ['3']);
});

test('a scanned code finds the product, its extra barcode, or the box it is printed on', () => {
  const list = [product('1', 'Cola', { barcode: '5281000000011', units: [{ id: 'u', name: 'Box', barcode: '5281000000240' }] }), product('2', 'Gum', { barcodes: ['012345678905'] })];
  assert.equal(findByCode(list, '5281000000011')!.unit, null);
  assert.equal(findByCode(list, '5281000000240')!.unit!.name, 'Box');
  assert.equal(findByCode(list, '0012345678905')!.product.id, '2', 'UPC-A read as EAN-13');
  assert.equal(findByCode(list, '999'), null);
});

const rate = (c: string) => (c === 'USD' ? 1 : c === 'LBP' ? 90000 : 0);
const pay = (method: PayLine['method'], currency: string, amount = '', key = 1): PayLine => ({ key, method, currency, amount });

test('one empty line pays everything; more lines split it and the empty one takes the rest', () => {
  assert.deepEqual(planPayments(35.55, [pay('cash', 'USD')], rate).payments, [{ method: 'cash', currency: 'USD', amount: 35.55 }]);
  const p = planPayments(35.55, [pay('cash', 'USD', '10'), pay('card', 'USD', '5.55', 2), pay('credit', 'USD', '', 3)], rate);
  assert.deepEqual([p.remaining, p.change, p.payments.at(-1)!.amount], [0, 0, 20]);
  const local = planPayments(10, [pay('card', 'USD', '4'), pay('cash', 'LBP', '', 2)], rate);
  assert.equal(local.payments[1].amount, 540000);
});

test('too little is asked for, too much cash gives change, too much on a card is refused', () => {
  assert.equal(planPayments(20, [pay('cash', 'USD', '15')], rate).remaining, 5);
  const c = planPayments(20, [pay('cash', 'USD', '50')], rate);
  assert.deepEqual([c.change, c.payments[0].amount, c.problem], [30, 20, null]);
  const mixed = planPayments(20, [pay('card', 'USD', '15'), pay('cash', 'LBP', '900000', 2)], rate);
  assert.deepEqual([mixed.change, mixed.payments], [5, [{ method: 'card', currency: 'USD', amount: 15 }, { method: 'cash', currency: 'LBP', amount: 450000 }]]);
  assert.equal(planPayments(20, [pay('card', 'USD', '25')], rate).problem, 'over');
  assert.equal(planPayments(20, [pay('cash', 'USD', 'abc')], rate).problem, 'amount');
  assert.equal(planPayments(20, [pay('cash', 'EUR', '5')], rate).problem, 'rate');
});

test('totals: the box price, the pack break, the customer discount and rate', () => {
  const cola: any = product('1', 'Cola', { price: 1.5, units: [{ id: 'pack', name: 'Pack', factor: 6, price: 8 }, { id: 'box', name: 'Box', factor: 24, price: 30 }] });
  const lines = [{ product: cola, unit: 'box', quantity: 1 }, { product: cola, unit: null, quantity: 7 }];
  assert.equal(saleTotal(lines, 'retail').total, 39.5);
  const nadim: any = { name: 'Nadim', discount_percent: 10, local_rate: 90000 };
  assert.equal(saleTotal(lines, 'retail', nadim).total, 35.55);
  const cur = [{ code: 'USD', symbol: '$', rate: 1 }, { code: 'LBP', symbol: 'LL', rate: 89500 }];
  assert.deepEqual([payRate('LBP', cur, nadim), payRate('LBP', cur), payRate('USD', cur, nadim)], [90000, 89500, 1]);
});
