// The online monitor's cloud calls (supabase/migrations/2026-12-30a/b). The browser holds the BUSINESS session;
// who is working is the token monitor_login gave after the PIN. The server checks that token, the user and the
// role on every call, so nothing here is a security boundary.
import { supabase } from './supabase';
import type { ProductPromo } from './promotions';

export interface MonitorUser { id: string; name: string; role: string }
export interface MonitorUnit {
  id: string; name: string; factor: number; barcode: string | null; price: number;
  price_wholesale: number | null; price_super_wholesale: number | null;
}
export interface MonitorProduct {
  id: string; name: string; barcode: string | null; barcodes: string[]; category: string | null; unit: string;
  price: number; price_wholesale: number | null; price_super_wholesale: number | null;
  package_price: number | null; units_per_package: number | null;
  stock: number | null; track: number; is_bundle: number; units: MonitorUnit[];
  /** Promotions that apply here (none from a cloud without them). uom_id is the unit's id. */
  promos?: ProductPromo<string>[];
}
export interface MonitorCustomer { id: string; name: string; phone: string | null; price_level: string | null; local_rate: number | null; discount_percent: number | null }
export interface MonitorCurrency { code: string; symbol: string; rate: number }
export interface MonitorSetup {
  user: MonitorUser; permissions: string[]; customers: MonitorCustomer[]; suppliers: { id: string; name: string }[];
  currencies: MonitorCurrency[]; price_levels: boolean; default_price_level: string | null;
}
export interface MonitorContext { staff: boolean; tenant: any; users: MonitorUser[] }
export interface ScanRow {
  id: string; status: 'uploaded' | 'reading' | 'read' | 'failed' | 'sent' | 'done' | 'discarded'; revision: number;
  user_name: string | null; error: string | null; created_at: string; supplier: string | null; total: number | null; currency: string | null; lines: number;
}

/** `code`: monitor_signin (sign in again), monitor_denied (role), not_ready (cloud not updated), network. */
export class MonitorError extends Error {
  constructor(public code: string, message = code) { super(message); this.name = 'MonitorError'; }
}

async function rpc<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
  let result: { data: any; error: any };
  try { result = await supabase.rpc(fn, args); } catch (e: any) { throw new MonitorError('network', e?.message); }
  const { data, error } = result;
  if (!error) return data as T;
  const known = /monitor_signin|monitor_denied/.exec(error.message || '')?.[0];
  if (known) throw new MonitorError(known);
  if (error.code === 'PGRST202' || error.code === '42883') throw new MonitorError('not_ready', error.message);
  throw new MonitorError(error.code ? 'failed' : 'network', error.message);
}

export const monitorApi = {
  context: () => rpc<MonitorContext | { error: string }>('monitor_context'),
  login: (user: string, pin: string) =>
    rpc<{ token?: string; user?: MonitorUser; permissions?: string[]; error?: string; left?: number; until?: string }>('monitor_login', { p_user: user, p_pin: pin }),
  logout: (token: string) => rpc<void>('monitor_logout', { p_token: token }),
  setup: (token: string) => rpc<MonitorSetup>('monitor_setup', { p_token: token }),
  /** The whole catalogue, page by page: a single answer of the plain API stops at 1000 products. */
  async catalog(token: string, onPage?: (rows: MonitorProduct[]) => void): Promise<MonitorProduct[]> {
    const all: MonitorProduct[] = [];
    for (let after: string | null = null; ;) {
      const page: { rows: MonitorProduct[]; next: string | null } = await rpc('monitor_catalog', { p_token: token, p_after: after });
      all.push(...page.rows);
      onPage?.([...all]);
      if (!page.next) return all;
      after = page.next;
    }
  },
  sale: (token: string, sale: unknown) =>
    rpc<{ id?: string; total?: number; number?: number; error?: string; name?: string; available?: number; line?: number; limit?: number }>('monitor_sale', { p_token: token, p_sale: sale }),
  live: (token: string, from: Date, to: Date) => rpc<any>('monitor_live', { p_token: token, p_from: from.toISOString(), p_to: to.toISOString() }),
  scans: (token: string) => rpc<{ reader: string | null; register: string | null; scans: ScanRow[] }>('monitor_scans', { p_token: token }),
  scan: (token: string, id: string, image: boolean) => rpc<any>('monitor_scan', { p_token: token, p_id: id, p_image: image }),
  scanAdd: (token: string, mediaType: string, image: string) => rpc<ScanRow & { error?: string }>('monitor_scan_add', { p_token: token, p_media_type: mediaType, p_image: image }),
  scanSave: (token: string, id: string, revision: number, review: unknown, send: boolean) =>
    rpc<ScanRow & { error?: string; line?: number }>('monitor_scan_save', { p_token: token, p_id: id, p_revision: revision, p_review: review, p_send: send }),
  scanDiscard: (token: string, id: string) => rpc<{ done: boolean }>('monitor_scan_discard', { p_token: token, p_id: id }),
};

// Kept for this browser tab only: a reload keeps the user signed in, closing the tab signs them out.
const KEY = 'omnipos_monitor_token';
export const savedToken = (): string | null => { try { return sessionStorage.getItem(KEY); } catch { return null; } };
export const saveToken = (token: string | null) => {
  try { if (token) sessionStorage.setItem(KEY, token); else sessionStorage.removeItem(KEY); } catch { /* private mode */ }
};
