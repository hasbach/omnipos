import Fuse from 'fuse.js';

/** Max suggestions shown in the POS search dropdowns. */
export const MAX_SUGGESTIONS = 50;

/** A query that looks like a barcode: digits only, at least 4 long. */
export const looksLikeBarcode = (q: string) => /^\d{4,}$/.test(q);

const productCodes = (p: any): string[] =>
  [p.barcode, ...(Array.isArray(p.barcodes) ? p.barcodes : []), ...(p.units || []).map((u: any) => u.barcode)]
    .filter((c: any) => c != null && String(c).trim() !== '')
    .map((c: any) => String(c).trim());

/**
 * Per-catalog search data, computed once per products array instead of on every keystroke:
 * each product's codes and lower-cased name, an exact-code map (products in catalog order) and a
 * lazily built Fuse over names. The POS catalog arrays are immutable React state (memoized in
 * usePos), so caching by array identity is safe; a new array (refresh, filter change) gets a
 * fresh index.
 */
interface SearchIndex {
  list: any[];
  codes: string[][];
  lowerCodes: string[][];
  lowerNames: string[];
  byCode: Map<string, any[]>;
  fuse: Fuse<any> | null;
}

const indexCache = new WeakMap<any[], SearchIndex>();

function searchIndex(products: any[]): SearchIndex {
  const list = products || [];
  const cached = indexCache.get(list);
  if (cached) return cached;
  const codes: string[][] = [];
  const lowerCodes: string[][] = [];
  const lowerNames: string[] = [];
  const byCode = new Map<string, any[]>();
  for (const p of list) {
    const c = productCodes(p);
    codes.push(c);
    lowerCodes.push(c.map(x => x.toLowerCase()));
    lowerNames.push(String(p.name || '').toLowerCase());
    // A product listed once per code, even if the same code repeats on it.
    for (const code of new Set(c)) {
      const hits = byCode.get(code);
      if (hits) hits.push(p);
      else byCode.set(code, [p]);
    }
  }
  const idx: SearchIndex = { list, codes, lowerCodes, lowerNames, byCode, fuse: null };
  indexCache.set(list, idx);
  return idx;
}

/** Products whose barcode / extra barcodes / unit barcodes EXACTLY equal the (trimmed) code. */
export function findExactBarcodeMatches(products: any[], code: string): any[] {
  const q = code.trim();
  if (!q) return [];
  return [...(searchIndex(products).byCode.get(q) || [])];
}

/** Suggestions for the POS search box. Barcode-like queries never fuzzy-match barcodes. */
export function searchProducts(products: any[], rawQuery: string, limit = MAX_SUGGESTIONS): any[] {
  const q = rawQuery.trim();
  if (q.length < 2) return [];
  const idx = searchIndex(products);
  const list = idx.list;

  if (looksLikeBarcode(q)) {
    const exact = idx.byCode.get(q) || [];
    const prefix: any[] = [];
    // Stop scanning once the result is full (exact hits come first, then prefixes in catalog order).
    const full = () => limit >= 0 && exact.length + prefix.length >= limit;
    for (let i = 0; i < list.length && !full(); i++) {
      const codes = idx.codes[i];
      if (!codes.includes(q) && codes.some(c => c.startsWith(q))) prefix.push(list[i]);
    }
    return [...exact, ...prefix].slice(0, limit);
  }

  const lower = q.toLowerCase();
  const words = lower.split(/\s+/).filter(Boolean);
  const seen = new Set<any>();
  const out: any[] = [];
  const push = (p: any) => {
    if (!seen.has(p.id)) { seen.add(p.id); out.push(p); }
  };

  // 1) exact barcode match, 2) every word of the query is a substring of the name (or code)
  (idx.byCode.get(q) || []).forEach(push);
  for (let i = 0; i < list.length; i++) {
    const name = idx.lowerNames[i];
    if (words.every(w => name.includes(w))) push(list[i]);
  }
  // 3) fuzzy name matches (no fuzzy barcode matching for codes); the Fuse index is built once per catalog
  if (!idx.fuse) idx.fuse = new Fuse(list, { keys: ['name'], threshold: 0.3 });
  idx.fuse.search(q).forEach((r: any) => push(r.item));
  // codes that merely contain the text (mixed alphanumeric barcodes)
  for (let i = 0; i < list.length; i++) {
    if (idx.lowerCodes[i].some(c => c.startsWith(lower))) push(list[i]);
  }
  return out.slice(0, limit);
}
