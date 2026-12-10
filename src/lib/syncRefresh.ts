/**
 * Coalesces socket-driven refreshes (e.g. PRODUCTS_UPDATED after every sale) for back-office pages.
 *
 * - `trigger()` schedules one trailing refresh `delayMs` after the last event, so a burst of events
 *   (ten sales, a bulk delete) costs a single refetch.
 * - While the page is hidden nothing is fetched; the refresh is remembered and `onVisible()` runs it
 *   as soon as the page is shown again.
 * - `cancel()` drops a pending refresh — call it when the page refetches on its own (after a local
 *   save) so the broadcast that save caused doesn't fetch the same data a second time.
 */
export interface DebouncedRefreshOptions {
  delayMs: number;
  run: () => void;
  isHidden?: () => boolean;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface DebouncedRefresh {
  trigger: () => void;
  onVisible: () => void;
  cancel: () => void;
}

export const SYNC_REFRESH_DELAY_MS = 1500;

export function createDebouncedRefresh(opts: DebouncedRefreshOptions): DebouncedRefresh {
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const isHidden = opts.isHidden ?? (() => typeof document !== 'undefined' && document.hidden);
  let timer: unknown = null;
  let stale = false;

  const clear = () => {
    if (timer != null) clearTimer(timer);
    timer = null;
  };

  const fire = () => {
    timer = null;
    if (isHidden()) {
      stale = true;
      return;
    }
    stale = false;
    opts.run();
  };

  return {
    trigger() {
      stale = true;
      clear();
      timer = setTimer(fire, opts.delayMs);
    },
    onVisible() {
      if (stale && timer == null && !isHidden()) fire();
    },
    cancel() {
      stale = false;
      clear();
    },
  };
}
