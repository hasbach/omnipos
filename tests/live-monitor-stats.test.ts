import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeMonitorStats, localMidnight, normalizeCloudTimestamp, monitorUserKey } from '../src/lib/liveMonitorStats';

test('localMidnight is the start of the device-local day', () => {
  const now = new Date(2026, 11, 10, 15, 42, 7, 123);
  const m = localMidnight(now);
  assert.equal(m.getFullYear(), 2026);
  assert.equal(m.getMonth(), 11);
  assert.equal(m.getDate(), 10);
  assert.equal(m.getHours() + m.getMinutes() + m.getSeconds() + m.getMilliseconds(), 0);
});

test('rows before local midnight are excluded, rows at/after are counted', () => {
  const since = localMidnight(new Date(2026, 11, 10, 12));
  const justBefore = new Date(since.getTime() - 1).toISOString();
  const atMidnight = since.toISOString();
  const later = new Date(since.getTime() + 3600_000).toISOString();
  const s = computeMonitorStats([
    { total_amount: 99, user_id: 'u1', created_at: justBefore },
    { total_amount: 10, user_id: 'u1', created_at: atMidnight },
    { total_amount: 5, user_id: 'u2', created_at: later },
  ], since);
  assert.equal(s.todayCount, 2);
  assert.equal(s.todayTotal, 15);
});

test('only in-day sales count when purchases and refunds share the feed', () => {
  const since = localMidnight(new Date(2026, 11, 10, 12));
  const iso = (ms: number) => new Date(since.getTime() + ms).toISOString();
  const rows = [
    { type: 'sale', currency: 'USD', total_amount: 12.5, user_id: 'u1', created_at: iso(1000) },
    { type: 'refund', currency: 'USD', total_amount: 3, user_id: 'u1', created_at: iso(2000) },
    { type: 'purchase', currency: 'LBP', total_amount: 40, user_id: 'u2', created_at: iso(3000) },
    // Postgres offset form and raw realtime form (no timezone) both parse.
    { type: 'sale', currency: 'USD', total_amount: 7.25, user_id: 'u3', created_at: iso(4000).replace('Z', '+00:00') },
    { type: 'sale', currency: 'USD', total_amount: 1, user_id: 'u3', created_at: iso(5000).replace('T', ' ').replace('Z', '') },
    { type: 'sale', currency: 'USD', total_amount: 1000, user_id: 'u4', created_at: iso(-60_000) },
  ];
  const s = computeMonitorStats(rows, since);
  assert.equal(s.todayTotal, 20.75);
  assert.equal(s.todayCount, 3);
  assert.deepEqual([...s.activeUsers], ['u1','u3']);
});

test('active staff counts distinct user ids; rows without a user count once', () => {
  const since = localMidnight(new Date(2026, 11, 10, 12));
  const at = new Date(since.getTime() + 1000).toISOString();
  const s = computeMonitorStats([
    { total_amount: 1, user_id: 'a', created_at: at },
    { total_amount: 1, user_id: 'a', created_at: at },
    { total_amount: 1, user_id: 'b', created_at: at },
    { total_amount: 1, user_id: null, created_at: at },
    { total_amount: 1, user_id: undefined, created_at: at },
  ], since);
  assert.equal(s.activeUsers.size, 3);
  // Realtime inserts use the same key, so a new sale by an already-counted user doesn't add one.
  assert.ok(s.activeUsers.has(monitorUserKey('a')));
  assert.ok(s.activeUsers.has(monitorUserKey(null)));
});

test('null amounts do not poison the total', () => {
  const since = localMidnight(new Date(2026, 11, 10, 12));
  const at = new Date(since.getTime() + 1000).toISOString();
  const s = computeMonitorStats([
    { total_amount: null, user_id: 'a', created_at: at },
    { total_amount: 4, user_id: 'a', created_at: at },
  ], since);
  assert.equal(s.todayTotal, 4);
  assert.equal(s.todayCount, 2);
});

test('monitor excludes purchases and refunds from gross sales',()=>{
 const m=computeMonitorStats([{type:'sale',total_amount:9},{type:'purchase',total_amount:55},{type:'refund',total_amount:1}],new Date());
 assert.deepEqual([m.todayTotal,m.todayCount],[9,1]);
});
