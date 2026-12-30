import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Banknote, Camera, CheckCircle2, ChevronDown, CreditCard, Gift, Loader2, Minus, Plus, RefreshCw, ShoppingCart, Split, Trash2, User, UserCheck, X } from 'lucide-react';
import { Combobox, SearchInput } from '../../components/ui';
import BarcodeCamera, { type ScanAnswer } from '../../components/BarcodeCamera';
import { useI18n } from '../../intl/index';
import { formatMoney, partyDisplayName, WALK_IN_CUSTOMER_NAME } from '../../lib/format';
import { catalogCategories, findByCode, searchCatalog } from '../../lib/catalogSearch';
import { lineAmount, lineGift, payRate, productDeal, planPayments, saleLevel, saleTotal, type PayLine, type PayMethod, type SaleLine } from '../../lib/monitorSale';
import { monitorApi, MonitorError, type MonitorProduct, type MonitorSetup } from '../../lib/monitorApi';

const USD = { code: 'USD', symbol: '$' };
const usd = (n: number) => formatMoney(n, USD);
const PAGE = 60;
const same = (l: SaleLine, id: string, unit: string | null) => l.product.id === id && l.unit === unit;

export interface CatalogState { products: MonitorProduct[]; loading: boolean; failed: boolean; reload: () => void }

export default function MonitorSale({ token, setup, catalog, onError, reloadSetup }: {
  token: string; setup: MonitorSetup; catalog: CatalogState; onError: (e: unknown) => boolean; reloadSetup: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string | null>(null);
  const [shown, setShown] = useState(PAGE);
  const [cart, setCart] = useState<SaleLine[]>([]);
  const [customer, setCustomer] = useState('');
  const [pays, setPays] = useState<PayLine[]>([{ key: 1, method: 'cash', currency: 'USD', amount: '' }]);
  const [camera, setCamera] = useState(false);
  const [cartOpen, setCartOpen] = useState(false); // phones: the cart is a sheet over the catalogue
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<{ number: number; total: number; change: number } | null>(null);
  const saleKey = useRef(crypto.randomUUID());
  const more = useRef<HTMLDivElement>(null);

  const products = catalog.products;
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const categories = useMemo(() => catalogCategories(products), [products]);
  const found = useMemo(() => searchCatalog(products, query, category), [products, query, category]);
  const who = setup.customers.find((c) => c.id === customer);
  const walkIn = !who || who.name === WALK_IN_CUSTOMER_NAME;
  const level = saleLevel(setup, who);
  const lines = useMemo(() => cart.map((l) => ({ ...l, product: byId.get(l.product.id) || l.product })), [cart, byId]);
  const { subtotal, discount, total } = saleTotal(lines, level, who);
  const plan = planPayments(total, pays, (code) => payRate(code, setup.currencies, who));
  const currencies = useMemo(() => {
    const list = setup.currencies.filter((c) => c.code.toUpperCase() !== 'USD' && Number(c.rate) > 0);
    return [{ ...USD, rate: 1 }, ...list];
  }, [setup.currencies]);
  const currencyOf = (code: string) => currencies.find((c) => c.code === code) || USD;
  const pieces = lines.reduce((n, l) => n + l.quantity, 0);

  useEffect(() => setShown(PAGE), [query, category]);
  useEffect(() => {
    const el = more.current;
    if (!el || shown >= found.length) return;
    const seen = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) setShown((n) => n + PAGE); }, { rootMargin: '600px' });
    seen.observe(el);
    return () => seen.disconnect();
  }, [shown, found.length]);

  const add = (product: MonitorProduct, unit: string | null) => {
    setError('');
    setCart((c) => (c.some((l) => same(l, product.id, unit)) ? c.map((l) => (same(l, product.id, unit) ? { ...l, quantity: l.quantity + 1 } : l)) : [...c, { product, unit, quantity: 1 }]));
  };
  const setQuantity = (l: SaleLine, quantity: number) => setCart((c) => (quantity > 0
    ? c.map((x) => (same(x, l.product.id, l.unit) ? { ...x, quantity } : x)) : c.filter((x) => !same(x, l.product.id, l.unit))));
  const setUnit = (l: SaleLine, unit: string | null) => setCart((c) => {
    const target = c.find((x) => same(x, l.product.id, unit) && !same(x, l.product.id, l.unit));
    if (target) return c.filter((x) => !same(x, l.product.id, l.unit)).map((x) => (x === target ? { ...x, quantity: x.quantity + l.quantity } : x));
    return c.map((x) => (same(x, l.product.id, l.unit) ? { ...x, unit, gift: null } : x));
  });
  const setGift = (l: SaleLine, gift: number | null) => { setError(''); setCart((c) => c.map((x) => (same(x, l.product.id, l.unit) ? { ...x, gift } : x))); };
  const scanned = (code: string): ScanAnswer => {
    const hit = findByCode(products, code);
    if (!hit) return { ok: false, text: t('mon_code_unknown', 'No product has the barcode {code}').replace('{code}', code) };
    add(hit.product, hit.unit ? (hit.unit as any).id : null);
    return { ok: true, text: `${t('mon_added', 'Added')}: ${hit.product.name}${hit.unit ? ` · ${(hit.unit as any).name}` : ''}` };
  };
  const setPay = (key: number, change: Partial<PayLine>) => { setError(''); setPays((p) => p.map((x) => (x.key === key ? { ...x, ...change } : x))); };

  const complete = async () => {
    if (!cart.length || busy) return;
    if (plan.problem || plan.remaining > 0) return;
    if (walkIn && plan.payments.some((p) => p.method === 'credit')) { setError(t('web_select_customer_credit', 'Select a customer for a credit sale.')); return; }
    setBusy(true);
    setError('');
    try {
      const r = await monitorApi.sale(token, {
        key: saleKey.current, customer: customer || null, total, payments: plan.payments,
        items: lines.map((l) => ({ product: l.product.id, unit: l.unit, quantity: l.quantity, free: lineGift(l)?.quantity || undefined })),
      });
      if (r.id) {
        setDone({ number: r.number!, total: r.total!, change: plan.change });
        saleKey.current = crypto.randomUUID();
        setCart([]); setPays([{ key: 1, method: 'cash', currency: 'USD', amount: '' }]); setCustomer(''); setCartOpen(false);
        catalog.reload();
        return;
      }
      const name = r.line ? lines[r.line - 1]?.product.name : r.name;
      const text: Record<string, string> = {
        price: t('mon_err_price', 'Prices changed since this page was opened. They are updated now: check the total and confirm again.'),
        unpaid: t('mon_err_unpaid', 'The payments do not add up to the total.'),
        payment: t('mon_err_payment', 'Check the payment amounts.'),
        credit_customer: t('web_select_customer_credit', 'Select a customer for a credit sale.'),
        credit_limit: t('mon_err_limit', 'This sale goes over the credit limit of the customer.'),
        stock: t('mon_err_stock', 'Not enough stock of {name}. Available: {n}.').replace('{name}', name || '').replace('{n}', String(r.available ?? 0)),
        product: t('mon_err_product', '{name} is no longer sold. Remove it from the cart.').replace('{name}', name || ''),
        unit: t('mon_err_unit', 'The unit of {name} changed. Choose it again.').replace('{name}', name || ''),
        min_price: t('mon_err_min', '{name} is below its minimum price.').replace('{name}', name || ''),
        below_cost: t('mon_err_cost', '{name} would be sold below its cost.').replace('{name}', name || ''),
        promo: t('err_promo_changed', 'The promotion of a free item changed. Check the sale and press again.'),
        customer: t('mon_err_customer', 'This customer no longer exists.'),
      };
      if (r.error === 'price' || r.error === 'promo' || r.error === 'product' || r.error === 'unit' || r.error === 'customer') { catalog.reload(); void reloadSetup(); }
      setError(text[r.error || ''] || t('web_failed_to_record_sale', 'Failed to record sale'));
    } catch (e) {
      // The key stays the same, so pressing again after a lost connection never records the sale twice.
      if (!onError(e)) setError(e instanceof MonitorError && e.code === 'network'
        ? t('mon_err_network', 'No connection. Nothing was lost: press again when you are back online.') : t('web_failed_to_record_sale', 'Failed to record sale'));
    } finally { setBusy(false); }
  };

  if (done) return (
    <div className="mx-auto flex max-w-sm flex-col items-center gap-3 py-12 text-center">
      <CheckCircle2 size={64} className="text-success" />
      <h2 className="text-2xl font-bold">{t('web_sale_recorded', 'Sale Recorded')}</h2>
      <p className="num text-3xl font-bold">{usd(done.total)}</p>
      <p className="text-sm text-text-2">{t('mon_sale_number', 'Online sale #{n}').replace('{n}', String(done.number))} · {setup.user.name}</p>
      {done.change > 0.004 && <p className="w-full rounded-xl bg-accent-soft p-3 text-lg font-bold text-accent">{t('mon_change', 'Change')}: {usd(done.change)}</p>}
      <p className="text-sm text-text-3">{t('mon_will_sync', 'It shows on the register the next time it syncs.')}</p>
      <button type="button" autoFocus onClick={() => setDone(null)} className="mt-2 h-12 w-full rounded-xl bg-app-ink font-bold text-app-bg cursor-pointer">{t('mon_new_sale', 'New sale')}</button>
    </div>
  );

  const chip = (value: string | null, label: string, count: number) => (
    <button key={value ?? '*'} type="button" aria-pressed={category === value} onClick={() => setCategory(value)}
      className={`flex h-10 shrink-0 items-center gap-1.5 rounded-full border px-4 text-sm font-bold whitespace-nowrap cursor-pointer ${category === value ? 'border-app-ink bg-app-ink text-app-bg' : 'border-app-border bg-app-surface hover:border-app-ink'}`}>
      {label}<span className="num text-xs font-medium opacity-60">{count}</span>
    </button>
  );
  const PAY: { value: PayMethod; label: string; icon: React.ReactNode }[] = [
    { value: 'cash', label: t('web_cash', 'Cash'), icon: <Banknote size={15} /> },
    { value: 'card', label: t('mon_card', 'Card'), icon: <CreditCard size={15} /> },
    { value: 'credit', label: t('mon_account', 'On account'), icon: <User size={15} /> },
  ];

  return (
    <div className="mx-auto grid max-w-7xl gap-4 pb-24 lg:grid-cols-[minmax(0,1fr)_400px] lg:pb-0">
      {camera && <BarcodeCamera onCode={scanned} onClose={() => setCamera(false)} />}
      <section className="min-w-0 space-y-3">
        <div className="flex gap-2">
          <form className="min-w-0 flex-1" onSubmit={(e) => {
            // A handheld scanner types the code and presses Enter.
            e.preventDefault();
            const typed = (e.currentTarget.querySelector('input') as HTMLInputElement).value;
            const hit = typed.trim() && findByCode(products, typed);
            if (hit) { scanned(typed); setQuery(''); }
          }}>
            <SearchInput value={query} onChange={setQuery} debounce={120} className="!h-12" placeholder={t('mon_search', 'Search by name or barcode')} />
          </form>
          <button type="button" onClick={() => setCamera(true)} className="flex h-12 shrink-0 items-center gap-2 rounded-xl bg-app-ink px-4 text-sm font-bold text-app-bg cursor-pointer">
            <Camera size={18} /> <span className="hidden sm:inline">{t('mon_scan', 'Scan')}</span><span className="sr-only sm:hidden">{t('mon_scan', 'Scan')}</span>
          </button>
        </div>
        <div className="-mx-3 flex gap-2 overflow-x-auto px-3 pb-1 sm:mx-0 sm:flex-wrap sm:px-0">
          {chip(null, t('mon_all', 'All'), products.length)}
          {categories.length > 1 || (categories[0] && categories[0].name) ? categories.map((c) => chip(c.name, c.name || t('mon_no_category', 'Other'), c.count)) : null}
        </div>
        <div className="flex items-center justify-between gap-2 text-xs text-text-3">
          <span role="status">{catalog.loading ? t('mon_loading_count', 'Loading… {n} products').replace('{n}', String(products.length)) : t('mon_count', '{n} products').replace('{n}', String(found.length))}</span>
          <button type="button" onClick={catalog.reload} disabled={catalog.loading} className="flex items-center gap-1 p-1 font-bold cursor-pointer disabled:opacity-40"><RefreshCw size={13} className={catalog.loading ? 'animate-spin' : ''} /> {t('mon_refresh', 'Refresh')}</button>
        </div>
        {catalog.failed && <p role="alert" className="rounded-xl bg-danger-soft p-3 text-sm text-danger">{t('mon_catalog_failed', 'The product list could not be loaded completely. Check the connection and press Refresh.')}</p>}
        {!catalog.loading && !found.length && <p className="rounded-2xl border border-app-border bg-app-surface p-10 text-center text-sm text-text-3">{t('web_no_products_found', 'No products found')}</p>}
        <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4" data-testid="products">
          {found.slice(0, shown).map((p) => {
            const deal = productDeal(p);
            const inCart = lines.filter((l) => l.product.id === p.id).reduce((n, l) => n + l.quantity, 0);
            return (
              <li key={p.id} className={`relative flex min-w-0 flex-col rounded-2xl border bg-app-surface ${inCart ? 'border-app-ink' : 'border-app-border'}`}>
                <button type="button" onClick={() => add(p, null)} className="flex flex-1 flex-col gap-1 p-3 text-start cursor-pointer">
                  <span className="line-clamp-2 min-h-10 text-sm font-bold leading-5">{p.name}</span>
                  <span className="num text-base font-bold">{usd(lineAmount({ product: p, unit: null, quantity: 1 }, level))}</span>
                  {deal && <span className="num text-xs font-bold text-success">{deal.buy} + {deal.free} {t('promo_free_goods', 'Free')} · {deal.unit}</span>}
                  <span className={`text-xs ${p.track && Number(p.stock) <= 0 ? 'font-bold text-danger' : 'text-text-3'}`}>
                    {p.track ? t('mon_stock', 'Stock {n}').replace('{n}', String(Math.round(Number(p.stock || 0) * 1000) / 1000)) : p.category || ' '}</span>
                </button>
                {inCart > 0 && <span className="num absolute end-2 top-2 rounded-full bg-app-ink px-2 py-0.5 text-xs font-bold text-app-bg">{inCart}</span>}
                {p.units.length > 0 && <div className="flex flex-wrap gap-1 px-2 pb-2">
                  {p.units.map((u) => <button key={u.id} type="button" onClick={() => add(p, u.id)} className="min-h-9 rounded-lg border border-app-border px-2 text-xs font-bold hover:border-app-ink cursor-pointer">
                    + {u.name} <span className="num font-medium text-text-3">×{u.factor}</span></button>)}
                </div>}
              </li>);
          })}
        </ul>
        {shown < found.length && <div ref={more} className="flex justify-center py-6"><button type="button" onClick={() => setShown((n) => n + PAGE)} className="h-11 rounded-xl border border-app-border px-5 text-sm font-bold cursor-pointer">{t('mon_show_more', 'Show more')}</button></div>}
      </section>

      <button type="button" onClick={() => setCartOpen(true)} className={`fixed inset-x-3 bottom-3 z-30 flex h-14 items-center justify-between rounded-2xl bg-app-ink px-5 font-bold text-app-bg shadow-xl cursor-pointer lg:hidden ${cartOpen || !cart.length ? 'hidden' : ''}`}>
        <span className="flex items-center gap-2"><ShoppingCart size={18} /> {t('web_cart', 'Cart')} · <span className="num">{pieces}</span></span><span className="num text-lg">{usd(total)}</span>
      </button>

      <aside aria-label={t('web_cart', 'Cart')} className={`${cartOpen ? 'fixed inset-0 z-40 overflow-y-auto' : 'hidden'} bg-app-surface lg:sticky lg:top-0 lg:z-0 lg:block lg:max-h-[calc(100vh-7rem)] lg:self-start lg:overflow-y-auto lg:rounded-2xl lg:border lg:border-app-border`}>
        <div className="space-y-4 p-4">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-2 text-lg font-bold"><ShoppingCart size={18} /> {t('web_cart', 'Cart')}</h2>
            <button type="button" onClick={() => setCartOpen(false)} aria-label={t('web_close', 'Close')} className="flex h-11 w-11 items-center justify-center rounded-full bg-app-bg cursor-pointer lg:hidden"><X size={18} /></button>
          </div>
          <p className="flex items-center gap-2 rounded-xl bg-app-bg px-3 py-2 text-sm" data-testid="seller"><UserCheck size={16} className="shrink-0 text-success" /> {t('mon_sold_by', 'Sold by')} <strong className="truncate">{setup.user.name}</strong></p>
          {!cart.length && <p className="py-8 text-center text-sm text-text-3">{t('web_cart_empty', 'Cart is empty')}</p>}
          <ul className="divide-y divide-app-border">
            {lines.map((l) => (
              <li key={`${l.product.id}:${l.unit}`} className="space-y-2 py-3">
                <div className="flex items-start justify-between gap-2">
                  <span className="min-w-0 text-sm font-bold">{l.product.name}</span>
                  <span className="num shrink-0 font-bold">{usd(lineAmount(l, level))}</span>
                </div>
                <div className="flex items-center gap-2">
                  <div dir="ltr" className="flex items-center rounded-xl border border-app-border">
                    <button type="button" aria-label="-1" onClick={() => setQuantity(l, l.quantity - 1)} className="flex h-10 w-10 items-center justify-center cursor-pointer"><Minus size={15} /></button>
                    <input type="number" inputMode="decimal" min="0" step="any" aria-label={t('scan_quantity', 'Quantity')} value={l.quantity} onFocus={(e) => e.target.select()}
                      onChange={(e) => { const n = Number(e.target.value); if (Number.isFinite(n) && n > 0) setQuantity(l, n); }} className="num h-10 w-14 bg-transparent text-center font-bold outline-none" />
                    <button type="button" aria-label="+1" onClick={() => setQuantity(l, l.quantity + 1)} className="flex h-10 w-10 items-center justify-center cursor-pointer"><Plus size={15} /></button>
                  </div>
                  {l.product.units.length > 0 && !l.product.is_bundle && <div className="relative min-w-0 flex-1">
                    <select aria-label={t('scan_unit', 'Unit')} value={l.unit || ''} onChange={(e) => setUnit(l, e.target.value || null)} className="h-10 w-full appearance-none rounded-xl border border-app-border bg-transparent ps-3 pe-7 text-sm font-medium">
                      <option value="">{l.product.unit || t('scan_base_unit', 'Base piece')}</option>
                      {l.product.units.map((u) => <option key={u.id} value={u.id}>{u.name} ×{u.factor}</option>)}
                    </select><ChevronDown size={14} className="pointer-events-none absolute end-2 top-3 text-text-3" /></div>}
                  <button type="button" onClick={() => setQuantity(l, 0)} aria-label={t('mon_remove', 'Remove {name}').replace('{name}', l.product.name)} className="ms-auto flex h-10 w-10 items-center justify-center rounded-xl text-danger hover:bg-danger-soft cursor-pointer"><Trash2 size={16} /></button>
                </div>
                {(() => {
                  const gift = lineGift(l);
                  if (!gift) return null;
                  if (!gift.quantity) return <button type="button" onClick={() => setGift(l, null)} className="flex h-9 items-center gap-1.5 text-xs font-bold text-success underline cursor-pointer"><Gift size={14} /> {t('promo_put_back', 'Add {n} free').replace('{n}', String(gift.earned))}</button>;
                  const unit = l.product.units.find((u) => u.id === l.unit);
                  return <div data-testid="gift" className="flex items-center gap-2 rounded-xl bg-success-soft py-1 ps-3 text-sm">
                    <Gift size={15} className="shrink-0 text-success" />
                    <span className="min-w-0 flex-1"><strong className="num">+{gift.quantity} {unit?.name || l.product.unit}</strong> {t('promo_free_goods', 'Free')}<span className="block text-xs text-text-2">{t('promo_line', 'Buy {buy}, get {free} free').replace('{buy}', String(gift.buy)).replace('{free}', String(gift.free))}</span></span>
                    <span className="num font-bold">{usd(0)}</span>
                    <button type="button" onClick={() => setGift(l, 0)} aria-label={t('promo_remove', "Don't give the free items")} className="flex h-10 w-10 items-center justify-center text-danger cursor-pointer"><X size={15} /></button>
                  </div>;
                })()}
              </li>))}
          </ul>

          <div className="space-y-1.5">
            <span className="text-xs font-bold text-text-2">{t('web_customer', 'Customer')}</span>
            <Combobox value={customer} onChange={(v) => { setCustomer(v); setError(''); }} clearable aria-label={t('web_customer', 'Customer')}
              allOption={{ value: '', label: t('party_walk_in', 'Walk-in Customer') }}
              options={setup.customers.filter((c) => c.name !== WALK_IN_CUSTOMER_NAME).map((c) => ({ value: c.id, label: partyDisplayName(c.name, t), secondary: c.phone || undefined }))} />
          </div>

          <fieldset className="min-w-0 space-y-2">
            <legend className="mb-1.5 text-xs font-bold text-text-2">{t('mon_payment', 'Payment')}</legend>
            {pays.map((p, i) => (
              <div key={p.key} data-testid="payment" className="space-y-2 rounded-xl border border-app-border p-2">
                <div className="flex gap-1">
                  {PAY.map((m) => <button key={m.value} type="button" aria-pressed={p.method === m.value} onClick={() => setPay(p.key, { method: m.value })}
                    className={`flex h-10 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg px-1 text-xs font-bold cursor-pointer ${p.method === m.value ? 'bg-app-ink text-app-bg' : 'bg-app-bg'}`}>{m.icon}<span className="truncate">{m.label}</span></button>)}
                  {pays.length > 1 && <button type="button" onClick={() => setPays((x) => x.filter((y) => y.key !== p.key))} aria-label={t('mon_remove_payment', 'Remove this payment')} className="flex h-10 w-9 shrink-0 items-center justify-center text-danger cursor-pointer"><X size={16} /></button>}
                </div>
                <div className="flex gap-2">
                  <input type="text" inputMode="decimal" dir="ltr" aria-label={`${t('mon_amount', 'Amount')} ${i + 1}`} value={p.amount} onChange={(e) => setPay(p.key, { amount: e.target.value })}
                    placeholder={formatMoney(plan.filled.find((f) => f.key === p.key)?.amount || 0, currencyOf(p.currency), { hideCurrency: true })}
                    className="num h-11 min-w-0 flex-1 rounded-lg border border-app-border bg-transparent px-3 text-end text-lg font-bold outline-none placeholder:text-text-2 focus:border-app-ink" />
                  {currencies.length > 1 && <select aria-label={t('mon_currency', 'Currency')} value={p.currency} onChange={(e) => setPay(p.key, { currency: e.target.value, amount: '' })} className="h-11 rounded-lg border border-app-border bg-transparent px-2 text-sm font-bold">
                    {currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}</select>}
                </div>
              </div>))}
            <button type="button" disabled={pays.length >= 6} onClick={() => setPays((p) => [...p, { key: Math.max(...p.map((x) => x.key)) + 1, method: p[p.length - 1].method === 'cash' ? 'card' : 'cash', currency: 'USD', amount: '' }])}
              className="flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-dashed border-app-border text-sm font-bold cursor-pointer disabled:opacity-40"><Split size={15} /> {t('mon_split', 'Split payment')}</button>
          </fieldset>

          <div className="space-y-1 border-t border-app-border pt-3 text-sm">
            {discount > 0.004 && <><p className="flex justify-between"><span>{t('mon_subtotal', 'Subtotal')}</span><span className="num">{usd(subtotal)}</span></p>
              <p className="flex justify-between text-success"><span>{t('mon_customer_discount', 'Customer discount')} {Number(who?.discount_percent)}%</span><span className="num">-{usd(discount)}</span></p></>}
            <p className="flex items-baseline justify-between text-xl font-bold"><span>{t('web_total', 'Total')}</span><span className="num" data-testid="total">{usd(total)}</span></p>
            {currencies.slice(1, 2).map((c) => <p key={c.code} className="num text-end text-xs text-text-3">{formatMoney(total * payRate(c.code, setup.currencies, who), c)}</p>)}
            {plan.remaining > 0 && cart.length > 0 && <p className="flex justify-between font-bold text-danger"><span>{t('mon_remaining', 'Still to pay')}</span><span className="num">{usd(plan.remaining)}</span></p>}
            {plan.change > 0.004 && !plan.problem && cart.length > 0 && <p className="flex justify-between font-bold text-accent"><span>{t('mon_change', 'Change')}</span><span className="num">{usd(plan.change)}</span></p>}
          </div>
          {cart.length > 0 && plan.problem && <p role="alert" className="rounded-xl bg-danger-soft p-3 text-sm text-danger">{plan.problem === 'over' ? t('mon_over', 'Card and account payments are more than the total.') : t('mon_err_payment', 'Check the payment amounts.')}</p>}
          {error && <p role="alert" className="rounded-xl bg-danger-soft p-3 text-sm font-medium text-danger">{error}</p>}
          <button type="button" onClick={complete} disabled={!cart.length || busy || !!plan.problem || plan.remaining > 0}
            className="flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-app-ink text-base font-bold text-app-bg cursor-pointer disabled:cursor-not-allowed disabled:opacity-40">
            {busy ? <Loader2 size={18} className="animate-spin" /> : null}{busy ? t('web_recording', 'Recording...') : t('web_complete_sale', 'Complete Sale')}</button>
        </div>
      </aside>
    </div>
  );
}
