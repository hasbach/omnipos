// Buy N, get M free on sales made at the register: the POS cart, back-office invoices and refunds. The cloud has the
// same rule for online orders and the online monitor (public._promo_for / _promo_free). The free pieces are a line of
// their own at price 0 (promo_buy / promo_free say why), so stock, cost and profit need no special case.
// No UI imports: the server uses this file too.
import { promoFree } from './unitKinds.js';

export { promoFree };
export interface Deal { buy: number; free: number }
/** One promotion of a product, as GET /api/products lists it. */
export interface ProductPromo<Id = number> extends Deal {
  unit_scope: 'any' | 'base' | 'unit'; uom_id: Id | null; starts_at: string | null; ends_at: string | null;
}

/** The best running promotion for one unit of a product (uomId null = its base unit). */
export function dealFor<Id>(promos: ProductPromo<Id>[] | null | undefined, uomId: Id | null | undefined, now = Date.now()): Deal | null {
  let best: ProductPromo<Id> | null = null;
  for (const p of promos || []) {
    if (!(p.buy > 0 && p.free > 0)) continue;
    if (p.starts_at && Date.parse(p.starts_at) > now) continue;
    if (p.ends_at && Date.parse(p.ends_at) <= now) continue;
    if (p.unit_scope === 'base' ? uomId != null : p.unit_scope === 'unit' && p.uom_id !== (uomId ?? null)) continue;
    if (!best || p.free / p.buy > best.free / best.buy || (p.free / p.buy === best.free / best.buy && p.buy < best.buy)) best = p;
  }
  return best && { buy: best.buy, free: best.free };
}

/** The same product in the same unit counts together, whatever line it is on. */
export const promoKey = (productId: number | string, uomId?: number | string | null) => `${productId}:${uomId ?? ''}`;

export interface GiftLine {
  product: number; uom: number | null; quantity: number; factor?: number | null;
  /** What the person chose to give, when it isn't simply what was earned (0 = none). */
  gift?: number | null;
}
export interface Gift extends Deal { key: string; after: number; earned: number; quantity: number }

/**
 * The free goods the paid lines bring, one entry per product and unit that earned something. `after` = index of the
 * last line of that product and unit. `room` = the free pieces of a product there is stock for, before `given`.
 */
export function giftsFor(lines: GiftLine[], deal: (line: GiftLine, index: number) => (Deal & { most?: number }) | null, room?: (line: GiftLine, given: number) => number): Gift[] {
  const groups = new Map<string, { line: GiftLine; first: number; after: number; quantity: number; gift: number | null }>();
  lines.forEach((line, i) => {
    const key = promoKey(line.product, line.uom), g = groups.get(key);
    if (g) { g.after = i; g.quantity += line.quantity; g.gift ??= line.gift ?? null; }
    else groups.set(key, { line, first: i, after: i, quantity: line.quantity, gift: line.gift ?? null });
  });
  const out: Gift[] = [], given = new Map<number, number>();
  for (const [key, g] of groups) {
    const d = deal(g.line, g.first), earned = Math.min(promoFree(g.quantity, d), d?.most ?? Infinity);
    if (!d || !(earned > 0)) continue;
    const factor = g.line.factor || 1, before = given.get(g.line.product) || 0;
    let quantity = g.gift == null ? earned : Math.min(earned, Math.max(0, g.gift));
    if (room) quantity = Math.max(0, Math.min(quantity, Math.floor(room(g.line, before) / factor + 1e-9)));
    given.set(g.line.product, before + quantity * factor);
    out.push({ buy: d.buy, free: d.free, key, after: g.after, earned, quantity });
  }
  return out;
}

/** Free lines right after the paid lines that brought them: rows from another till come in any order. */
export function giftsAfterPaid<T extends { product_id: number; uom_id?: number | null; promo_buy?: number | null }>(rows: T[]): T[] {
  if (!rows.some((r) => r.promo_buy)) return rows;
  const key = (r: T) => promoKey(r.product_id, r.uom_id), out = rows.filter((r) => !r.promo_buy);
  for (const gift of rows) {
    if (!gift.promo_buy) continue;
    let at = out.length;
    out.forEach((r, i) => { if (key(r) === key(gift)) at = i + 1; });
    out.splice(at, 0, gift);
  }
  return out;
}

export interface RefundPromoLine { item_id: number; product_id: number; uom_id?: number | null; sold_qty: number; remaining_qty: number; promo_buy?: number | null; promo_free?: number | null }

/** Refund dialogs: the free pieces the customer no longer earns once `qty` is returned, by free line. */
export function giftsToReturn(lines: RefundPromoLine[], qty: Record<number, number>): Record<number, number> {
  const out: Record<number, number> = {};
  const done = new Set<string>();
  for (const gift of lines) {
    if (!gift.promo_buy) continue;
    const key = promoKey(gift.product_id, gift.uom_id);
    if (done.has(key)) continue;
    done.add(key);
    const same = lines.filter((l) => promoKey(l.product_id, l.uom_id) === key);
    const paid = same.filter((l) => !l.promo_buy), free = same.filter((l) => l.promo_buy);
    const kept = paid.reduce((s, l) => s + l.remaining_qty - (qty[l.item_id] || 0), 0);
    let back = !paid.some((l) => qty[l.item_id] > 0) ? 0 : free.reduce((s, l) => s + l.remaining_qty, 0) - promoFree(kept, { buy: gift.promo_buy, free: gift.promo_free || 0 });
    for (const l of free) {
      const take = Math.max(0, Math.min(back, l.remaining_qty));
      out[l.item_id] = Math.round(take * 1e6) / 1e6;
      back -= take;
    }
  }
  return out;
}
