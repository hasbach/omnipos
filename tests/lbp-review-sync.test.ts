// LbpPriceReview refreshes only on socket events that can change the review (perf: a remote cart scan must not
// re-run the stale-prices report on every open Products / Parties / Currencies screen).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isLbpReviewSyncEvent, LBP_REVIEW_SYNC_TYPES } from '../src/pages/products/lbpReviewSync';

test('relevant events refresh the review; cart scans, sales and others do not', () => {
  for (const type of ['PRODUCTS_UPDATED', 'SETTINGS_UPDATED', 'STAKEHOLDERS_UPDATED']) assert.equal(isLbpReviewSyncEvent({ type }), true, type);
  for (const type of ['REMOTE_CART_UPDATE', 'TRANSACTIONS_UPDATED', 'CASH_FLOW_UPDATED', 'ORDERS_UPDATED', 'TERMINAL_ONLINE', 'OR_UPDATED'])
    assert.equal(isLbpReviewSyncEvent({ type }), false, type);
  for (const value of [null, undefined, 0, 5, 'PRODUCTS_UPDATED', {}, { type: 1 }]) assert.equal(isLbpReviewSyncEvent(value), false, String(value));
});

test('every allowlisted type is one the server actually broadcasts', () => {
  const files = ['server.ts', ...readdirSync('server', { recursive: true }).map(f => join('server', String(f))).filter(f => f.endsWith('.ts'))];
  const source = files.map(f => readFileSync(f, 'utf8')).join('\n');
  for (const type of LBP_REVIEW_SYNC_TYPES) assert.match(source, new RegExp(`broadcast\\(\\{ type: ['"]${type}['"]`), type);
});
