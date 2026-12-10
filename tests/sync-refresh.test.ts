// Back-office catalog refresh: PRODUCTS_UPDATED bursts coalesce into one trailing refetch, nothing is
// fetched while the page is hidden (it catches up when shown), and a page's own refetch cancels the
// pending broadcast refresh.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDebouncedRefresh } from '../src/lib/syncRefresh';

function harness() {
  const timers = new Map<number, () => void>();
  let next = 1;
  let hidden = false;
  let runs = 0;
  const refresh = createDebouncedRefresh({
    delayMs: 1500,
    run: () => { runs++; },
    isHidden: () => hidden,
    setTimer: (fn) => { const id = next++; timers.set(id, fn); return id; },
    clearTimer: (h) => { timers.delete(h as number); },
  });
  const flush = () => { const fns = [...timers.values()]; timers.clear(); fns.forEach((f) => f()); };
  return { refresh, flush, timers, setHidden: (h: boolean) => { hidden = h; }, runs: () => runs };
}

test('a burst of events refetches once, after the trailing delay', () => {
  const h = harness();
  for (let i = 0; i < 10; i++) h.refresh.trigger();
  assert.equal(h.runs(), 0, 'nothing fetched before the delay');
  assert.equal(h.timers.size, 1, 'one pending timer');
  h.flush();
  assert.equal(h.runs(), 1);
  h.refresh.onVisible();
  assert.equal(h.runs(), 1, 'no extra fetch once up to date');
});

test('hidden page skips the fetch and catches up when shown', () => {
  const h = harness();
  h.setHidden(true);
  h.refresh.trigger();
  h.flush();
  assert.equal(h.runs(), 0, 'no fetch while hidden');
  h.refresh.onVisible();
  assert.equal(h.runs(), 0, 'still hidden');
  h.setHidden(false);
  h.refresh.onVisible();
  assert.equal(h.runs(), 1, 'fetched once on becoming visible');
  h.refresh.onVisible();
  assert.equal(h.runs(), 1);
});

test('cancel drops a pending refresh (the page already refetched itself)', () => {
  const h = harness();
  h.refresh.trigger();
  h.refresh.cancel();
  assert.equal(h.timers.size, 0);
  h.flush();
  h.refresh.onVisible();
  assert.equal(h.runs(), 0);
  // An event after the cancel still refreshes.
  h.refresh.trigger();
  h.flush();
  assert.equal(h.runs(), 1);
});
