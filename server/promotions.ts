// Promotions (buy N, get M free). Online (marketplace, online store) and on the online monitor the cloud applies them
// (supabase/migrations/2026-12-30a and c). With `at_register` they also apply to sales made here: registerGifts().
import { db, logAction } from './db.js';
import { ValidationError } from './errors.js';
import { dealFor, promoFree, promoKey, type Deal, type ProductPromo } from '../src/lib/promotions.js';

const fail = (message: string, field: string, status = 400) => new ValidationError(message, status, { code: 'PROMO_INVALID', field });

export function listPromotions(tenantId: number, productId?: number) {
  return db.prepare(`SELECT m.id, m.product_id, p.name product_name, COALESCE(p.unit,'pcs') base_unit, m.unit_scope, m.uom_id, u.name unit_name, u.factor unit_factor,
      m.buy_qty, m.free_qty, m.channel, m.at_register, m.starts_at, m.ends_at, m.active
    FROM product_promotions m JOIN products p ON p.id = m.product_id AND p.tenant_id = m.tenant_id AND p.deleted_at IS NULL
    LEFT JOIN product_units u ON u.id = m.uom_id AND u.product_id = m.product_id
    WHERE m.tenant_id = ? AND m.deleted_at IS NULL AND (? IS NULL OR m.product_id = ?)
    ORDER BY m.active DESC, p.name COLLATE NOCASE, m.id`).all(tenantId, productId ?? null, productId ?? null);
}

const instant = (value: unknown, field: string): string | null => {
  if (value === null || value === undefined || value === '') return null;
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(at)) throw fail('Invalid date.', field);
  return new Date(at).toISOString();
};

export function savePromotion(tenantId: number, userId: number | null, body: any) {
  const product = db.prepare('SELECT id, name, IFNULL(is_bundle,0) bundle FROM products WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL').get(Number(body?.product_id), tenantId) as any;
  if (!product) throw fail('Choose a product.', 'product_id');
  const scope = ['any', 'base', 'unit'].includes(body.unit_scope) ? body.unit_scope : 'any';
  let uomId: number | null = null;
  if (scope === 'unit') {
    const unit = db.prepare('SELECT id FROM product_units WHERE id = ? AND product_id = ? AND tenant_id = ? AND deleted_at IS NULL').get(Number(body.uom_id), product.id, tenantId) as any;
    if (!unit) throw fail('Choose one of the units of this product.', 'uom_id');
    uomId = unit.id;
  }
  const buy = Number(body.buy_qty), free = Number(body.free_qty);
  if (!Number.isInteger(buy) || buy < 1 || buy > 100000) throw fail('Enter how many must be bought.', 'buy_qty');
  if (!Number.isInteger(free) || free < 1 || free > 100000) throw fail('Enter how many are free.', 'free_qty');
  const channel = ['all', 'b2b', 'store', 'none'].includes(body.channel) ? body.channel : 'all';
  const atRegister = body.at_register === true || body.at_register === 1 ? 1 : 0;
  if (channel === 'none' && !atRegister) throw fail('Choose where the promotion runs.', 'channel');
  const starts = instant(body.starts_at, 'starts_at'), ends = instant(body.ends_at, 'ends_at');
  if (starts && ends && starts >= ends) throw fail('The end must be after the start.', 'ends_at');
  const active = body.active === false || body.active === 0 ? 0 : 1;
  // last_synced_at is cleared so that a change made in the same second as the last sync still goes up.
  const values = [product.id, scope, uomId, buy, free, channel, atRegister, starts, ends, active];
  let id = Number(body.id) || 0;
  if (id) {
    const done = db.prepare(`UPDATE product_promotions SET product_id=?, unit_scope=?, uom_id=?, buy_qty=?, free_qty=?, channel=?, at_register=?, starts_at=?, ends_at=?, active=?, last_synced_at=NULL
      WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL`).run(...values, id, tenantId);
    if (!done.changes) throw new ValidationError('Promotion not found.', 404, { code: 'PROMO_NOT_FOUND' });
  } else {
    id = Number(db.prepare(`INSERT INTO product_promotions (product_id, unit_scope, uom_id, buy_qty, free_qty, channel, at_register, starts_at, ends_at, active, tenant_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(...values, tenantId).lastInsertRowid);
  }
  logAction(tenantId, userId, 'promotion_saved', JSON.stringify({ id, product: product.name, buy, free, channel, at_register: atRegister, active }));
  return { id };
}

export function deletePromotion(tenantId: number, userId: number | null, id: number) {
  const done = db.prepare('UPDATE product_promotions SET deleted_at = CURRENT_TIMESTAMP, last_synced_at = NULL WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL').run(id, tenantId);
  if (!done.changes) throw new ValidationError('Promotion not found.', 404, { code: 'PROMO_NOT_FOUND' });
  logAction(tenantId, userId, 'promotion_deleted', JSON.stringify({ id }));
  return { ok: true };
}

/** Promotions that apply to sales made here, by product: running now or starting later. */
export function registerPromos(tenantId: number, productId?: number): Map<number, ProductPromo[]> {
  const rows = db.prepare(`SELECT m.product_id, m.unit_scope, m.uom_id, m.buy_qty buy, m.free_qty free, m.starts_at, m.ends_at
    FROM product_promotions m JOIN products p ON p.id = m.product_id AND p.tenant_id = m.tenant_id AND IFNULL(p.is_bundle,0) = 0
    WHERE m.tenant_id = ? AND m.deleted_at IS NULL AND m.active = 1 AND m.at_register = 1 AND (? IS NULL OR m.product_id = ?)
    ORDER BY m.id`).all(tenantId, productId ?? null, productId ?? null) as (ProductPromo & { product_id: number })[];
  const map = new Map<number, ProductPromo[]>(), now = Date.now();
  for (const { product_id, ...promo } of rows) {
    if (promo.ends_at && Date.parse(promo.ends_at) <= now) continue;
    map.set(product_id, [...(map.get(product_id) || []), promo]);
  }
  return map;
}

export const promoChanged = (index: number, productId: unknown) =>
  new ValidationError('The promotion of a free item changed. Check the sale and try again.', 409, { code: 'PROMO_CHANGED', field: `items.${index}.quantity`, product_id: Number(productId) });

interface GiftItem { product: number; uom?: number | null; quantity: number; promo?: boolean }
/**
 * The free lines (promo: true) of a sale, checked against what its paid lines earn: item index -> its promotion.
 * `known` = a promotion an invoice already carries, which stays valid when that invoice is edited later.
 */
export function registerGifts(tenantId: number, items: GiftItem[], known?: (item: GiftItem) => Deal | null): Map<number, Deal> {
  const out = new Map<number, Deal>();
  if (!items.some((i) => i.promo)) return out;
  const paid = new Map<string, number>(), given = new Map<string, number>();
  for (const i of items) if (!i.promo) paid.set(promoKey(i.product, i.uom), (paid.get(promoKey(i.product, i.uom)) || 0) + i.quantity);
  items.forEach((item, index) => {
    if (!item.promo) return;
    const key = promoKey(item.product, item.uom);
    const deal = known?.(item) ?? dealFor(registerPromos(tenantId, item.product).get(item.product), item.uom);
    const total = (given.get(key) || 0) + item.quantity;
    if (!deal || !(item.quantity > 0) || total > promoFree(paid.get(key) || 0, deal) + 1e-9) throw promoChanged(index, item.product);
    given.set(key, total);
    out.set(index, deal);
  });
  return out;
}
