// Promotions (buy N, get M free) for the marketplace and the online store. The cloud applies them when an order
// is priced (supabase/migrations/2026-12-30c); registers only keep the list. Register sales are not affected.
import { db, logAction } from './db.js';
import { ValidationError } from './errors.js';

const fail = (message: string, field: string, status = 400) => new ValidationError(message, status, { code: 'PROMO_INVALID', field });

export function listPromotions(tenantId: number, productId?: number) {
  return db.prepare(`SELECT m.id, m.product_id, p.name product_name, COALESCE(p.unit,'pcs') base_unit, m.unit_scope, m.uom_id, u.name unit_name, u.factor unit_factor,
      m.buy_qty, m.free_qty, m.channel, m.starts_at, m.ends_at, m.active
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
  const channel = ['all', 'b2b', 'store'].includes(body.channel) ? body.channel : 'all';
  const starts = instant(body.starts_at, 'starts_at'), ends = instant(body.ends_at, 'ends_at');
  if (starts && ends && starts >= ends) throw fail('The end must be after the start.', 'ends_at');
  const active = body.active === false || body.active === 0 ? 0 : 1;
  // last_synced_at is cleared so that a change made in the same second as the last sync still goes up.
  const values = [product.id, scope, uomId, buy, free, channel, starts, ends, active];
  let id = Number(body.id) || 0;
  if (id) {
    const done = db.prepare(`UPDATE product_promotions SET product_id=?, unit_scope=?, uom_id=?, buy_qty=?, free_qty=?, channel=?, starts_at=?, ends_at=?, active=?, last_synced_at=NULL
      WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL`).run(...values, id, tenantId);
    if (!done.changes) throw new ValidationError('Promotion not found.', 404, { code: 'PROMO_NOT_FOUND' });
  } else {
    id = Number(db.prepare(`INSERT INTO product_promotions (product_id, unit_scope, uom_id, buy_qty, free_qty, channel, starts_at, ends_at, active, tenant_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(...values, tenantId).lastInsertRowid);
  }
  logAction(tenantId, userId, 'promotion_saved', JSON.stringify({ id, product: product.name, buy, free, channel, active }));
  return { id };
}

export function deletePromotion(tenantId: number, userId: number | null, id: number) {
  const done = db.prepare('UPDATE product_promotions SET deleted_at = CURRENT_TIMESTAMP, last_synced_at = NULL WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL').run(id, tenantId);
  if (!done.changes) throw new ValidationError('Promotion not found.', 404, { code: 'PROMO_NOT_FOUND' });
  logAction(tenantId, userId, 'promotion_deleted', JSON.stringify({ id }));
  return { ok: true };
}
