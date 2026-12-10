// Which socket events (re-dispatched as window 'pos-sync') can change the LBP price review.
// The review reads products, the tolerance/rounding settings, currency rates (their saves broadcast
// SETTINGS_UPDATED) and party local rates; every other event (e.g. REMOTE_CART_UPDATE on each scan at
// another terminal) must not re-run the report.
export const LBP_REVIEW_SYNC_TYPES: ReadonlySet<string> = new Set(['PRODUCTS_UPDATED', 'SETTINGS_UPDATED', 'STAKEHOLDERS_UPDATED']);

/** Trailing debounce for bursts of relevant events (bulk edits, imports). */
export const LBP_REVIEW_SYNC_DEBOUNCE_MS = 1000;

export function isLbpReviewSyncEvent(detail: unknown): boolean {
  const type = (detail as { type?: unknown } | null | undefined)?.type;
  return typeof type === 'string' && LBP_REVIEW_SYNC_TYPES.has(type);
}
