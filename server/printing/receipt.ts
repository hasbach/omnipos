import { EscPos, paperWidthToColumns, type ArabicTextMode } from "./escpos.js";
import { encodeArabicLine, type ArabicEncoding } from "./arabic.js";
import { receiptLabels, paymentMethodLabel, type ReceiptLanguage } from "./receiptLabels.js";
import { groupBundleLines } from "../pricing.js";

interface ReceiptItem {
  name?: string;
  product_name?: string;
  price?: number;
  unit_price?: number;
  quantity: number;
  // Unit of measure snapshot (quantity/price above stay per base piece; uom_qty is in the unit).
  uom_id?: number | null;
  uom_name?: string | null;
  uom_factor?: number | null;
  uom_qty?: number | null;
  // A free line of a promotion (price 0).
  promo_buy?: number | null;
  promo_free?: number | null;
  discount?: { type: 'percentage' | 'fixed'; value: number };
  // Bundle snapshot: the component rows of one sold bundle share bundle_line and print as ONE line.
  discount_type?: string | null;
  discount_value?: number | null;
  bundle_id?: number | null;
  bundle_name?: string | null;
  bundle_qty?: number | null;
  bundle_line?: number | null;
}

interface ReceiptPayment {
  method: string;
  amount: number;
  currency: string;
}

interface ReceiptTransaction {
  id?: number;
  terminal_id?: string;
  terminal_sequence?: number;
  created_at?: string;
  stakeholder_name?: string;
  stakeholder_address?: string;
  type?: string; // 'sale' | 'purchase' | 'refund' — only 'refund' affects the printed title
  items: ReceiptItem[];
  total_amount: number;
  discount?: { type: 'percentage' | 'fixed'; value: number };
  payments?: ReceiptPayment[];
  // Store credit / balance display (docs/plans/2026-09-28-store-credit-and-levels.md section 2):
  // the stakeholder's CURRENT (post-transaction) balance and this transaction's own effect on it,
  // in the derived-balance sign convention (server/balance.ts) — negative = customer owes us.
  // Both undefined/null for Walk-in or a transaction with no stakeholder.
  stakeholder_balance?: number | null;
  balance_effect?: number | null;
  // Local-currency rate (units per USD) frozen when the sale was made (transactions.local_rate /
  // local_currency); falls back to the tenant's current local currency for older rows.
  local_rate?: number | null;
  local_currency?: string | null;
}

// "$12.00 Due" (negative), "$0.00 Settled" (exactly zero) or "$12.00 Credit" (positive), in the
// receipt's own language. An Arabic word here is routed through p.kv() below exactly like an
// Arabic customer address: printer-native text on a printer with an Arabic code page configured,
// else a rasterized image (see server/printing/escpos.ts / arabic.ts) — no separate Arabic path
// needed here. An English receipt stays plain text (no Arabic characters -> no raster line).
function formatBalance(balance: number, language?: ReceiptLanguage): string {
  const labels = receiptLabels(language);
  const abs = Math.abs(balance).toFixed(2);
  const word = balance === 0 ? labels.balanceSettled : balance < 0 ? labels.balanceDue : labels.balanceCredit;
  return `$${abs} ${word}`;
}

export function buildReceiptBuffer(opts: {
  storeName?: string;
  businessAddress?: string;
  businessPhone?: string;
  receiptFooter?: string;
  paperWidth?: number;
  transaction: ReceiptTransaction;
  openDrawer?: boolean;
  arabic?: ArabicTextMode | null;
  // Store's language (settings key `language`, server/routes.ts) — every fixed receipt string
  // is printed in this language; defaults to English. See server/printing/receiptLabels.ts.
  language?: ReceiptLanguage | string | null;
  // The tenant's current local currency (server/localCurrency.ts); null/absent = USD-only tenant.
  localCurrency?: { code: string; symbol?: string | null; rate: number } | null;
  // code -> symbol for every tenant currency, so a sale stored under an older local code still prints its symbol.
  currencySymbols?: Record<string, string>;
  // Optional visibility flags (default true for backward compatibility). Restaurants can turn these off.
  showBalance?: boolean;
  showPayments?: boolean;
}): Buffer {
  const width = paperWidthToColumns(opts.paperWidth);
  const p = new EscPos(width, opts.arabic);
  const tx = opts.transaction;
  const language = opts.language === 'ar' || opts.language === 'fr' ? opts.language : 'en';
  const labels = receiptLabels(language);

  p.init();
  p.feed(2);
  p.align('center').bold(true);
  p.text(opts.storeName || labels.unnamedBusiness).feed(1);
  p.bold(false);
  if (opts.businessAddress) p.text(opts.businessAddress).feed(1);
  if (opts.businessPhone) p.text(opts.businessPhone).feed(1);
  p.hr();

  const termNo = tx.terminal_id && tx.terminal_sequence
    ? `${tx.terminal_id}-${String(tx.terminal_sequence).padStart(4, '0')}`
    : null;
  const receiptNo = termNo && tx.id != null
    ? `#${tx.id} (${termNo})`
    : termNo ?? `#${tx.id ?? 'N/A'}`;
  const title = tx.type === 'refund' ? labels.refundTitle : labels.receiptTitle;

  p.align('left');
  p.text(`${title}: ${receiptNo}`).feed(1);
  p.text(`${labels.date}: ${tx.created_at ? new Date(tx.created_at).toLocaleString() : new Date().toLocaleString()}`).feed(1);
  if (tx.stakeholder_name) p.labeled(`${labels.customer}:`, tx.stakeholder_name === 'Walk-in Customer' ? labels.walkIn : tx.stakeholder_name);
  if (tx.stakeholder_address) p.labeled(`${labels.address}:`, tx.stakeholder_address);
  p.hr();

  // A fixed discount typed in the local currency is stored as unrounded USD (5,000 LL = $0.0558659...):
  // print it back as the whole local amount when it is one at the global or the sale's rate, else in USD.
  const discountText = (d: { type: string; value: number }): string => {
    const v = Number(d.value) || 0;
    if (d.type === 'percentage') return `${Number(v.toFixed(4))}%`;
    const isCents = Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;
    if (!isCents && opts.localCurrency) {
      const symbol = opts.localCurrency.symbol || opts.localCurrency.code;
      for (const r of [opts.localCurrency.rate, tx.local_rate]) {
        const rate = Number(r);
        if (!(rate > 0)) continue;
        const amt = v * rate;
        if (Math.abs(amt - Math.round(amt)) < 0.01) return `${Math.round(amt).toLocaleString('en-US')} ${symbol}`;
      }
    }
    return `$${Number(v.toFixed(2))}`;
  };

  const fmtQty = (n: number) => String(Math.round(n * 1000) / 1000);
  for (const entry of groupBundleLines((tx.items || []).map((it) => ({
    ...it,
    unit_price: it.price ?? it.unit_price ?? 0,
    discount_type: it.discount_type ?? it.discount?.type ?? null,
    discount_value: it.discount_value ?? it.discount?.value ?? null,
  })))) {
    if (entry.kind === 'bundle') {
      // "Breakfast deal  x2  26.00", then each component indented ("  2 x Coffee"). The bundle's
      // price before its line discount; a line discount prints once, below it.
      const gross = entry.unit_price * entry.bundle_qty;
      p.itemLine(entry.bundle_name || 'Bundle', entry.bundle_qty, gross.toFixed(2));
      for (const c of entry.components) {
        const cName = c.row.name || c.row.product_name || 'Item';
        p.labeled(`  ${fmtQty(c.row.quantity)} x`, cName); // Arabic-safe (labeled rasterizes an Arabic name)
      }
      const first = entry.components[0]?.row;
      const discAmount = gross - entry.line_total;
      if (first?.discount_value && discAmount > 0.0049) {
        const disc = first.discount_type === 'percentage'
          ? `-${discountText({ type: 'percentage', value: Number(first.discount_value) })}`
          : `-${discountText({ type: 'fixed', value: discAmount })}`;
        p.text(`  ${labels.discount}: ${disc}`).feed(1);
      }
      continue;
    }
    const item = entry.row;
    let name = item.name || item.product_name || 'Item';
    // quantity/price are stored per base piece; a unit-of-measure line prints its own unit
    // ("Water 0.5L - Carton x24", qty in cartons). The line total is the same either way.
    const unitPrice = item.price ?? item.unit_price ?? 0;
    const lineTotal = (unitPrice * item.quantity).toFixed(2);
    let qty = item.quantity;
    if (item.uom_id && item.uom_name) {
      name = `${name} - ${item.uom_name} x${item.uom_factor}`;
      qty = item.uom_qty ?? item.quantity / (item.uom_factor || 1);
    }
    p.itemLine(name, qty, lineTotal);
    if (item.promo_buy) p.text(`  ${labels.promo.replace('{buy}', fmtQty(item.promo_buy)).replace('{free}', fmtQty(item.promo_free || 0))}`).feed(1);
    if (item.discount && item.discount.value > 0) {
      const disc = `-${discountText(item.discount)}`;
      p.text(`  ${labels.discount}: ${disc}`).feed(1);
    }
  }

  p.hr();
  p.bold(true);
  p.kv(labels.total, `$${Number(tx.total_amount || 0).toFixed(2)}`);
  p.bold(false);

  // Local-currency total for sale/refund receipts, at the rate frozen on the sale when we have it.
  const isSaleOrRefund = (tx.type ?? 'sale') === 'sale' || tx.type === 'refund';
  if (isSaleOrRefund && opts.localCurrency) {
    const rate = Number(tx.local_rate) > 0 ? Number(tx.local_rate) : Number(opts.localCurrency.rate);
    if (rate > 0) {
      const code = tx.local_rate && tx.local_currency ? tx.local_currency : opts.localCurrency.code;
      const symbol = opts.currencySymbols?.[code]
        || (opts.localCurrency.code === code && opts.localCurrency.symbol) || code;
      const local = Math.round(Number(tx.total_amount || 0) * rate).toLocaleString('en-US');
      p.kv(`${labels.totalLocal} ${symbol}`, local);
    }
  }

  if (tx.discount && tx.discount.value > 0) {
    p.kv(labels.discount, discountText(tx.discount));
  }

  if (opts.showPayments !== false && Array.isArray(tx.payments) && tx.payments.length > 0) {
    p.hr();
    for (const pay of tx.payments) {
      p.kv(paymentMethodLabel(language, pay.method), `${Number(pay.amount).toFixed(2)} ${pay.currency}`);
    }
  }

  // Previous / this / new balance, for a non-Walk-in customer/supplier with a known balance.
  if (opts.showBalance !== false && tx.stakeholder_name && tx.stakeholder_name !== 'Walk-in Customer' && tx.stakeholder_balance != null && tx.balance_effect != null) {
    p.hr();
    const newBalance = tx.stakeholder_balance;
    const prevBalance = newBalance - tx.balance_effect;
    p.kv(labels.previousBalance, formatBalance(prevBalance, language));
    p.kv(labels.thisInvoice, formatBalance(tx.balance_effect, language));
    p.kv(labels.newBalance, formatBalance(newBalance, language));
  }

  p.feed(1).align('center');
  // Feed well past the printer's print-head-to-cutter gap before cutting — too little feed
  // here (previously 3 lines) let the cutter fire before this footer line had fully cleared
  // it, so the footer ended up attached to the top of the *next* receipt instead of the
  // bottom of this one. This also keeps short (few-item) receipts from feeling cut-off short.
  p.text(opts.receiptFooter || labels.footerDefault).feed(6);

  if (opts.openDrawer) {
    p.openDrawer(0);
  }

  p.cut();

  return p.toBuffer();
}

export function buildTestPrintBuffer(opts: { storeName?: string; printerName: string; connection: string; paperWidth?: number }): Buffer {
  const width = paperWidthToColumns(opts.paperWidth);
  const p = new EscPos(width);

  p.init();
  p.feed(2);
  p.align('center').bold(true);
  p.text(opts.storeName || 'Unnamed Business').feed(1);
  p.bold(false);
  p.text('--- TEST PRINT ---').feed(1);
  p.text(new Date().toLocaleString()).feed(1);
  p.hr();
  p.align('left');
  p.text(`Printer: ${opts.printerName}`).feed(1);
  p.text(`Connection: ${opts.connection}`).feed(1);
  p.text(`Paper width: ${opts.paperWidth || 80}mm (${width} cols)`).feed(6);
  p.cut();

  return p.toBuffer();
}

// Arabic code page numbers (ESC t n) differ between printer brands and firmware, so this prints
// one sample line per likely table and encoding. The cashier picks the line that reads correctly
// (joined letters, right to left) and enters its number and encoding in the printer settings.
export const ARABIC_TEST_CODEPAGES = [22, 27, 28, 32, 37, 40, 41, 50, 63, 64, 92];
const ARABIC_SAMPLE = 'مرحبا بكم - شارع الحمرا 12';

export function buildArabicTestBuffer(opts: { paperWidth?: number; codepages?: number[] }): Buffer {
  const p = new EscPos(paperWidthToColumns(opts.paperWidth));
  p.init().feed(1).align('center').bold(true).text('ARABIC CODE PAGE TEST').feed(1).bold(false);
  p.text('Pick the line that reads correctly,').feed(1);
  p.text('then enter its number and encoding').feed(1);
  p.text('in Settings > Printers > Arabic.').feed(1);
  p.hr().align('left');
  p.text('Reference (image):').feed(1);
  p.text(ARABIC_SAMPLE).feed(1);
  p.hr();
  for (const n of opts.codepages ?? ARABIC_TEST_CODEPAGES) {
    for (const encoding of ['cp864', 'cp1256'] as ArabicEncoding[]) {
      const bytes = encodeArabicLine(ARABIC_SAMPLE, encoding);
      if (!bytes) continue;
      p.text(`${String(n).padStart(3)} ${encoding === 'cp864' ? '864 ' : '1256'}: `);
      p.raw(Buffer.from([0x1B, 0x74, n & 0xFF])).raw(bytes).raw(Buffer.from([0x1B, 0x74, 0]));
      p.feed(1);
    }
  }
  p.feed(6).cut();
  return p.toBuffer();
}
