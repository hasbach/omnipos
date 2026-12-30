// Roles & permissions — docs/plans/2026-09-29-roles-cashflow-ui-connections.md (workstream A).
//
// Model
//  - The server session knows the TENANT (business login) and, once a cashier signs in with a PIN on
//    the POS lock screen, the USER (`req.session.userId`, set by /api/auth/verify-pin, cleared by
//    /api/auth/lock). Restrictions only apply while a session user exists — the business owner
//    signed in with the password (no PIN), the test suite and legacy clients keep full access.
//  - role -> permissions lives in the tenant `settings` row `role_permissions` (JSON {role: string[]}).
//    The `admin` role ALWAYS has every permission and cannot be edited. Roles absent from the stored
//    map fall back to DEFAULT_ROLE_PERMISSIONS.
//  - Enforcement is ONE middleware (permissionMiddleware) that matches `METHOD path` against ROUTE_RULES
//    below and answers 403 PERMISSION_DENIED. Individual route handlers are never touched; routes with
//    no rule pass. Reads the POS itself needs stay open to every signed-in user.
//
// The catalogue / defaults are mirrored on the client in src/lib/permissions.ts — keep them in sync.
import { orderPricedItems } from './orderSale.js';
import { db, logAction } from './db.js';
import { ValidationError, validationErrorBody } from './errors.js';

export const PERMISSION_GROUPS: { area: string; keys: string[] }[] = [
  { area: 'assistant', keys: ['assistant.use'] },
  { area: 'dashboard', keys: ['dashboard.overview'] },
  { area: 'sales', keys: ['invoices.view', 'invoices.edit', 'invoices.delete', 'invoices.refund', 'daily_sales.view', 'live_monitor.view'] },
  { area: 'inventory', keys: ['products.view', 'products.edit', 'stock.view', 'stock.adjust'] },
  { area: 'purchasing', keys: ['purchases.view', 'purchases.edit', 'purchases.scan', 'parties.view', 'parties.edit'] },
  { area: 'finance', keys: ['cash_flow.view', 'cash_flow.add', 'cash_flow.edit', 'settlement.cash_out', 'settlement.close', 'settlement.view', 'settlement.correct', 'reports.view'] },
  { area: 'admin', keys: ['users.manage', 'logs.view', 'import.run', 'settings.manage', 'data.reset'] },
  { area: 'pos', keys: ['pos.discount', 'pos.price_override', 'pos.refund', 'pos.open_dashboard'] },
  { area: 'commerce', keys: ['store.view', 'store.manage', 'store.publish'] },
  { area: 'orders', keys: ['orders.view', 'orders.manage'] },
  { area: 'or', keys: ['or.view', 'or.manage', 'or.owner_draw', 'or.po_lock', 'or.cycle_count'] },
];

// Online-store keys (specs/001-commerce-domain-foundation): admin only until granted, so upgrading never
// widens what an existing role can do.
const COMMERCE_PERMISSIONS = ['store.view', 'store.manage', 'store.publish'];
const OR_ADMIN_ONLY = ['or.manage', 'or.owner_draw'];

export const ALL_PERMISSIONS: string[] = PERMISSION_GROUPS.flatMap((g) => g.keys);
const PERMISSION_SET = new Set(ALL_PERMISSIONS);

/** Roles the matrix can edit (admin is fixed: always everything). */
export const EDITABLE_ROLES = ['manager', 'accountant', 'staff', 'cashier'] as const;
export const ROLES = ['admin', ...EDITABLE_ROLES] as const;

export const DEFAULT_ROLE_PERMISSIONS: Record<string, string[]> = {
  admin: [...ALL_PERMISSIONS],
  // Live Monitor is admin + accountant only by default (owner's request).
  manager: ALL_PERMISSIONS.filter((k) => !['users.manage', 'settings.manage', 'data.reset', 'live_monitor.view', ...COMMERCE_PERMISSIONS, ...OR_ADMIN_ONLY].includes(k)),
  accountant: [
    'dashboard.overview', 'invoices.view', 'daily_sales.view', 'live_monitor.view', 'purchases.view', 'parties.view',
    'cash_flow.view', 'cash_flow.add', 'cash_flow.edit',
    'settlement.cash_out', 'settlement.close', 'settlement.view', 'settlement.correct',
    'reports.view', 'logs.view', 'pos.open_dashboard', 'orders.view', 'or.view',
  ],
  staff: [
    'dashboard.overview', 'invoices.view', 'daily_sales.view', 'products.view', 'stock.view', 'parties.view',
    'pos.discount', 'pos.refund', 'pos.open_dashboard', 'orders.view', 'or.cycle_count', 'purchases.scan',
  ],
  cashier: ['daily_sales.view', 'pos.refund', 'pos.open_dashboard', 'orders.view', 'or.cycle_count', 'purchases.scan'],
};

// ---- storage -------------------------------------------------------------------------------------

const ROLE_PERMISSIONS_VERSION = 6;

// Upsert, not INSERT OR REPLACE: the row keeps its global_id, so the cloud (which now also reads these two for
// the online monitor) holds one row per key instead of a trail of old ones.
function saveSetting(tenantId: number | string, key: string, value: string) {
  db.prepare('INSERT INTO settings (tenant_id, key, value) VALUES (?, ?, ?) ON CONFLICT(tenant_id, key) DO UPDATE SET value = excluded.value').run(tenantId, key, value);
}

/**
 * v6 adds invoice scanning on the online monitor (mirrored in the cloud: _monitor_permissions,
 * supabase/migrations/2026-12-30a_monitor_staff.sql). v5 adds shop assistant defaults. v4 adds OmniPulse OR defaults. v3 adds per-role order defaults. v2 grants settlement history to roles that could already close or
 * correct a day. Grant each once, then stamp the version. Idempotent and
 * lazy — runs the first time a tenant's stored map is read. Tenants without a stored map use the
 * defaults (which already include the new key) and are stamped without a rewrite.
 */
function migrateStoredMap(tenantId: number | string, map: Record<string, string[]> | null): Record<string, string[]> | null {
  const ver = db.prepare("SELECT value FROM settings WHERE tenant_id = ? AND key = 'role_permissions_version'").get(tenantId) as any;
  if (Number(ver?.value) >= ROLE_PERMISSIONS_VERSION) return map;
  let out = map;
  if (map) {
    out = { ...map };
    for (const [role, list] of Object.entries(map)) {
      if (Number(ver?.value || 0) < 2 && Array.isArray(list) && (list.includes('settlement.close') || list.includes('settlement.correct')) && !list.includes('settlement.view')) {
        out[role] = [...list, 'settlement.view'];
      }
    }
    // Each version's new defaults are granted ONCE (only when upgrading past that version), so later
    // role edits that remove them stick: v3 = order keys, v4 = OmniPulse OR keys.
    const from = Number(ver?.value || 0);
    const grantOnce = (sinceVersion: number, prefix: string) => {
      if (from >= sinceVersion) return;
      for (const [role, list] of Object.entries(out!)) {
        if (!Array.isArray(list)) continue;
        const defaults = (DEFAULT_ROLE_PERMISSIONS[role] || []).filter((key) => key.startsWith(prefix));
        out![role] = Array.from(new Set([...list, ...defaults]));
      }
    };
    grantOnce(3, 'orders.');
    grantOnce(4, 'or.');
    grantOnce(5, 'assistant.');
    grantOnce(6, 'purchases.scan');
    saveSetting(tenantId, 'role_permissions', JSON.stringify(out));
  }
  saveSetting(tenantId, 'role_permissions_version', String(ROLE_PERMISSIONS_VERSION));
  return out;
}

function readStoredMap(tenantId: number | string): Record<string, string[]> | null {
  const row = db.prepare("SELECT value FROM settings WHERE tenant_id = ? AND key = 'role_permissions'").get(tenantId) as any;
  let parsed: Record<string, string[]> | null = null;
  if (row?.value) {
    try {
      const p = JSON.parse(row.value);
      if (p && typeof p === 'object' && !Array.isArray(p)) parsed = p;
    } catch {
      parsed = null;
    }
  }
  return migrateStoredMap(tenantId, parsed);
}

function cleanList(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return Array.from(new Set(list.filter((k): k is string => typeof k === 'string' && PERMISSION_SET.has(k))));
}

/** Effective permissions of a role for a tenant (admin: everything, always). */
export function permissionsForRole(tenantId: number | string, role: string): string[] {
  if (role === 'admin') return [...ALL_PERMISSIONS];
  const stored = readStoredMap(tenantId);
  if (stored && Object.prototype.hasOwnProperty.call(stored, role)) return cleanList(stored[role]);
  return [...(DEFAULT_ROLE_PERMISSIONS[role] || [])];
}

/** Effective role -> permissions map for every known role. */
export function effectiveRoleMap(tenantId: number | string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const role of ROLES) out[role] = permissionsForRole(tenantId, role);
  return out;
}

// ---- route table ---------------------------------------------------------------------------------

/** A rule resolves to: null (open), one permission, a list where ANY one is enough, or { allOf } — every entry must pass. */
type Need = string | string[] | { allOf: Need[] } | null;
interface RouteRule {
  method: string;
  pattern: string; // `:param` matches one segment, trailing `*` matches the rest
  need: Need | ((req: any) => Need);
}

const OVERVIEW_OR_REPORTS = ['reports.view', 'dashboard.overview'];
// The end-of-day screen (register summary) is needed by both the cash-out and the close steps.
const SETTLEMENT_ANY = ['settlement.close', 'settlement.cash_out', 'settlement.correct'];

/** Type of the transaction a `/api/transactions/:id` request targets (archived ones fall back to the invoice rights). */
function txType(req: any): string | null {
  const tenantId = req.session?.tenantId;
  const id = Number(String(req.path).split('/')[3]);
  if (!tenantId || !Number.isFinite(id)) return null;
  const row = db.prepare('SELECT type FROM transactions WHERE id = ? AND tenant_id = ?').get(id, tenantId) as any;
  return row?.type ?? null;
}

/** True when `percent` is exactly the standing (loyalty) discount stored on this tenant's customer. */
function isCustomerStandingDiscount(tenantId: number, stakeholderId: unknown, percent: number): boolean {
  const id = Number(stakeholderId);
  if (!tenantId || !Number.isFinite(id) || !(percent > 0)) return false;
  const row = db.prepare("SELECT discount_percent FROM stakeholders WHERE id = ? AND tenant_id = ? AND type = 'customer' AND deleted_at IS NULL").get(id, tenantId) as any;
  const own = Number(row?.discount_percent);
  return own > 0 && Math.abs(own - percent) < 1e-9;
}

// FIRST match wins — keep specific paths above their `:param` siblings.
export const ROUTE_RULES: RouteRule[] = [
  { method: 'POST', pattern: '/api/assistant/ask', need: 'assistant.use' },
  // --- OmniPulse OR (paid add-on module) ---
  { method: 'GET', pattern: '/api/or/owner-summary', need: 'or.manage' },
  { method: 'GET', pattern: '/api/or/owner-summary-settings', need: 'or.manage' },
  { method: 'PUT', pattern: '/api/or/owner-summary-settings', need: 'or.manage' },
  { method: 'GET', pattern: '/api/or/forecast-accuracy', need: 'or.view' },
  { method: 'PUT', pattern: '/api/or/forecast-config', need: 'or.manage' },
  { method: 'GET', pattern: '/api/or/cashier-risk', need: 'or.manage' },
  { method: 'GET', pattern: '/api/or/cash-forecast', need: 'or.view' },
  { method: 'GET', pattern: '/api/or/suppliers/scorecard', need: 'or.view' },
  { method: 'GET', pattern: '/api/or/suppliers/:id/scorecard', need: 'or.view' },
  { method: 'GET', pattern: '/api/or/status', need: null },
  { method: 'GET', pattern: '/api/or/margins', need: 'or.view' },
  { method: 'GET', pattern: '/api/or/price-suggestions', need: 'or.view' },
  { method: 'GET', pattern: '/api/or/bundle-ideas', need: 'or.view' },
  { method: 'GET', pattern: '/api/or/cycle-counts', need: ['or.cycle_count', 'or.view'] },
  { method: 'GET', pattern: '/api/or/cycle-counts/*', need: ['or.cycle_count', 'or.view'] },
  { method: 'POST', pattern: '/api/or/cycle-counts/:id/submit', need: ['or.cycle_count', 'or.manage'] },
  { method: 'POST', pattern: '/api/or/cycle-counts/:id/approve', need: 'or.manage' },
  { method: 'POST', pattern: '/api/or/cycle-counts/generate', need: ['or.cycle_count', 'or.manage'] },
  { method: 'POST', pattern: '/api/or/anomalies', need: null }, // POS quick button ("Mark Shelf Empty")
  { method: 'POST', pattern: '/api/or/owner-draws', need: 'or.owner_draw' },
  { method: 'GET', pattern: '/api/or/owner-draws', need: ['or.owner_draw', 'or.view'] },
  { method: 'POST', pattern: '/api/or/po-commitments', need: 'or.po_lock' },
  { method: 'POST', pattern: '/api/or/po-commitments/*', need: 'or.po_lock' },
  { method: 'PUT', pattern: '/api/or/po-commitments/*', need: 'or.po_lock' },
  { method: 'DELETE', pattern: '/api/or/po-commitments/*', need: 'or.po_lock' },
  { method: 'GET', pattern: '/api/or/*', need: 'or.view' },
  { method: 'POST', pattern: '/api/or/*', need: 'or.manage' },
  { method: 'PUT', pattern: '/api/or/*', need: 'or.manage' },
  { method: 'DELETE', pattern: '/api/or/*', need: 'or.manage' },

  { method: 'GET', pattern: '/api/orders', need: 'orders.view' },
  { method: 'GET', pattern: '/api/orders/*', need: 'orders.view' },
  { method: 'POST', pattern: '/api/orders/:id/*', need: 'orders.manage' },
  // --- roles matrix itself ---
  { method: 'GET', pattern: '/api/permissions', need: 'settings.manage' },
  { method: 'POST', pattern: '/api/permissions', need: 'settings.manage' },

  // --- invoices / transactions (recent, :id and :id/refundable stay open: the POS history uses them) ---
  { method: 'GET', pattern: '/api/transactions/:id/edits', need: 'invoices.view' },
  // A purchase invoice can also be edited / deleted with purchases.edit (the Purchases page has no separate rights).
  { method: 'PUT', pattern: '/api/transactions/:id', need: (req) => (txType(req) === 'purchase' ? ['invoices.edit', 'purchases.edit'] : 'invoices.edit') },
  { method: 'DELETE', pattern: '/api/transactions/:id', need: (req) => (txType(req) === 'purchase' ? ['invoices.delete', 'purchases.edit'] : 'invoices.delete') },
  {
    method: 'POST',
    pattern: '/api/transactions',
    need: (req) => {
      const body = req.body || {};
      const type = body.type || 'sale';
      if (type === 'refund') return ['pos.refund', 'invoices.refund'];
      if (type === 'purchase') return 'purchases.edit';
      // The customer's own standing (loyalty) discount is set by the owner on the customer, so a
      // cashier needs no discount right to apply exactly that percentage to the whole sale.
      const globalIsLoyalty = Number(body.discount?.value) > 0 && body.discount?.type === 'percentage'
        && isCustomerStandingDiscount(req.session.tenantId, body.stakeholder_id, Number(body.discount.value));
      const hasDiscount = (Number(body.discount?.value) > 0 && !globalIsLoyalty) ||
        (Array.isArray(body.items) && body.items.some((it: any) => Number(it?.discount?.value) > 0));
      if (type === 'sale') {
        // The back-office invoice editor (source 'backoffice') is invoice editing, whatever the lines hold.
        if (body.source === 'backoffice') return typeof body.order_global_id === 'string' ? { allOf: ['invoices.edit', 'orders.view'] } : 'invoices.edit';
        // The POS only puts a finite `unit_price` on a cart line when the cashier overrode it. A free line of a
        // promotion (promo: true) isn't an override: the sale itself accepts it at price 0 or refuses it.
        const orderPrices = typeof body.order_global_id === 'string'
          ? orderPricedItems(req.session.tenantId, body.order_global_id, body.items) : new Map();
        const overridesPrice = Array.isArray(body.items) &&
          body.items.some((it: any, index: number) => !orderPrices.has(index) && it && it.promo !== true && it.unit_price != null && Number.isFinite(Number(it.unit_price)));
        const needs: Need[] = [];
        if (typeof body.order_global_id === 'string') needs.push('orders.view');
        if (overridesPrice) needs.push('pos.price_override');
        if (hasDiscount) needs.push(['pos.discount', 'invoices.edit']);
        if (needs.length === 1) return needs[0];
        if (needs.length > 1) return { allOf: needs }; // both an override and a discount: needs both
      }
      return null; // a plain sale is what the POS does all day
    },
  },

  // --- reports ---
  { method: 'GET', pattern: '/api/reports/daily-sales', need: null }, // POS history + live monitor feed
  { method: 'GET', pattern: '/api/reports/daily-sales-by-payment', need: ['daily_sales.view', 'reports.view'] },
  { method: 'GET', pattern: '/api/reports/daily-sales-by-customer', need: ['daily_sales.view', 'reports.view'] },
  { method: 'GET', pattern: '/api/reports/daily-sales-by-category', need: ['daily_sales.view', 'reports.view'] },
  { method: 'GET', pattern: '/api/reports/sales', need: 'reports.view' },
  { method: 'GET', pattern: '/api/reports/inventory-health', need: 'reports.view' },
  { method: 'GET', pattern: '/api/reports/profit', need: 'reports.view' },
  { method: 'GET', pattern: '/api/reports/summary', need: OVERVIEW_OR_REPORTS },
  { method: 'GET', pattern: '/api/reports/sales-trend', need: OVERVIEW_OR_REPORTS },
  { method: 'GET', pattern: '/api/reports/by-product', need: OVERVIEW_OR_REPORTS },
  { method: 'GET', pattern: '/api/reports/low-stock', need: [...OVERVIEW_OR_REPORTS, 'stock.view'] },
  { method: 'GET', pattern: '/api/reports/inventory-valuation', need: ['reports.view', 'stock.view'] },
  { method: 'GET', pattern: '/api/reports/aging', need: [...OVERVIEW_OR_REPORTS, 'parties.view'] },
  { method: 'GET', pattern: '/api/reports/unpaid-sales', need: ['reports.view', 'parties.view'] },
  { method: 'GET', pattern: '/api/reports/unpaid-purchases', need: ['reports.view', 'purchases.view'] },
  { method: 'GET', pattern: '/api/reports/customer-statement/:id', need: ['reports.view', 'parties.view'] },
  { method: 'GET', pattern: '/api/reports/statement/:id', need: ['reports.view', 'parties.view'] },
  { method: 'GET', pattern: '/api/reports/statement/:id/html', need: ['reports.view', 'parties.view'] },
  { method: 'POST', pattern: '/api/print/statement', need: ['reports.view', 'parties.view'] },
  { method: 'POST', pattern: '/api/print/xreport', need: [...SETTLEMENT_ANY, 'settlement.view'] },
  { method: 'GET', pattern: '/api/stakeholders/:id/balance-log', need: ['reports.view', 'parties.view'] },
  // Closed-day history is its own permission: neither reports.view nor cash-out / close grants it.
  { method: 'GET', pattern: '/api/reports/daily', need: 'settlement.view' },
  { method: 'GET', pattern: '/api/reports/yearly', need: 'settlement.view' },
  { method: 'POST', pattern: '/api/reports/daily', need: 'settlement.close' }, // legacy one-shot close; Cash Out uses /api/tenant/cashout
  { method: 'POST', pattern: '/api/reports/yearly', need: 'settlement.close' },
  { method: 'GET', pattern: '/api/reports/*', need: 'reports.view' },
  { method: 'POST', pattern: '/api/reports/*', need: 'reports.view' },

  // --- cash flow (workstream B adds analytics / edit / edits) ---
  // Custom categories: anyone who can use the register / cash in-out can READ them (pickers, labels);
  // defining them is a settings job. Above the `:id` rules so 'categories' is never taken for an id.
  { method: 'GET', pattern: '/api/cash-flow/categories', need: ['cash_flow.view', 'cash_flow.add', 'cash_flow.edit', 'settings.manage', ...SETTLEMENT_ANY] },
  { method: 'POST', pattern: '/api/cash-flow/categories', need: 'settings.manage' },
  { method: 'PUT', pattern: '/api/cash-flow/categories/:id', need: 'settings.manage' },
  { method: 'GET', pattern: '/api/cash-flow/analytics', need: 'cash_flow.view' },
  { method: 'GET', pattern: '/api/cash-flow/summary', need: ['cash_flow.view', ...SETTLEMENT_ANY] },
  { method: 'GET', pattern: '/api/cash-flow/:id/edits', need: 'cash_flow.view' },
  { method: 'GET', pattern: '/api/cash-flow', need: 'cash_flow.view' },
  { method: 'POST', pattern: '/api/cash-flow', need: 'cash_flow.add' },
  { method: 'PUT', pattern: '/api/cash-flow/:id', need: 'cash_flow.edit' },
  { method: 'DELETE', pattern: '/api/cash-flow/:id', need: 'cash_flow.edit' },
  { method: 'GET', pattern: '/api/cash-accounts', need: ['cash_flow.view', 'cash_flow.add', 'cash_flow.edit', 'purchases.view', 'purchases.edit', 'reports.view', 'settings.manage', ...SETTLEMENT_ANY] },
  { method: 'POST', pattern: '/api/cash-accounts', need: ['settings.manage', 'cash_flow.edit'] },
  { method: 'PUT', pattern: '/api/cash-accounts/:id', need: ['settings.manage', 'cash_flow.edit'] },
  { method: 'POST', pattern: '/api/cash-accounts/transfer', need: 'cash_flow.add' },
  { method: 'POST', pattern: '/api/balance-payment', need: ['cash_flow.add', 'parties.edit'] },

  // --- settlement / end of day ---
  { method: 'POST', pattern: '/api/tenant/settlement', need: 'settlement.close' },
  { method: 'POST', pattern: '/api/tenant/cashout', need: 'settlement.cash_out' },
  { method: 'GET', pattern: '/api/tenant/cashier-shifts', need: ['settlement.view', 'settlement.cash_out'] }, // the cash-out step lists today's shifts
  { method: 'POST', pattern: '/api/tenant/schedule-update', need: 'settings.manage' },
  { method: 'POST', pattern: '/api/tenant/install-update', need: 'settings.manage' },
  { method: 'GET', pattern: '/api/settlements/:reportId', need: 'settlement.view' },
  { method: 'POST', pattern: '/api/settlements/:reportId/corrections', need: 'settlement.correct' },

  // --- data reset / import ---
  { method: 'GET', pattern: '/api/tenant/reset/preview', need: 'data.reset' },
  { method: 'POST', pattern: '/api/tenant/reset', need: 'data.reset' },
  { method: 'POST', pattern: '/api/import/:entity', need: 'import.run' },

  // --- products (GET list / GET :query stay open for the POS) ---
  { method: 'GET', pattern: '/api/local-rate/stale-prices', need: 'products.edit' },
  { method: 'POST', pattern: '/api/local-rate/update-prices', need: 'products.edit' },
  { method: 'GET', pattern: '/api/products/export', need: 'products.view' },
  { method: 'POST', pattern: '/api/products/bulk-import', need: 'products.edit' },
  { method: 'POST', pattern: '/api/products/bulk-price', need: 'products.edit' },
  { method: 'POST', pattern: '/api/products', need: 'products.edit' },
  { method: 'PUT', pattern: '/api/products/:id', need: 'products.edit' },
  { method: 'DELETE', pattern: '/api/products/:id', need: 'products.edit' },

  // --- stock ---
  { method: 'POST', pattern: '/api/stock/adjust', need: 'stock.adjust' },
  { method: 'POST', pattern: '/api/stock/bulk-adjust', need: 'stock.adjust' },
  { method: 'GET', pattern: '/api/stock/adjustments', need: 'stock.view' },
  { method: 'GET', pattern: '/api/stock/movements/:productId', need: 'stock.view' },

  { method: 'GET', pattern: '/api/purchase-scan/key', need: 'settings.manage' },
  { method: 'POST', pattern: '/api/purchase-scan/key', need: 'settings.manage' },
  { method: 'POST', pattern: '/api/purchase-scan', need: 'purchases.edit' },
  { method: 'POST', pattern: '/api/purchase-scan/mappings', need: 'purchases.edit' },
  { method: 'GET', pattern: '/api/monitor-scans', need: 'purchases.edit' },
  { method: 'GET', pattern: '/api/monitor-scans/:id', need: 'purchases.edit' },
  { method: 'POST', pattern: '/api/monitor-scans/:id/done', need: 'purchases.edit' },
  // --- purchases ---
  { method:'GET', pattern:'/api/purchase-drafts', need:'purchases.edit' },
  { method:'GET', pattern:'/api/purchase-drafts/:id', need:'purchases.edit' },
  { method:'POST', pattern:'/api/purchase-drafts', need:'purchases.edit' },
  { method:'POST', pattern:'/api/purchase-drafts/:id/:action', need:'purchases.edit' },
  { method: 'GET', pattern: '/api/purchases', need: 'purchases.view' },
  { method: 'GET', pattern: '/api/purchases/:id', need: 'purchases.view' },
  { method: 'PUT', pattern: '/api/purchases/:id/receive', need: 'purchases.edit' },

  // --- customers & suppliers (POST/PUT/list/settle-balance stay open: the POS adds/edits customers and takes payments) ---
  { method: 'DELETE', pattern: '/api/stakeholders/:id', need: 'parties.edit' },

  // --- users, settings, currencies, printers, logs ---
  { method: 'POST', pattern: '/api/users', need: 'users.manage' },
  { method: 'PUT', pattern: '/api/users/:id/active', need: 'users.manage' },
  { method: 'PUT', pattern: '/api/users/:id', need: 'users.manage' },
  { method: 'DELETE', pattern: '/api/users/:id', need: 'users.manage' },
  {
    method: 'POST',
    pattern: '/api/settings',
    // Changing the UI language from the dashboard toolbar is harmless for everyone.
    need: (req) => {
      const keys = Object.keys(req.body || {});
      return keys.length > 0 && keys.every((k) => k === 'language') ? null : 'settings.manage';
    },
  },
  { method: 'POST', pattern: '/api/currencies', need: 'settings.manage' },
  { method: 'PUT', pattern: '/api/currencies/:id', need: 'settings.manage' },
  { method: 'DELETE', pattern: '/api/currencies/:id', need: 'settings.manage' },
  { method: 'GET', pattern: '/api/printers/scan', need: 'settings.manage' },
  { method: 'POST', pattern: '/api/printers', need: 'settings.manage' },
  { method: 'PUT', pattern: '/api/printers/:id', need: 'settings.manage' },
  { method: 'DELETE', pattern: '/api/printers/:id', need: 'settings.manage' },
  { method: 'POST', pattern: '/api/print/arabic-test', need: 'settings.manage' },
  { method: 'POST', pattern: '/api/print/test', need: 'settings.manage' },
  { method: 'GET', pattern: '/api/logs', need: 'logs.view' },
  { method: 'GET', pattern: '/api/monitor/summary', need: {allOf:['live_monitor.view','cash_flow.view','purchases.view']} },
  { method: 'GET', pattern: '/api/system/network-info', need: 'live_monitor.view' },
  // --- online store (specs/001-commerce-domain-foundation/contracts/backoffice-api.md) ---
  { method: 'GET', pattern: '/api/commerce/status', need: 'store.view' },
  { method: 'POST', pattern: '/api/commerce/connections', need: { allOf: ['store.manage', 'parties.view', 'parties.edit'] } },
  { method: 'POST', pattern: '/api/commerce/network', need: {
    allOf: ['store.manage','parties.view','parties.edit','orders.view']
  } },
  { method: 'POST', pattern: '/api/commerce/resale', need: (req) => ({
    allOf: ['store.manage','store.view','products.view','stock.view','orders.view','purchases.view',
      ...(req.body?.cmd==='view'?[]:['store.publish'])]
  }) },
  { method: 'POST', pattern: '/api/commerce/account', need: (req) => ({
    allOf: ['store.manage','parties.view','orders.view','invoices.view','purchases.view','cash_flow.view',
      ...(['list','alerts'].includes(req.body?.cmd) ? [] : ['cash_flow.add','parties.edit']),
      ...(req.body?.cmd==='post' ? ['invoices.edit','purchases.edit'] : [])]
  }) },
  { method: 'POST', pattern: '/api/commerce/draft', need: (req) => ({
    allOf: ['store.manage','parties.view','parties.edit','orders.view','orders.manage','purchases.edit',
      ...(req.body?.shipment ? ['stock.adjust','products.view'] : [])]
  }) },
  { method: 'POST', pattern: '/api/commerce/trade', need: (req) => ({
    allOf: ['store.manage', 'parties.view', 'parties.edit', 'orders.view',
      ...(['list','detail'].includes(req.body?.cmd) ? [] : ['orders.manage']),
      ...(['submit','repeat','receive'].includes(req.body?.cmd) ? ['purchases.edit'] : []),
      ...(['ship','receive'].includes(req.body?.cmd) ? ['stock.adjust','products.view'] : [])]
  }) },
  { method: 'POST', pattern: '/api/commerce/catalog', need: (req) => ({
    allOf: ['store.manage', 'parties.view', 'parties.edit',
      ...(req.body?.cmd === 'view' ? [] : ['store.publish']),
      ...(['price','reset'].includes(req.body?.cmd) ? ['products.edit'] : [])]
  }) },
  { method: 'POST', pattern: '/api/commerce/match', need: { allOf: ['store.manage','orders.view','orders.manage','purchases.edit','stock.adjust','products.view'] } },
  { method: 'GET', pattern: '/api/commerce/promotions', need: 'store.view' },
  { method: 'POST', pattern: '/api/commerce/promotions', need: 'store.publish' },
  { method: 'DELETE', pattern: '/api/commerce/promotions/:id', need: 'store.publish' },
  { method: 'PUT', pattern: '/api/commerce/status', need: 'store.manage' },
  { method: 'GET', pattern: '/api/commerce/stores/:id/blocked-phones', need: 'orders.manage' },
  { method: 'POST', pattern: '/api/commerce/stores/:id/blocked-phones', need: 'orders.manage' },
  { method: 'DELETE', pattern: '/api/commerce/stores/:id/blocked-phones/:phone', need: 'orders.manage' },
  { method: 'GET', pattern: '/api/commerce/stores', need: 'store.view' },
  { method: 'POST', pattern: '/api/commerce/stores', need: 'store.manage' },
  { method: 'POST', pattern: '/api/commerce/stores/:id/slug', need: 'store.manage' },
  { method: 'POST', pattern: '/api/commerce/stores/:id/status', need: 'store.manage' },
  { method: 'POST', pattern: '/api/commerce/stores/:id/listings/bulk', need: 'store.publish' },
  { method: 'POST', pattern: '/api/commerce/stores/:id/listings/:productId/photos', need: 'store.publish' },
  { method: 'PUT', pattern: '/api/commerce/stores/:id/listings/:productId/photos', need: 'store.publish' },
  { method: 'POST', pattern: '/api/commerce/stores/:id/branding/:kind', need: 'store.manage' },
  { method: 'DELETE', pattern: '/api/commerce/stores/:id/branding/:kind', need: 'store.manage' },
  { method: 'POST', pattern: '/api/commerce/stores/:id/preview', need: 'store.view' },
  { method: 'GET', pattern: '/api/commerce/stores/:id/listings', need: 'store.view' },
  { method: 'PUT', pattern: '/api/commerce/stores/:id/listings/:productId', need: 'store.publish' },
  { method: 'DELETE', pattern: '/api/commerce/stores/:id/listings/:productId', need: 'store.publish' },
  { method: 'PUT', pattern: '/api/commerce/stores/:id', need: 'store.manage' },
  { method: 'DELETE', pattern: '/api/commerce/stores/:id', need: 'store.manage' },
  { method: 'GET', pattern: '/api/commerce/products/:productId/listings', need: 'store.view' },
];

function compile(pattern: string): RegExp {
  const src = pattern
    .split('/')
    .map((seg) => (seg === '*' ? '.*' : seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${src}/?$`);
}

const COMPILED = ROUTE_RULES.map((rule) => ({ rule, re: compile(rule.pattern) }));

export function findRule(method: string, path: string): RouteRule | undefined {
  const m = method.toUpperCase();
  return COMPILED.find((c) => c.rule.method === m && c.re.test(path))?.rule;
}

// ---- session user --------------------------------------------------------------------------------

function sessionUser(req: any): { id: number; name: string; role: string } | null {
  const userId = req.session?.userId;
  const tenantId = req.session?.tenantId;
  if (!userId || !tenantId) return null;
  const row = db.prepare("SELECT id, name, role FROM users WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL").get(userId, tenantId) as any;
  return row ? { id: row.id, name: row.name, role: row.role } : { id: userId, name: '', role: '' };
}

/** Called by verify-pin after a successful PIN check. */
export function setSessionUser(req: any, user: { id: number; name: string; role: string }) {
  req.session.userId = user.id;
  req.session.userName = user.name;
  req.session.userRole = user.role;
  delete req.session.locked;
}

// Locking keeps the session LOCKED (no permissions at all) rather than falling back to "tenant only":
// otherwise a dashboard window left open behind a locked POS would become unrestricted.
export function clearSessionUser(req: any) {
  delete req.session.userId;
  delete req.session.userName;
  delete req.session.userRole;
  req.session.locked = true;
}

function flatten(need: Need): string[] {
  if (need === null) return [];
  if (typeof need === 'string') return [need];
  if (Array.isArray(need)) return need;
  return need.allOf.flatMap(flatten);
}

function satisfied(need: Need, granted: Set<string>): boolean {
  if (need === null) return true;
  if (typeof need === 'string') return granted.has(need);
  if (Array.isArray(need)) return need.some((k) => granted.has(k));
  return need.allOf.every((n) => satisfied(n, granted));
}

/** Does the current session hold `key`? Owner / legacy sessions with no PIN user are unrestricted. */
export function sessionHasPermission(req: any, key: string): boolean {
  const user = sessionUser(req);
  if (!user) return req.session?.locked !== true;
  return new Set(permissionsForRole(req.session.tenantId, user.role)).has(key);
}

/** Would `role` be allowed to make this request? (Pure rule evaluation — used by the tests.) */
export function roleAllows(tenantId: number | string, role: string, method: string, path: string, req: any = {}): boolean {
  const rule = findRule(method, path);
  if (!rule) return true;
  const need = typeof rule.need === 'function' ? rule.need({ path, method, body: {}, ...req, session: { tenantId, ...(req.session || {}) } }) : rule.need;
  return satisfied(need, new Set(permissionsForRole(tenantId, role)));
}

// ---- middleware ----------------------------------------------------------------------------------

export function permissionMiddleware(req: any, res: any, next: any) {
  const user = sessionUser(req);
  const locked = !user && req.session?.locked === true;
  if (!user && !locked) return next(); // owner / legacy / tests: never locked, no PIN user => unrestricted
  // `user_id` in a request body means "who is doing this" (cash out, settlement, sales, cash in/out, edits).
  // With a PIN user signed in, that is always them — a cashier can't record actions under the admin's name.
  if (user && req.method !== 'GET' && req.body && typeof req.body === 'object' && !Array.isArray(req.body) && 'user_id' in req.body) {
    req.body.user_id = user.id;
  }
  const rule = findRule(req.method, req.path);
  if (!rule) return next();
  const need = typeof rule.need === 'function' ? rule.need(req) : rule.need;
  if (!need) return next();
  const anyOf = flatten(need);
  if (locked) return res.status(403).json({ error: 'The register is locked. Sign in with your PIN.', code: 'PERMISSION_DENIED', permission: anyOf[0], permissions: anyOf, locked: true });
  const granted = new Set(permissionsForRole(req.session.tenantId, user.role));
  if (satisfied(need, granted)) return next();
  return res.status(403).json({ error: 'You do not have permission to do this.', code: 'PERMISSION_DENIED', permission: anyOf[0], permissions: anyOf });
}

/**
 * GET /api/users returns whole user rows, PINs included (User Management edits them). Anyone signed in
 * needs the list (settlement cashier picker, POS), but only users.manage may see the PINs — otherwise a
 * cashier could read the admin PIN and use it for corrections and data reset.
 */
export function redactUserPins(req: any, res: any, next: any) {
  if (req.method !== 'GET' || req.path !== '/api/users') return next();
  const user = sessionUser(req);
  const locked = !user && req.session?.locked === true;
  if (!user && !locked) return next();
  if (user && permissionsForRole(req.session.tenantId, user.role).includes('users.manage')) return next();
  const json = res.json.bind(res);
  res.json = (body: any) => json(Array.isArray(body) ? body.map((u: any) => { const { pin: _pin, ...rest } = u || {}; return rest; }) : body);
  next();
}

// ---- routes + registration -----------------------------------------------------------------------

/**
 * Registers the permission middleware and the auth/permission endpoints. Call it AFTER the session +
 * JSON body middleware and BEFORE setupRoutes(), so the middleware runs ahead of every handler.
 */
export function installPermissions(app: any, authenticate: any, broadcast: Function) {
  app.use(permissionMiddleware);
  app.use(redactUserPins);

  // Who is signed in on this session, and what may they do?
  app.get('/api/auth/whoami', authenticate, (req: any, res: any) => {
    const user = sessionUser(req);
    if (!user && req.session?.locked === true) return res.json({ user: null, permissions: [], enforced: true, locked: true });
    if (!user) return res.json({ user: null, permissions: [...ALL_PERMISSIONS], enforced: false });
    res.json({ user, permissions: permissionsForRole(req.session.tenantId, user.role), enforced: true });
  });

  // Locking the POS drops the PIN user; the session goes back to "tenant only".
  app.post('/api/auth/lock', authenticate, (req: any, res: any) => {
    clearSessionUser(req);
    res.json({ success: true });
  });

  // The roles matrix (requires settings.manage via the route table, and admin / owner below).
  app.get('/api/permissions', authenticate, (req: any, res: any) => {
    res.json({
      roles: effectiveRoleMap(req.session.tenantId),
      defaults: DEFAULT_ROLE_PERMISSIONS,
      groups: PERMISSION_GROUPS,
      customized: readStoredMap(req.session.tenantId) !== null,
    });
  });

  app.post('/api/permissions', authenticate, (req: any, res: any) => {
    const tenantId = req.session.tenantId;
    const user = sessionUser(req);
    if (user && user.role !== 'admin') {
      return res.status(403).json({ error: 'Only an admin can change roles and permissions.', code: 'PERMISSION_DENIED', permission: 'settings.manage' });
    }
    try {
      const incoming = req.body?.role_permissions;
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
        throw new ValidationError('role_permissions must be an object of role -> permission list.', 400, { code: 'INVALID_PERMISSIONS', field: 'role_permissions' });
      }
      // Start from the current effective map so a partial body only changes the roles it names.
      const next: Record<string, string[]> = {};
      for (const role of EDITABLE_ROLES) next[role] = permissionsForRole(tenantId, role);
      for (const [role, list] of Object.entries(incoming)) {
        if (role === 'admin') continue; // admin is fixed
        if (!(EDITABLE_ROLES as readonly string[]).includes(role)) {
          throw new ValidationError(`Unknown role: ${role}`, 400, { code: 'INVALID_PERMISSIONS', field: 'role_permissions' });
        }
        if (!Array.isArray(list)) {
          throw new ValidationError(`Permissions for ${role} must be a list.`, 400, { code: 'INVALID_PERMISSIONS', field: 'role_permissions' });
        }
        next[role] = cleanList(list);
      }
      saveSetting(tenantId, 'role_permissions', JSON.stringify(next));
      saveSetting(tenantId, 'role_permissions_version', String(ROLE_PERMISSIONS_VERSION));
      logAction(tenantId, user?.id ?? 1, 'Permissions Updated', JSON.stringify(next));
      broadcast({ type: 'SETTINGS_UPDATED' }, tenantId);
      broadcast({ type: 'PERMISSIONS_UPDATED' }, tenantId);
      res.json({ success: true, roles: effectiveRoleMap(tenantId) });
    } catch (error: any) {
      if (error instanceof ValidationError) return res.status(error.status).json(validationErrorBody(error));
      res.status(500).json({ error: error.message });
    }
  });
}
