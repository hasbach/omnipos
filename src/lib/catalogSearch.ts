// Product search for the online monitor: EVERY match, not a short list. Words may come in any order, Arabic
// spelling variants and accents don't matter, and codes match the product, its extra barcodes and its units'.
import { normalizeSearch } from './normalizeSearch';

export interface SearchableProduct {
  id: string; name: string; barcode?: string | null; barcodes?: string[]; category?: string | null;
  units?: { id: string; name: string; barcode?: string | null }[];
}
interface Entry<T> { product: T; name: string; codes: string[] }
const cache = new WeakMap<object, Entry<any>[]>();

const code = (v: unknown) => normalizeSearch(v).replace(/\s+/g, '');
function index<T extends SearchableProduct>(products: T[]): Entry<T>[] {
  let entries = cache.get(products);
  if (!entries) {
    entries = products.map((product) => ({
      product, name: normalizeSearch(product.name),
      codes: [product.barcode, ...(product.barcodes || []), ...(product.units || []).map((u) => u.barcode)].map(code).filter(Boolean),
    })).sort((a, b) => a.product.name.localeCompare(b.product.name));
    cache.set(products, entries);
  }
  return entries;
}

/** All products of a category (null = every category) matching the words, best matches first, then by name. */
export function searchCatalog<T extends SearchableProduct>(products: T[], query: string, category: string | null = null): T[] {
  const words = normalizeSearch(query).split(' ').filter(Boolean);
  const whole = code(query);
  const ranked: { rank: number; product: T }[] = [];
  for (const e of index(products)) {
    if (category !== null && (e.product.category || '').trim() !== category) continue;
    if (!words.length) { ranked.push({ rank: 0, product: e.product }); continue; }
    if (e.codes.includes(whole)) ranked.push({ rank: 0, product: e.product });
    else if (words.every((w) => e.name.includes(w))) ranked.push({ rank: e.name.startsWith(words[0]) ? 1 : 2, product: e.product });
    else if (whole.length >= 3 && e.codes.some((c) => c.includes(whole))) ranked.push({ rank: 3, product: e.product });
  }
  return ranked.sort((a, b) => a.rank - b.rank).map((r) => r.product);
}

/** Categories with their number of products, by name; products without one are counted under ''. */
export function catalogCategories(products: SearchableProduct[]): { name: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const p of products) { const c = (p.category || '').trim(); counts.set(c, (counts.get(c) || 0) + 1); }
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => (a.name === '' ? 1 : b.name === '' ? -1 : a.name.localeCompare(b.name)));
}

/** The product (and unit, for a pack or box barcode) a scanned code belongs to. */
export function findByCode<T extends SearchableProduct>(products: T[], scanned: string): { product: T; unit: NonNullable<T['units']>[number] | null } | null {
  // A 12-digit UPC-A code is printed the same as its 13-digit EAN form with a leading 0; cameras report either.
  const forms = new Set([code(scanned)]);
  for (const c of [...forms]) { if (/^0\d{12}$/.test(c)) forms.add(c.slice(1)); if (/^\d{12}$/.test(c)) forms.add('0' + c); }
  const hit = (v: unknown) => !!v && forms.has(code(v));
  for (const product of products) {
    if (hit(product.barcode) || (product.barcodes || []).some(hit)) return { product, unit: null };
    const unit = (product.units || []).find((u) => hit(u.barcode));
    if (unit) return { product, unit: unit as any };
  }
  return null;
}
