// POS data refresh helpers (see usePos): collapse the burst of refreshes one sale triggers, and
// apply the stock deltas a PRODUCTS_UPDATED event carries instead of re-downloading the catalog.

export interface StockPatch { id: number; stock: number; cost?: number | null; cost_lbp?: number | null; updated_at?: string | null }

// A refresh that runs `load` at most once per burst: calls within `delayMs` of each other collapse
// into one trailing run, and a call made while a load is in flight queues exactly one more run after
// it (so the newest data always lands, without stacking parallel requests).
export function createCoalescedRefresh(load: () => Promise<void>, delayMs = 300) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let again = false;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, delayMs);
  };
  const run = async () => {
    timer = null;
    if (running) { again = true; return; }
    running = true;
    try {
      await load();
    } catch (err) {
      console.error('Refresh failed:', err);
    } finally {
      running = false;
      if (again) { again = false; schedule(); }
    }
  };
  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    again = false;
  };
  return { schedule, cancel };
}

// Patches each listed product's stock (and cost, cost_lbp, updated_at when sent) in place. Returns the same array when no
// listed product is present, so React skips the re-render.
export function applyStockPatch<T extends { id: number }>(products: T[], patches: StockPatch[]): T[] {
  if (!patches.length) return products;
  const byId = new Map(patches.map(p => [Number(p.id), p]));
  let changed = false;
  const next = products.map(p => {
    const patch = byId.get(Number(p.id));
    if (!patch) return p;
    changed = true;
    return {
      ...p,
      stock: patch.stock,
      ...(patch.cost !== undefined ? { cost: patch.cost } : {}),
      ...(patch.cost_lbp !== undefined ? { cost_lbp: patch.cost_lbp } : {}),
      ...(patch.updated_at !== undefined ? { updated_at: patch.updated_at } : {}),
    };
  });
  return changed ? next : products;
}
