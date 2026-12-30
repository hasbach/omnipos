// Totals and split payments of a sale on the online monitor. The cloud decides the real price (monitor_sale);
// this shows the same figure first, from the same shared price rules as the register.
import { normalizeLevel, saleLineUnitPrice, uomUnitPrice, type PriceLevel } from './pricing';
import { dealFor, promoFree } from './promotions';
import type { MonitorCustomer, MonitorCurrency, MonitorProduct, MonitorSetup } from './monitorApi';

/** gift: 0 = the seller takes the free items off; empty = what the promotion gives. */
export interface SaleLine { product: MonitorProduct; unit: string | null; quantity: number; gift?: number | null }
export type PayMethod = 'cash' | 'card' | 'credit';
/** amount '' = "the rest of the total". */
export interface PayLine { key: number; method: PayMethod; currency: string; amount: string }

export const saleLevel = (setup: MonitorSetup | null, customer?: MonitorCustomer): PriceLevel =>
  !setup?.price_levels ? 'retail' : normalizeLevel(customer?.price_level ?? setup.default_price_level);

export function lineAmount(line: SaleLine, level: PriceLevel): number {
  const unit = line.product.units.find((u) => u.id === line.unit);
  return unit ? uomUnitPrice(line.product, unit, level) * line.quantity
    : saleLineUnitPrice(line.product, level, line.quantity, line.product.units) * line.quantity;
}

/** The first unit of a product that has a running promotion, for its tile. */
export function productDeal(p: MonitorProduct): { buy: number; free: number; unit: string } | null {
  if (!p.promos?.length || p.is_bundle) return null;
  for (const u of [null, ...p.units]) { const deal = dealFor(p.promos, u?.id); if (deal) return { ...deal, unit: u?.name || p.unit }; }
  return null;
}

/** The free items a line brings, or null. The cloud checks them again (monitor_sale). */
export function lineGift(line: SaleLine, now = Date.now()): { buy: number; free: number; earned: number; quantity: number } | null {
  const deal = line.product.is_bundle ? null : dealFor(line.product.promos, line.unit, now), earned = promoFree(line.quantity, deal);
  return deal && earned > 0 ? { ...deal, earned, quantity: line.gift === 0 ? 0 : earned } : null;
}

export function saleTotal(lines: SaleLine[], level: PriceLevel, customer?: MonitorCustomer): { subtotal: number; discount: number; total: number } {
  const subtotal = lines.reduce((s, l) => s + lineAmount(l, level), 0);
  const pct = customer && customer.name !== 'Walk-in Customer' && Number(customer.discount_percent) > 0 ? Math.min(100, Number(customer.discount_percent)) : 0;
  const total = Math.round(subtotal * (1 - pct / 100) * 1e6) / 1e6;
  return { subtotal, discount: subtotal - total, total };
}

/** The customer's own rate for the local currency, else the business rate; USD = 1. */
export function payRate(code: string, currencies: MonitorCurrency[], customer?: MonitorCustomer): number {
  if (code === 'USD') return 1;
  const local = currencies.find((c) => c.code.toUpperCase() !== 'USD');
  const own = Number(customer?.local_rate);
  if (local?.code === code && own > 0) return own;
  return Number(currencies.find((c) => c.code === code)?.rate) || 0;
}

const roundTo = (amount: number, rate: number) => (rate > 100 ? Math.round(amount) : Math.round(amount * 100) / 100);

export interface PaymentPlan {
  /** What each line covers, in its own currency (the empty line shows the rest). */
  filled: { key: number; amount: number }[];
  remaining: number;   // USD still not covered (> 0 blocks the sale)
  change: number;      // USD to give back
  payments: { method: PayMethod; currency: string; amount: number }[]; // what is recorded: change already taken off the cash
  problem: 'amount' | 'over' | 'rate' | null;
}

export function planPayments(total: number, lines: PayLine[], rateOf: (code: string) => number): PaymentPlan {
  const parsed = lines.map((l) => ({ ...l, rate: rateOf(l.currency), value: l.amount.trim() === '' ? null : Number(l.amount.replace(/,/g, '')) }));
  const bad = parsed.some((l) => l.value !== null && !(Number.isFinite(l.value) && l.value >= 0));
  const noRate = parsed.some((l) => !(l.rate > 0));
  if (bad || noRate) return { filled: [], remaining: total, change: 0, payments: [], problem: noRate ? 'rate' : 'amount' };
  let left = total - parsed.reduce((s, l) => s + (l.value === null ? 0 : l.value / l.rate), 0);
  const filled = parsed.map((l) => {
    if (l.value !== null) return { key: l.key, amount: l.value };
    const amount = left > 0 ? roundTo(left * l.rate, l.rate) : 0; // the first empty line takes the rest
    left = left > 0 ? 0 : left;
    return { key: l.key, amount };
  });
  // Within one cent counts as paid, like the register (a rounded local-currency amount).
  const remaining = left > 0.01 ? left : 0;
  let over = left < -0.01 ? -left : 0;
  const change = over;
  const payments = parsed.map((l, i) => ({ method: l.method, currency: l.currency, amount: filled[i].amount, rate: l.rate }));
  for (let i = payments.length - 1; i >= 0 && over > 0; i--) {
    if (payments[i].method !== 'cash') continue;
    const take = Math.min(over, payments[i].amount / payments[i].rate);
    payments[i].amount -= take * payments[i].rate;
    over -= take;
  }
  return {
    filled, remaining, change, problem: over > 0.01 ? 'over' : null,
    payments: payments.filter((p) => p.amount / p.rate > 1e-9).map(({ rate: _r, ...p }) => ({ ...p, amount: Math.round(p.amount * 1e6) / 1e6 })),
  };
}
