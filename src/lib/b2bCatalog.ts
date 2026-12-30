export interface CatalogOffer {
  offer: string; listing: string; title: string; category: string | null;
  unit: string; base: string; factor: number; minimum: number | null;
  stock: 'in_stock' | 'low_stock' | 'out_of_stock';
  price: number; custom?: boolean; tier?: number;
  /** Buy `buy`, get `free` more of the same unit at no cost. */
  promo?: { buy: number; free: number; ends?: string | null };
  /** Sold by the box: what one contains. */
  content?: { qty: number; unit: string };
}
export type Worksheet = Record<string, { item: CatalogOffer; quantity: number }>;

// Estimates only. A future submitted order must be re-priced and validated in the cloud.
export function summarizeCatalog(lines: Worksheet, minimum: number) {
  const byListing = new Map<string, { pieces: number; minimum: number }>();
  let total = 0;
  for (const { item, quantity } of Object.values(lines)) {
    if (!(quantity > 0) || item.stock === 'out_of_stock') continue;
    total += Math.round(item.price * quantity * 10000);
    const group = byListing.get(item.listing) ?? { pieces: 0, minimum: item.minimum ?? 0 };
    group.pieces += Math.round(item.factor * quantity * 1000000);
    byListing.set(item.listing, group);
  }
  const short = new Set<string>();
  for (const [id, group] of byListing) {
    if (group.pieces < Math.round(group.minimum * 1000000)) short.add(id);
  }
  return { total: total / 10000, remaining: Math.max(0, Math.round(minimum * 10000) - total) / 10000, short };
}
