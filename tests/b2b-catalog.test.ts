import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeCatalog, type CatalogOffer } from '../src/lib/b2bCatalog.js';

test('private catalog estimates combine packs by listing and preserve sub-cent USD amounts', () => {
  const item: CatalogOffer = { offer:'1', listing:'beans', title:'Beans', category:null, unit:'bag',
    factor:1, base:'bag', minimum:12, stock:'in_stock', price:0.1001 };
  const lines = {
    a: {item,quantity:2},
    b: {item:{...item,offer:'2',unit:'box',factor:10,price:0.90},quantity:1},
    c: {item:{...item,listing:'rice'},quantity:1},
    d: {item:{...item,stock:'out_of_stock' as const},quantity:7},
  };
  const s = summarizeCatalog(lines,2);
  assert.equal(s.total,1.2003);
  assert.equal(s.remaining,0.7997);
  assert.deepEqual([...s.short],['rice']);
  assert.equal(summarizeCatalog(lines,1).remaining,0);
});
