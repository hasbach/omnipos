// What the online monitor leaves for a register (supabase/migrations/2026-12-30a/b): stock changes of sales made
// on the monitor, and supplier invoices photographed on a phone.
//
//  - Stock: the cloud gives each change to ONE register. It lowers the stock here, remembers the change id in the
//    same transaction, then confirms it, so a lost answer or a restart never lowers the stock twice.
//  - Invoices: read here with the AI key saved on THIS register. The key never goes to the cloud or the phone.
//    A reviewed invoice waits on the Purchases page; nothing touches stock or money until it is received there.
import crypto from 'node:crypto';
import { db } from './db.js';
import { callRpc } from './cloudCall.js';
import { ValidationError, validationErrorBody } from './errors.js';
import { matchInvoice, scanKey } from './purchaseScan/routes.js';
import { normalizeName } from './purchaseScan/match.js';
import { scanInvoice, ScanError } from './purchaseScan/claude.js';
import type { ActiveSession } from './session.js';

db.exec(`CREATE TABLE IF NOT EXISTS monitor_moves_applied (
  id TEXT PRIMARY KEY, tenant_id INTEGER NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0,
  applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)`);

const IDLE_MS = 60_000;
const BUSY_MS = 10_000;
const MISSING_MS = 30 * 60_000;
let nextCheck = 0;
let busyUntil = 0;
let running = false;
let lastSent = -1;
type Listener = (tenantId: number, event: { stock?: number[]; scans?: boolean }) => void;
let listener: Listener = () => {};
export function onMonitorInbox(fn: Listener) { listener = fn; }
/** Test hook. */
export function resetMonitorInbox() { nextCheck = 0; busyUntil = 0; running = false; lastSent = -1; }

/** This installation's own id for a business (local only). */
export function registerId(tenantId: number): string {
  const row = db.prepare("SELECT value FROM local_tenant_settings WHERE tenant_id = ? AND key = 'register_id'").get(tenantId) as any;
  if (row?.value) return row.value;
  const id = crypto.randomUUID();
  db.prepare("INSERT INTO local_tenant_settings (tenant_id, key, value) VALUES (?, 'register_id', ?)").run(tenantId, id);
  return id;
}

export interface StockMove { id: string; product: string; sale: string; quantity: number }
/** Lowers the stock for each change not applied yet. A product this register has not downloaded yet waits. */
export function applyStockMoves(tenantId: number, moves: StockMove[]): number[] {
  const changed: number[] = [];
  db.transaction(() => {
    const seen = db.prepare('INSERT OR IGNORE INTO monitor_moves_applied (id, tenant_id) VALUES (?, ?)');
    const product = db.prepare('SELECT id, track_inventory FROM products WHERE global_id = ? AND tenant_id = ?');
    // last_synced_at is cleared because this runs right after a push: stamps have 1 s resolution, and a product
    // pushed in this same second would otherwise look clean and keep its old stock in the cloud.
    const lower = db.prepare('UPDATE products SET stock = ROUND(IFNULL(stock, 0) - ?, 6), last_synced_at = NULL WHERE id = ? AND tenant_id = ?');
    for (const m of moves) {
      const p = product.get(m.product, tenantId) as any;
      if (!p || !Number.isFinite(Number(m.quantity))) continue;
      if (!seen.run(m.id, tenantId).changes) continue;
      if (p.track_inventory !== 0) { lower.run(Number(m.quantity), p.id, tenantId); changed.push(p.id); }
    }
  })();
  return changed;
}

/** Local ids mean nothing on the phone: suggestions travel as the products' cloud ids. */
export function scanForPhone(tenantId: number, matched: ReturnType<typeof matchInvoice>) {
  const gid = db.prepare('SELECT global_id FROM products WHERE id = ? AND tenant_id = ?');
  const units = db.prepare('SELECT global_id, name FROM product_units WHERE product_id = ? AND tenant_id = ? AND deleted_at IS NULL');
  const base = db.prepare('SELECT unit FROM products WHERE id = ? AND tenant_id = ?');
  const supplier = matched.supplier_id
    ? (db.prepare('SELECT global_id FROM stakeholders WHERE id = ? AND tenant_id = ?').get(matched.supplier_id, tenantId) as any)?.global_id ?? null : null;
  const { supplier_id, lines, ...rest } = matched;
  return {
    ...rest, supplier,
    lines: lines.map(({ candidates, ...line }) => {
      const best = candidates[0];
      const unit = best && line.unit
        ? (units.all(best.product_id, tenantId) as any[]).find((u) => normalizeName(u.name) === normalizeName(line.unit!)) : null;
      const known = !line.unit || !!unit || normalizeName((base.get(best?.product_id, tenantId) as any)?.unit || '') === normalizeName(line.unit);
      return {
        ...line, product: best ? (gid.get(best.product_id, tenantId) as any)?.global_id ?? null : null, unit_id: unit?.global_id ?? null,
        // The reader confirms the unit when the invoice names one this product doesn't have.
        check_unit: !!best && !known,
        sure: !!best && best.score === 1,
      };
    }),
  };
}

async function readScan(tenantId: number, register: string, scan: { id: string; media_type: string; image: string }) {
  let result: any = null;
  let error: string | null = null;
  try {
    result = scanForPhone(tenantId, matchInvoice(tenantId, await scanInvoice(scanKey(tenantId), scan.media_type, scan.image)));
  } catch (e) {
    if (!(e instanceof ScanError)) console.error('[monitor-scan]', e);
    error = e instanceof ScanError ? e.code : 'scan_failed';
  }
  await callRpc(tenantId, 'register_scan_result', { p_register: register, p_id: scan.id, p_result: result, p_error: error }, { timeoutMs: 20000 });
}

/** Called on every sync tick; asks the cloud about once a minute, every 10 seconds while something is going on. */
export async function checkMonitorInbox(session: Pick<ActiveSession, 'localId'>, now = Date.now()): Promise<void> {
  if (running || now < nextCheck) return;
  running = true;
  const tenantId = session.localId;
  try {
    const register = registerId(tenantId);
    const confirm = (db.prepare('SELECT id FROM monitor_moves_applied WHERE tenant_id = ? AND confirmed = 0 LIMIT 500').all(tenantId) as any[]).map((r) => r.id);
    const r = await callRpc<any>(tenantId, 'register_inbox', { p_register: register, p_can_read: !!scanKey(tenantId), p_applied: confirm }, { timeoutMs: 20000 });
    if (!r.ok || !r.value) {
      const code = r.ok === false ? (r.error as any)?.code : null;
      nextCheck = now + (code === 'PGRST202' || code === '42883' ? MISSING_MS : IDLE_MS); // cloud not migrated yet: look again later
      return;
    }
    if (confirm.length) {
      const done = db.prepare('UPDATE monitor_moves_applied SET confirmed = 1 WHERE id = ?');
      db.transaction(() => { for (const id of confirm) done.run(id); })();
    }
    const stock = applyStockMoves(tenantId, r.value.moves || []);
    const sent = Number(r.value.sent) || 0;
    if (stock.length || sent !== lastSent) listener(tenantId, { ...(stock.length ? { stock } : {}), scans: sent !== lastSent });
    lastSent = sent;
    if (r.value.scan) await readScan(tenantId, register, r.value.scan);
    if (stock.length || r.value.scan || r.value.waiting > 0) busyUntil = now + 5 * 60_000;
    nextCheck = now + (now < busyUntil ? BUSY_MS : IDLE_MS);
  } catch (e) {
    nextCheck = now + IDLE_MS;
    console.warn('[monitor-inbox]', e instanceof Error ? e.message : e);
  } finally {
    running = false;
  }
}

/** A reviewed phone scan with this register's own ids, in the shape the scan review form uses. */
export function scanForRegister(tenantId: number, scan: any) {
  const v = scan.review || {};
  const product = db.prepare('SELECT id FROM products WHERE global_id = ? AND tenant_id = ? AND deleted_at IS NULL');
  const unit = db.prepare('SELECT id FROM product_units WHERE global_id = ? AND product_id = ? AND tenant_id = ? AND deleted_at IS NULL');
  const supplier = v.supplier ? db.prepare("SELECT id FROM stakeholders WHERE global_id = ? AND tenant_id = ? AND type = 'supplier' AND deleted_at IS NULL").get(v.supplier, tenantId) as any : null;
  return {
    id: scan.id, user_name: scan.user_name, image: scan.image ? `data:${scan.media_type};base64,${scan.image}` : null,
    draft: {
      supplier_id: supplier?.id ?? null, supplier_name: v.supplier_name || '', invoice_date: v.invoice_date || '', invoice_number: v.invoice_number || '',
      currency: v.currency || 'USD', discount: Number(v.discount) || 0, total: Number(v.total) || 0,
      lines: (v.lines || []).map((l: any) => {
        const p = l.product ? product.get(l.product, tenantId) as any : null;
        const u = p && l.unit_id ? unit.get(l.unit_id, p.id, tenantId) as any : null;
        return { name: l.name, barcode: l.barcode || undefined, quantity: Number(l.quantity), unit: l.unit || undefined, unit_price: Number(l.unit_price),
          product_id: p?.id ?? 0, uom_id: u ? String(u.id) : p && !l.unit_id ? 'base' : '', candidates: [] };
      }),
    },
  };
}

export function setupMonitorInboxRoutes(app: any, authenticate: any) {
  const offline = () => new ValidationError('Needs internet.', 503, { code: 'MONITOR_SCANS_OFFLINE' });
  const handle = (fn: (tenantId: number, req: any) => Promise<any>) => async (req: any, res: any) => {
    try { res.json(await fn(req.session.tenantId, req)); }
    catch (e: any) {
      if (e instanceof ValidationError) return res.status(e.status).json(validationErrorBody(e));
      res.status(500).json({ error: e?.message || String(e) });
    }
  };
  app.get('/api/monitor-scans', authenticate, handle(async (tenantId) => {
    const r = await callRpc<any>(tenantId, 'register_scans', {});
    // Offline, or the cloud isn't updated yet: the Purchases page simply shows no phone scans.
    return r.ok && r.value ? { available: true, scans: r.value.scans } : { available: false, scans: [] };
  }));
  app.get('/api/monitor-scans/:id', authenticate, handle(async (tenantId, req) => {
    const r = await callRpc<any>(tenantId, 'register_scans', { p_id: String(req.params.id) }, { timeoutMs: 20000 });
    if (!r.ok || !r.value) throw offline();
    if (r.value.error) throw new ValidationError('This scan was already handled.', 404, { code: 'MONITOR_SCAN_GONE' });
    return scanForRegister(tenantId, r.value);
  }));
  app.post('/api/monitor-scans/:id/done', authenticate, handle(async (tenantId, req) => {
    const r = await callRpc<any>(tenantId, 'register_scan_done', { p_id: String(req.params.id), p_discard: req.body?.discard === true });
    if (!r.ok) throw offline();
    return { ok: true };
  }));
}
