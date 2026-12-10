import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fuse from 'fuse.js';
import { searchProducts, findExactBarcodeMatches, looksLikeBarcode, MAX_SUGGESTIONS } from '../src/lib/productSearch.js';

// Oracle: the pre-index implementation, kept verbatim so the indexed version must match it exactly.
const oracleCodes = (p: any): string[] =>
  [p.barcode, ...(Array.isArray(p.barcodes) ? p.barcodes : []), ...(p.units || []).map((u: any) => u.barcode)]
    .filter((c: any) => c != null && String(c).trim() !== '')
    .map((c: any) => String(c).trim());
function oracleExact(products: any[], code: string): any[] {
  const q = code.trim();
  if (!q) return [];
  return (products || []).filter(p => oracleCodes(p).includes(q));
}
function oracleSearch(products: any[], rawQuery: string, limit = MAX_SUGGESTIONS): any[] {
  const q = rawQuery.trim();
  if (q.length < 2) return [];
  const list = products || [];
  if (looksLikeBarcode(q)) {
    const exact: any[] = [];
    const prefix: any[] = [];
    for (const p of list) {
      const codes = oracleCodes(p);
      if (codes.includes(q)) exact.push(p);
      else if (codes.some(c => c.startsWith(q))) prefix.push(p);
    }
    return [...exact, ...prefix].slice(0, limit);
  }
  const lower = q.toLowerCase();
  const words = lower.split(/\s+/).filter(Boolean);
  const seen = new Set<any>();
  const out: any[] = [];
  const push = (p: any) => { if (!seen.has(p.id)) { seen.add(p.id); out.push(p); } };
  oracleExact(list, q).forEach(push);
  for (const p of list) {
    const name = String(p.name || '').toLowerCase();
    if (words.every(w => name.includes(w))) push(p);
  }
  new Fuse(list, { keys: ['name'], threshold: 0.3 }).search(q).forEach((r: any) => push(r.item));
  for (const p of list) {
    if (oracleCodes(p).some(c => c.toLowerCase().startsWith(lower))) push(p);
  }
  return out.slice(0, limit);
}

// Deterministic PRNG so failures are reproducible.
function rng(seed: number) {
  return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
}
const WORDS = ['Milk', 'Bread', 'Cola', 'Pepsi', 'Chips', 'Lait', 'Pain', 'Fromage', 'حليب', 'خبز', 'جبنة', 'ماء', 'Water', 'Eau', 'Sugar', 'Sucre', 'Rice', 'Riz'];

function makeCatalog(n: number, seed = 7): any[] {
  const r = rng(seed);
  const out: any[] = [];
  for (let i = 1; i <= n; i++) {
    const name = `${WORDS[Math.floor(r() * WORDS.length)]} ${WORDS[Math.floor(r() * WORDS.length)]} ${Math.floor(r() * 1000)}`;
    const p: any = { id: i, name: r() < 0.02 ? null : name, barcode: r() < 0.05 ? null : String(5280000000000 + Math.floor(r() * 9000)) };
    if (r() < 0.2) p.barcodes = [String(6000000 + Math.floor(r() * 500)), r() < 0.3 ? '  ' : `AB${Math.floor(r() * 50)}x`];
    if (r() < 0.15) p.units = [{ id: i * 10, barcode: String(7000 + Math.floor(r() * 300)) }, { id: i * 10 + 1, barcode: null }];
    if (r() < 0.05) p.barcode = ` ${p.barcode ?? '123456'} `; // stray whitespace
    if (r() < 0.02) p.barcodes = [p.barcode, p.barcode]; // duplicated code on one product
    out.push(p);
  }
  return out;
}

const ids = (xs: any[]) => xs.map(p => p.id);

test('indexed search matches the old implementation for every query shape', () => {
  const catalog = makeCatalog(2000);
  const queries = new Set<string>(['', ' ', 'm', 'mi', 'milk', 'MILK', 'Milk Bread', 'mlik', 'brd', 'حليب', 'خبز ماء', 'lait', 'fromag', 'ab1', 'AB12X', 'ab', '7000', '700', '6000', '600012', '5280', '52800000', '123456', ' 123456 ', '99999999', 'cola 12', 'xyz']);
  for (const p of catalog.slice(0, 200)) {
    for (const c of oracleCodes(p)) { queries.add(c); queries.add(c.slice(0, 5)); queries.add(c.slice(0, -1)); }
  }
  for (const q of queries) {
    assert.deepEqual(ids(searchProducts(catalog, q)), ids(oracleSearch(catalog, q)), `searchProducts(${JSON.stringify(q)})`);
    assert.deepEqual(ids(searchProducts(catalog, q, 5)), ids(oracleSearch(catalog, q, 5)), `searchProducts(${JSON.stringify(q)}, 5)`);
    assert.deepEqual(ids(findExactBarcodeMatches(catalog, q)), ids(oracleExact(catalog, q)), `findExactBarcodeMatches(${JSON.stringify(q)})`);
  }
});

test('exact matches resolve unit barcodes and duplicate codes across products in catalog order', () => {
  const catalog = [
    { id: 1, name: 'Water 500ml', barcode: '111', units: [{ id: 9, barcode: '999' }] },
    { id: 2, name: 'Water 1L', barcodes: ['111', '111'] },
    { id: 3, name: 'Juice', barcode: '222' },
  ];
  assert.deepEqual(ids(findExactBarcodeMatches(catalog, '111')), [1, 2]);
  assert.deepEqual(ids(findExactBarcodeMatches(catalog, ' 999 ')), [1]);
  assert.deepEqual(findExactBarcodeMatches(catalog, ''), []);
  // The returned array is a copy: mutating it must not corrupt the cached index.
  findExactBarcodeMatches(catalog, '111').pop();
  assert.deepEqual(ids(findExactBarcodeMatches(catalog, '111')), [1, 2]);
});

test('a new catalog array gets a fresh index', () => {
  const a = [{ id: 1, name: 'Milk', barcode: '1234' }];
  assert.deepEqual(ids(searchProducts(a, '1234')), [1]);
  const b = [...a, { id: 2, name: 'Milk 2', barcode: '12345' }];
  assert.deepEqual(ids(searchProducts(b, '1234')), [1, 2]);
  assert.deepEqual(ids(searchProducts(a, '1234')), [1]);
});

test('timing smoke: 50 keystrokes over 20k products stay fast once indexed', () => {
  const catalog = makeCatalog(20000, 11);
  const typed = 'milk bread 12';
  const scan = '5280000004521';
  const start = Date.now();
  for (let i = 0; i < 50; i++) {
    const s = i % 2 ? typed.slice(0, 1 + (i % typed.length)) : scan.slice(0, 1 + (i % scan.length));
    searchProducts(catalog, s);
  }
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 15000, `50 keystrokes took ${elapsed}ms`);
});
