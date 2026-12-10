import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeMonitorStats, localMidnight, normalizeCloudTimestamp, monitorUserKey } from '../src/lib/liveMonitorStats';

// The legacy reducer the monitor used over its 1000-row fetch, kept here to prove the new one agrees.
function legacyStats(rows: any[], today: Date) {
  const formatted = rows.map((tx) => ({ ...tx, created_at: normalizeCloudTimestamp(tx.created_at) }));
  const todays = formatted.filter((t) => new Date(t.created_at) >= today);
  return { total: todays.reduce((acc, t) => acc + t.total_amount, 0), count: todays.length };
}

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

test('mixed types and currencies sum the same as the legacy reducer', () => {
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
  const legacy = legacyStats(rows, since);
  const s = computeMonitorStats(rows, since);
  assert.equal(s.todayTotal, legacy.total);
  assert.equal(s.todayCount, legacy.count);
  assert.equal(s.todayCount, 5);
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
