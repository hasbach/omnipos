import { db } from './db.js';
import { promoFree, type Deal } from '../src/lib/promotions.js';

/** free = the promotion a free line comes from. */
export type OrderPrice = { perUnitUsd: number; free?: Deal };

export function loadCompletableOrder(tenantId: number, orderGlobalId: string): any {
  return db.prepare('SELECT * FROM orders WHERE tenant_id = ? AND global_id = ? AND deleted_at IS NULL')
    .get(tenantId, orderGlobalId) || null;
}

export function orderEffectiveState(order: any): string {
  return order.state === 'submitted' && Date.parse(order.expires_at) < Date.now() ? 'expired' : order.state;
}

export function orderSaleExists(tenantId: number, orderGlobalId: string): boolean {
  return !!db.prepare(`SELECT id FROM transactions WHERE tenant_id = ? AND order_global_id = ?
    UNION ALL SELECT id FROM archived_transactions WHERE tenant_id = ? AND order_global_id = ? LIMIT 1`)
    .get(tenantId, orderGlobalId, tenantId, orderGlobalId);
}

export function orderPricedItems(tenantId: number, orderGlobalId: string, items: any): Map<number, OrderPrice> {
  const result = new Map<number, OrderPrice>();
  const order = loadCompletableOrder(tenantId, orderGlobalId);
  if (!order || !['confirmed', 'ready'].includes(orderEffectiveState(order)) || !Array.isArray(items)) return result;
  const lines = (db.prepare(`SELECT * FROM order_lines WHERE tenant_id = ? AND order_id = ?
    AND deleted_at IS NULL AND confirmed_qty > 0 AND product_id IS NOT NULL ORDER BY line_no`)
    .all(tenantId, order.id) as any[]).flatMap(line => {
      const unit = line.unit_key === 'base' ? null : db.prepare(`SELECT id FROM product_units
        WHERE tenant_id = ? AND product_id = ? AND global_id = ? AND deleted_at IS NULL`)
        .get(tenantId, line.product_id, line.unit_key) as any;
      const converted = line.unit_key !== 'base' && !unit;
      const paid = {
        productId: line.product_id, uomId: unit?.id ?? null, deal: null as Deal | null, sold: { quantity: 0 },
        remaining: line.confirmed_qty * (converted ? line.unit_factor : 1),
        price: line.unit_price_usd / (converted ? line.unit_factor : 1),
      };
      // Free pieces of a promotion the customer was promised: price 0, no more of them than that, and no more than
      // the paid quantity still earns when the cashier sells less than was ordered.
      const per = converted ? line.unit_factor : 1;
      return line.free_qty > 0 && line.promo_buy > 0
        ? [paid, { ...paid, deal: { buy: line.promo_buy * per, free: line.promo_free * per }, price: 0, remaining: line.free_qty * per }] : [paid];
    });
  const match = (item: any, index: number, free: boolean) => {
    if (!item || (item.promo === true) !== free || !Number.isFinite(item.unit_price) || !Number.isFinite(item.quantity) || item.quantity <= 0) return;
    const line = lines.find(line => line.productId === item.id && line.uomId === (item.uom_id ?? null) && !!line.deal === free
      && Math.abs(item.unit_price - line.price) <= 0.005 + 1e-9 && item.quantity <= line.remaining + 1e-9
      && (!free || item.quantity <= promoFree(line.sold.quantity, line.deal) + 1e-9));
    if (!line) return;
    line.remaining -= item.quantity;
    if (!free) line.sold.quantity += item.quantity;
    result.set(index, line.deal ? { perUnitUsd: 0, free: line.deal } : { perUnitUsd: line.price });
  };
  items.forEach((item: any, index: number) => match(item, index, false));
  items.forEach((item: any, index: number) => match(item, index, true));
  return result;
}
