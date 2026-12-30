// A supplier's item in MY inventory: which of my products it is, how many of my pieces one of their units brings,
// and - when I don't have it yet - adding it with the details the supplier shares. Whatever a person decides once
// is remembered per supplier item and unit (b2b_product_links) and shared between registers.
import { db, logAction } from './db.js';
import { ValidationError } from './errors.js';
import { stableGlobalId } from './or/stableId.js';
import { barcodeUsedElsewhere, loadUnitsForProduct, normalizeUnitsPayload, saveProductUnits, legacyPackageColumns } from './uom.js';
import { setExtraBarcodes } from './barcodes.js';
import { isContainer, piecesFor, unitKind } from '../src/lib/unitKinds.js';

export interface SupplierUnit { name: string; factor: number; barcode?: string | null; retail?: number | null }
export interface SupplierDetails {
  barcode?: string | null; barcodes?: string[]; category?: string | null; description?: string | null; base?: string; retail?: number | null;
  content?: { qty: number; unit: string; barcode?: string | null } | null; units?: SupplierUnit[];
}
/** An order line as the cloud keeps it (public._b2b_quote). */
export interface SupplierLine {
  offer: string; listing: string; title: string; unit: string; key: string; base: string; factor: number; price: number;
  free_of?: string; details?: SupplierDetails | null; ordered?: number;
}
export interface Match {
  product: string | null; name: string | null; unit: string | null;
  /** My pieces in ONE of the supplier's units; null = ask. */
  pieces: number | null; sure: boolean; how: 'linked' | 'barcode' | 'name' | 'new';
}
interface Mine { id: number; global_id: string; name: string; unit: string; stock: number | null; cost: number | null }

const COLS = "id, global_id, name, COALESCE(unit,'pcs') unit, stock, cost";
const usable = (p = '') => `${p}deleted_at IS NULL AND COALESCE(${p}is_bundle,0)=0 AND COALESCE(${p}track_inventory,1)=1`;
const USABLE = usable();
export const ownProduct = (tenant: number, globalId: string) =>
  db.prepare(`SELECT ${COLS} FROM products WHERE tenant_id=? AND global_id=? AND ${USABLE}`).get(tenant, globalId) as Mine | undefined;

const clean = (v: unknown) => String(v ?? '').trim();
const barcodesOf = (d?: SupplierDetails | null) => [...new Set([d?.barcode, ...(d?.barcodes || []), d?.content?.barcode, ...(d?.units || []).map((u) => u.barcode)].map(clean).filter(Boolean))];

function byBarcode(tenant: number, code: string): Mine | undefined {
  const id = (db.prepare(`SELECT id FROM products WHERE tenant_id=@t AND barcode=@c AND ${USABLE}
    UNION SELECT p.id FROM product_barcodes b JOIN products p ON p.id=b.product_id WHERE p.tenant_id=@t AND b.barcode=@c AND b.deleted_at IS NULL AND ${usable('p.')}
    UNION SELECT p.id FROM product_units u JOIN products p ON p.id=u.product_id WHERE u.tenant_id=@t AND u.barcode=@c AND u.deleted_at IS NULL AND ${usable('p.')}
    LIMIT 2`).all({ t: tenant, c: code }) as { id: number }[]);
  return id.length === 1 ? db.prepare(`SELECT ${COLS} FROM products WHERE id=?`).get(id[0].id) as Mine : undefined;
}

const content = (line: SupplierLine) => (line.details?.content ? { qty: Number(line.details.content.qty), unit: line.details.content.unit } : null);

/** The conversion this product would use: the barcode on the ordered unit is the best proof, then the unit names. */
function convert(tenant: number, mine: Mine, line: SupplierLine): { pieces: number; sure: boolean } | null {
  const units = loadUnitsForProduct(tenant, mine.id);
  const ordered = line.key === 'base' ? line.details?.barcode : line.details?.units?.find((u) => Math.abs(u.factor - line.factor) < 1e-9)?.barcode;
  const same = clean(ordered) && units.find((u) => clean(u.barcode) === clean(ordered));
  if (same) return { pieces: same.factor, sure: true };
  return piecesFor({ unit: line.unit, factor: line.factor, base: line.base, content: content(line) }, { unit: mine.unit, units });
}

/** Same, for a product of mine chosen by hand. */
export function conversion(tenant: number, product: string, line: SupplierLine) {
  const mine = ownProduct(tenant, product);
  return mine ? convert(tenant, mine, line) : null;
}

export function matchLine(tenant: number, relationship: string, line: SupplierLine): Match {
  const offer = line.free_of || line.offer; // free goods are the same item as the paid ones
  const links = db.prepare(`SELECT p.global_id, l.pieces, l.offer FROM b2b_product_links l JOIN products p ON p.id=l.product_id AND p.tenant_id=l.tenant_id
    WHERE l.tenant_id=? AND l.relationship_id=? AND l.listing=? AND l.deleted_at IS NULL ORDER BY l.offer=? DESC, l.updated_at DESC, l.id DESC`)
    .all(tenant, relationship, line.listing, offer) as { global_id: string; pieces: number | null; offer: string }[];
  const answer = (mine: Mine, how: Match['how'], known?: number | null): Match => {
    const c = known && known > 0 ? { pieces: known, sure: true } : convert(tenant, mine, line);
    return { product: mine.global_id, name: mine.name, unit: mine.unit, pieces: c?.pieces ?? null, sure: !!c?.sure, how };
  };
  for (const link of links) {
    const mine = ownProduct(tenant, link.global_id);
    if (mine) return answer(mine, 'linked', link.offer === offer ? link.pieces : null);
  }
  for (const code of barcodesOf(line.details)) {
    const mine = byBarcode(tenant, code);
    if (mine) return answer(mine, 'barcode');
  }
  const named = db.prepare(`SELECT ${COLS} FROM products WHERE tenant_id=? AND ${USABLE} AND lower(trim(name))=lower(trim(?)) LIMIT 2`).all(tenant, line.title) as Mine[];
  if (named.length === 1) return answer(named[0], 'name');
  const fresh = plan(line);
  return { product: null, name: line.title, unit: fresh.unit, pieces: fresh.pieces, sure: fresh.pieces !== null, how: 'new' };
}

/** How a new item would look in my list. A supplier who counts by the box without saying what is inside leaves
 *  `pieces` open: the first delivery asks for it. */
function plan(line: SupplierLine) {
  const d = line.details || {};
  const units: SupplierUnit[] = (d.units || []).filter((u) => u.factor > 1);
  if (!units.length && line.key !== 'base' && line.factor > 1) units.push({ name: line.unit, factor: line.factor });
  const c = d.content && Number(d.content.qty) > 0 ? d.content : null;
  if (isContainer(line.base) && c) {
    const n = Number(c.qty);
    return { unit: clean(c.unit) || 'pcs', pieces: line.factor * n, barcode: clean(c.barcode) || null, retail: Number(d.retail) > 0 ? Number(d.retail) / n : 0,
      units: [...(n > 1 ? [{ name: line.base, factor: n, barcode: d.barcode, retail: d.retail }] : []), ...units.map((u) => ({ ...u, factor: u.factor * n }))] };
  }
  if (isContainer(line.base)) return { unit: 'pcs', pieces: null, barcode: clean(d.barcode) || null, retail: 0, units: [] as SupplierUnit[] };
  return { unit: clean(line.base) || 'pcs', pieces: line.factor, barcode: clean(d.barcode) || null, retail: Number(d.retail) || 0, units };
}

// A deleted item keeps its id retired: ordering it again adds a new product instead of reviving the old id.
function tombstoned(globalId: string): boolean {
  try { return !!db.prepare("SELECT 1 FROM sync_tombstones WHERE table_name='products' AND global_id=?").get(globalId); } catch { return false; }
}
const round = (n: number) => Math.round(n * 1e6) / 1e6;
const cents = (n: number) => Math.round(n * 100) / 100;

function writeUnits(tenant: number, productId: number, wanted: SupplierUnit[], piecePrice: number) {
  const seen: number[] = [], codes = new Set<string>();
  const payload = wanted.filter((u) => u.factor > 1 && !seen.some((f) => Math.abs(f - u.factor) < 1e-9) && seen.push(u.factor)).map((u) => {
    const code = clean(u.barcode), free = code && !codes.has(code) && !barcodeUsedElsewhere(tenant, code, productId);
    if (free) codes.add(code);
    const list = Number(u.retail) > 0 ? Number(u.retail) : 0;
    return { name: clean(u.name) || 'Box', factor: round(u.factor), barcode: free ? code : null, price: Math.max(list, cents(piecePrice * u.factor), 0.01) };
  });
  const saved = saveProductUnits(tenant, productId, normalizeUnitsPayload(payload));
  const legacy = legacyPackageColumns(saved);
  db.prepare('UPDATE products SET package_price=?, package_price_lbp=?, units_per_package=? WHERE id=? AND tenant_id=?')
    .run(legacy.package_price, legacy.package_price_lbp, legacy.units_per_package, productId, tenant);
}

/** Adds a supplier's item to my products: no stock yet, my cost = what I pay, my price = their shelf price when it is
 *  above my cost. Marked "to check" until someone saves it in the product editor. */
export function addSupplierProduct(tenant: number, user: number | null, relationship: string, line: SupplierLine): string {
  return db.transaction(() => {
    const p = plan(line);
    const cost = p.pieces ? round(line.price / p.pieces) : null;
    const price = Math.max(p.retail, cost ?? 0);
    const barcode = p.barcode && !barcodeUsedElsewhere(tenant, p.barcode, -1) ? p.barcode : null;
    const id = Number(db.prepare(`INSERT INTO products (tenant_id,name,barcode,price,cost,stock,reorder_point,track_inventory,category,currency,unit,units_per_package,needs_review)
      VALUES (?,?,?,?,?,0,0,1,?,'USD',?,1,1)`).run(tenant, clean(line.title).slice(0, 200) || 'Item', barcode, cents(price) >= price ? cents(price) : round(price), cost, clean(line.details?.category) || null, p.unit).lastInsertRowid);
    // Two registers adding the same item at the same time must end up with ONE product: same id on both.
    const stable = stableGlobalId(tenant, 'b2b-item', relationship, line.listing);
    if (stable && !db.prepare('SELECT 1 FROM products WHERE global_id=?').get(stable)
      && !tombstoned(stable)) db.prepare('UPDATE products SET global_id=? WHERE id=?').run(stable, id);
    const extra = (line.details?.barcodes || []).map(clean).filter((c) => c && c !== barcode && !barcodeUsedElsewhere(tenant, c, id));
    if (extra.length && !isContainer(line.base)) setExtraBarcodes(tenant, id, extra);
    if (p.units.length) writeUnits(tenant, id, p.units, price);
    const global = (db.prepare('SELECT global_id FROM products WHERE id=?').get(id) as any).global_id as string;
    remember(tenant, relationship, line, global, p.pieces);
    logAction(tenant, user, 'Product Created', `Name: ${line.title} (from supplier order)`);
    return global;
  })();
}

/** Remembers the answer for this supplier item and unit. */
export function remember(tenant: number, relationship: string, line: SupplierLine, product: string, pieces: number | null) {
  const mine = db.prepare('SELECT id FROM products WHERE tenant_id=? AND global_id=?').get(tenant, product) as { id: number } | undefined;
  if (!mine || !line.listing) return;
  const offer = line.free_of || line.offer;
  const row = db.prepare('SELECT id, product_id, pieces FROM b2b_product_links WHERE tenant_id=? AND relationship_id=? AND offer=? AND deleted_at IS NULL ORDER BY updated_at DESC, id DESC').get(tenant, relationship, offer) as any;
  if (row) {
    if (row.product_id !== mine.id || (pieces && row.pieces !== pieces)) db.prepare('UPDATE b2b_product_links SET product_id=?, pieces=COALESCE(?,pieces) WHERE id=?').run(mine.id, pieces, row.id);
    return;
  }
  const id = Number(db.prepare('INSERT INTO b2b_product_links (tenant_id,relationship_id,listing,offer,product_id,pieces) VALUES (?,?,?,?,?,?)')
    .run(tenant, relationship, line.listing, offer, mine.id, pieces).lastInsertRowid);
  const stable = stableGlobalId(tenant, 'b2b-link', relationship, offer);
  if (stable && !db.prepare('SELECT 1 FROM b2b_product_links WHERE global_id=?').get(stable)) db.prepare('UPDATE b2b_product_links SET global_id=? WHERE id=?').run(stable, id);
}

/** After the first delivery said what a box holds: my new product gets a "Box" unit with the box's barcode. */
export function settleNewProduct(tenant: number, line: SupplierLine, product: string, pieces: number) {
  const mine = db.prepare('SELECT id, unit, barcode, price, cost, needs_review FROM products WHERE tenant_id=? AND global_id=?').get(tenant, product) as any;
  if (!mine || !mine.needs_review || !isContainer(line.base) || content(line)) return;
  if (loadUnitsForProduct(tenant, mine.id).length) return;
  const perBase = pieces / line.factor, code = clean(line.details?.barcode);
  const piecePrice = Math.max(Number(line.details?.retail) > 0 ? Number(line.details!.retail) / perBase : 0, line.price / pieces);
  if (perBase > 1) {
    if (code && mine.barcode === code) db.prepare('UPDATE products SET barcode=NULL WHERE id=?').run(mine.id);
    writeUnits(tenant, mine.id, [{ name: line.base, factor: perBase, barcode: code, retail: line.details?.retail },
      ...(line.details?.units || []).map((u) => ({ ...u, factor: u.factor * perBase }))], piecePrice);
  } else if (unitKind(mine.unit) === 'piece') db.prepare('UPDATE products SET unit=? WHERE id=?').run(line.base, mine.id);
  if (!(mine.price > 0)) db.prepare('UPDATE products SET price=? WHERE id=?').run(cents(piecePrice) || round(piecePrice), mine.id);
}

/** Every item of an order I don't have yet is added now, so it is in my products before the goods arrive. */
export function addMissingProducts(tenant: number, user: number | null, relationship: string, lines: SupplierLine[]): string[] {
  const added: string[] = [];
  for (const line of lines) {
    if (line.free_of) continue;
    try {
      const match = matchLine(tenant, relationship, line);
      if (match.how === 'new') { addSupplierProduct(tenant, user, relationship, line); added.push(line.title); }
      else if (match.how !== 'linked' && match.product && match.sure) remember(tenant, relationship, line, match.product, match.pieces);
    } catch (e) {
      // One unusual item must not undo an order that is already placed; the delivery offers it again.
      if (!(e instanceof ValidationError)) console.error('[b2b] item not added', line.title, e);
    }
  }
  return added;
}
