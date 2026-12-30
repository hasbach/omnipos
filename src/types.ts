import type { Deal, ProductPromo } from './lib/promotions';

export interface Currency {
  id?: number;
  code: string;
  symbol: string;
  rate: number;
  is_default: number;
}

export interface Printer {
  id?: number;
  name: string;
  type: 'receipt' | 'kitchen' | 'bar';
  connection: 'usb' | 'network' | 'bluetooth';
  address: string; // IP for network, device path for USB/BT
  is_default: number; // 1 = default for that type
  paper_width: number; // mm: 58 or 80
  enabled: number; // 1 = active
}

export type PriceLevel = 'retail' | 'wholesale' | 'super_wholesale';

export interface ProductUnit {
  id: number;
  product_id?: number;
  name: string;
  factor: number; // base pieces in one unit (> 1)
  barcode?: string | null;
  price: number; // retail price of ONE unit, USD
  price_lbp?: number | null;
  price_wholesale?: number | null;
  price_wholesale_lbp?: number | null;
  price_super_wholesale?: number | null;
  price_super_wholesale_lbp?: number | null;
  sort_order?: number;
}

export interface Product {
  id: number;
  barcode: string;
  barcodes?: string[];
  name: string;
  price: number; // Unit Price USD
  price_lbp?: number; // Unit Price LBP
  package_price?: number; // Bulk Price USD
  package_price_lbp?: number; // Bulk Price LBP
  cost?: number; // Cost Price USD
  cost_lbp?: number; // Cost Price LBP
  units_per_package?: number;
  price_wholesale?: number; // Wholesale unit price USD (0/null = not set)
  price_wholesale_lbp?: number;
  price_super_wholesale?: number; // Super-wholesale unit price USD (0/null = not set)
  price_super_wholesale_lbp?: number;
  min_price?: number; // Optional floor price USD
  stock: number;
  reorder_point?: number;
  track_inventory?: number; // 1 = physical product (default), 0 = service/non-stock item
  category: string;
  currency: string;
  unit: string;
  units?: ProductUnit[]; // extra units of measure (packs, cartons...)
  active?: number; // 1 = active (default), 0 = disabled (can't be sold, hidden from the POS)
  /** Local URL of the product's photo (first online-store listing photo), when it has one. */
  image_url?: string;
  /** 1 = a bundle: sells as the products in bundle_items (its own stock never moves). */
  is_bundle?: number;
  bundle_items?: BundleItem[];
  /** Sold by the box: what one contains, for customers who sell by the piece. */
  content_qty?: number | null;
  content_unit?: string | null;
  content_barcode?: string | null;
  /** 1 = added by a supplier order; nobody has checked its price and details yet. */
  needs_review?: number | null;
  /** Promotions that apply to sales made here (GET /api/products). */
  promos?: ProductPromo[];
}

/** One product inside a bundle, with the component's current name/price/stock (GET /api/products). */
export interface BundleItem {
  id?: number;
  component_id: number;
  /** Base pieces of the component in ONE bundle. */
  quantity: number;
  name?: string | null;
  barcode?: string | null;
  price?: number | null;
  price_lbp?: number | null;
  cost?: number | null;
  stock?: number | null;
  track_inventory?: number | null;
  active?: number | null;
  unit?: string | null;
}

export interface Stakeholder {
  id: number;
  name: string;
  type: 'customer' | 'supplier';
  email?: string;
  phone?: string;
  address?: string;
  balance: number;
  price_level?: PriceLevel;
  credit_limit?: number; // NULL/0 = unlimited
  /** Party-specific local-currency rate (LL per $1); null/undefined = use the global rate. */
  local_rate?: number | null;
  /** Loyalty: standing discount percent applied to the whole sale when this customer is picked. */
  discount_percent?: number | null;
}

export interface Discount {
  type: 'percentage' | 'fixed';
  /** Percent, or a fixed amount in USD (the accounting base; kept unrounded when entered in the local currency). */
  value: number;
  /** Fixed discounts typed in the local currency: its code and the amount as typed (value = amount / rate). */
  currency?: string;
  amount?: number;
  /** Set by the customer's standing (loyalty) discount, so it is removed again when the customer changes. */
  auto?: boolean;
}

export interface CartItem extends Product {
  /** USD price per selected unit, including an online order quote. */
  unit_price?: number;
  /** `${productId}:${uomId ?? 'base'}` - identifies the cart line. */
  line_key: string;
  /** Selected unit of measure (null/undefined = base piece). */
  uom_id?: number | null;
  uom_name?: string | null;
  uom_factor?: number | null;
  /** Quantity in the line's unit (pieces for base lines). */
  quantity: number;
  discount?: Discount;
  /** Paid lines: how many free items to give when the cashier chose (0 = none); empty = what the promotion gives. */
  gift?: number | null;
  /** Lines of an online order: the promotion it was placed with, and the most free items it promised. */
  order_promo?: Deal & { most: number };
  /** A free line, worked out from the paid ones and never stored in the cart: price 0, given by this promotion. */
  promo?: boolean;
  promo_buy?: number;
  promo_free?: number;
}

export type PaymentMethod = 'cash' | 'card' | 'credit' | 'store_credit';

export interface Payment {
  amount: number;
  method: PaymentMethod;
  currency: string;
  exchange_rate: number;
}

export interface Transaction {
  id?: number;
  stakeholder_id: number;
  items: CartItem[];
  total_amount: number;
  currency: string;
  exchange_rate: number;
  payments: Payment[];
  discount?: Discount;
  created_at?: string;
  stakeholder_name?: string;
  price_level?: PriceLevel;
  notes?: string;
  reference?: string;
  edited_at?: string;
  edit_count?: number;
  archived?: boolean;
  /** The stakeholder's derived balance immediately before/after this transaction (null if none). */
  balance_before?: number | null;
  balance_after?: number | null;
  /** GET /api/transactions/:id only: current balance and this tx's effect on it. */
  stakeholder_balance?: number | null;
  balance_effect?: number | null;
}

/** Server error shape for POST/PUT /api/transactions and related endpoints. */
export interface ApiErrorBody {
  error: string;
  code?: string;
  field?: string;
  available?: number;
}

export interface TransactionItem {
  id?: number;
  transaction_id?: number;
  product_id: number;
  name?: string;
  quantity: number;
  unit_price: number;
  uom_id?: number | null;
  uom_name?: string | null;
  uom_factor?: number | null;
  uom_qty?: number | null;
  /** A free line of a promotion (price 0). */
  promo_buy?: number | null;
  promo_free?: number | null;
  display_qty?: number;
  display_unit_price?: number;
  unit_cost?: number; // USD cost snapshot at time of the line (COGS)
  discount?: Discount;
  /** Bundle snapshot: the component rows of one sold bundle share bundle_line. */
  bundle_id?: number | null;
  bundle_name?: string | null;
  bundle_qty?: number | null;
  bundle_line?: number | null;
}

export interface Tenant {
  id: number;
  name: string;
  email: string;
  local_license_type: 'year' | 'lifetime';
  local_license_expiry?: string;
  online_license_type: 'monthly' | 'lifetime';
  online_license_expiry?: string;
  current_version: string;
  global_id?: string;
  available_version: string;
  scheduled_update_at?: string;
  /** Cloud only: last time the tenants row was written (a register heartbeat, see src/lib/registerHealth.ts). */
  synced_at?: string | null;
}

export interface StoreConnection {
  id: string;
  name: string;
  url: string;
}

declare global {
  interface Window {
    electronAPI?: {
      // Window controls
      minimize: () => void;
      maximize: () => void;
      close: () => void;
      // Auto-updater
      checkForUpdates: () => Promise<any>;
      downloadUpdate: () => Promise<any>;
      installUpdate: () => void;
      onUpdateStatus: (callback: (data: {
        event: 'checking' | 'available' | 'not-available' | 'none-published' | 'progress' | 'downloaded' | 'error';
        version?: string;
        releaseDate?: string;
        percent?: number;
        transferred?: number;
        total?: number;
        bytesPerSecond?: number;
        message?: string;
      }) => void) => (() => void);
      // Silent printing (no OS print dialog) — see electron-main.js's 'print:silent-html' handler.
      printSilent: (html: string) => Promise<{ success: boolean; error: string | null }>;
      // Statement printing — see electron-main.js's 'print:html' / 'print:pdf' handlers.
      printHtml?: (html: string) => Promise<{ success: boolean; error: string | null }>;
      savePdf?: (html: string, fileName: string) => Promise<{ success: boolean; error: string | null; path?: string }>;
      // Second window for another store — see electron-main.js "STORE CONNECTIONS".
      connections?: {
        list: () => Promise<{ ok: boolean; connections?: StoreConnection[]; error?: string }>;
        add: (conn: { name: string; url: string }) => Promise<{ ok: boolean; connection?: StoreConnection; error?: string }>;
        remove: (id: string) => Promise<{ ok: boolean; error?: string }>;
        open: (id: string) => Promise<{ ok: boolean; error?: string }>;
        scan: () => Promise<{ ok: boolean; servers?: string[]; error?: string }>;
        resetConnectionMode: (labels?: { title?: string; message?: string; confirm?: string; cancel?: string }) => Promise<{ ok: boolean; cancelled?: boolean; error?: string }>;
      };
    };
    electronSetup?: {
      scanNetwork: () => Promise<string[]>;
      saveConfig: (config: any) => Promise<any>;
      close: () => void;
    };
  }
}

export const cartLineKey = (productId: number, uomId?: number | null): string => `${productId}:${uomId ?? 'base'}`;
