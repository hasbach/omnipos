// Units that mean the same thing between any two businesses, and what one ordered unit becomes in the buyer's stock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isContainer, piecesFor, promoFree, unitKind, UNIT_WORDS, SELLING_KINDS } from '../src/lib/unitKinds.js';

test('the cloud and the register read unit names with the same word lists', () => {
  const sql = fs.readFileSync('supabase/migrations/2026-12-30c_promotions_units.sql', 'utf8');
  const lists = Object.fromEntries([...sql.matchAll(/when k in \(([^)]*)\) then '(\w+)'/g)].map((m) => [m[2], [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1])]));
  assert.deepEqual(lists, UNIT_WORDS);
});

test('spelling, language, case, plural and final dots do not matter', () => {
  for (const [name, kind] of [['Cartons', 'box'], ['CTN.', 'box'], ['كرتونة', 'box'], ['Boîte', 'box'], [' PCS ', 'piece'], ['حبة', 'piece'], ['وحدة', 'piece'], [null, 'piece'], ['Kg.', 'kg'], ['Roll', 'roll'], ['دزينة', 'dozen']] as const)
    assert.equal(unitKind(name), kind, String(name));
  assert.ok(isContainer('Pallet') && isContainer('box') && !isContainer('pcs') && !isContainer('kg'));
  for (const k of SELLING_KINDS) assert.equal(unitKind(k), k);
});

// One row = seller's ordered unit (name, factor, base, content) → buyer's own unit list → pieces that enter stock.
const cases: [string, Parameters<typeof piecesFor>[0], Parameters<typeof piecesFor>[1], number | null, boolean?][] = [
  ['box of 24 → pieces', { unit: 'Box', factor: 24, base: 'pcs' }, { unit: 'pcs' }, 24],
  ['box of 24 → Arabic pieces', { unit: 'Box', factor: 24, base: 'pcs' }, { unit: 'حبة' }, 24],
  ['piece → pieces', { unit: 'pcs', factor: 1, base: 'pcs' }, { unit: 'unit' }, 1],
  ['seller counts boxes of 24 → pieces', { unit: 'box', factor: 1, base: 'box', content: { qty: 24, unit: 'pcs' } }, { unit: 'pcs' }, 24],
  ['pallet of 40 boxes of 24 → pieces', { unit: 'Pallet', factor: 40, base: 'box', content: { qty: 24, unit: 'pcs' } }, { unit: 'pcs' }, 960],
  ['pallet of 40 boxes → a wholesaler counting boxes', { unit: 'Pallet', factor: 40, base: 'box' }, { unit: 'carton' }, 40],
  ['box → box', { unit: 'box', factor: 1, base: 'box', content: { qty: 24, unit: 'pcs' } }, { unit: 'carton' }, 1],
  ['box of 24 → a buyer counting boxes', { unit: 'Box', factor: 24, base: 'pcs' }, { unit: 'box' }, 1],
  ['piece → a buyer counting boxes of unknown size', { unit: 'pcs', factor: 1, base: 'pcs' }, { unit: 'box' }, null],
  ['box of unknown size → pieces', { unit: 'carton', factor: 1, base: 'carton' }, { unit: 'pcs' }, null],
  ['box of unknown size → pieces, buyer has a Box ×12', { unit: 'carton', factor: 1, base: 'carton' }, { unit: 'pcs', units: [{ name: 'Box', factor: 12 }] }, 12],
  ['…but not when the buyer has two different boxes', { unit: 'carton', factor: 1, base: 'carton' }, { unit: 'pcs', units: [{ name: 'Box', factor: 12 }, { name: 'Case', factor: 24 }] }, null],
  ['pallet of 40 unknown boxes, buyer has Box ×12', { unit: 'Pallet', factor: 40, base: 'box' }, { unit: 'pcs', units: [{ name: 'Box', factor: 12 }] }, 480],
  ['kg → kg', { unit: 'kg', factor: 1, base: 'kg' }, { unit: 'كيلو' }, 1],
  ['sack of 25 kg → kg', { unit: 'Sack', factor: 25, base: 'kg' }, { unit: 'kg' }, 25],
  ['kg → g', { unit: 'kg', factor: 1, base: 'kg' }, { unit: 'g' }, 1000],
  ['g → kg', { unit: 'Bag', factor: 500, base: 'g' }, { unit: 'kg' }, 0.5],
  ['litre → ml', { unit: 'l', factor: 1, base: 'l' }, { unit: 'ml' }, 1000],
  ['kg → pieces cannot be guessed', { unit: 'kg', factor: 1, base: 'kg' }, { unit: 'pcs' }, null],
  ['bottle → piece is asked once', { unit: 'Pack', factor: 6, base: 'bottle' }, { unit: 'pcs' }, 6, false],
];
for (const [name, line, mine, pieces, sure = true] of cases) test(name, () => assert.deepEqual(piecesFor(line, mine), pieces === null ? null : { pieces, sure }));

test('free quantity', () => {
  assert.deepEqual([0, 9, 10, 19, 20, 25].map((q) => promoFree(q, { buy: 10, free: 1 })), [0, 0, 1, 1, 2, 2]);
  assert.equal(promoFree(3, { buy: 1, free: 1 }), 3);
  assert.equal(promoFree(100), 0); assert.equal(promoFree(10, { buy: 0, free: 1 }), 0);
});
