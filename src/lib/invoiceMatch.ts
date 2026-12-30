// First guess of "which of my products is this invoice line" on the phone. A person confirms every line,
// and the register checks them again before anything is received.
import { normalizeSearch } from './normalizeSearch';
import { findByCode } from './catalogSearch';
import type { MonitorProduct } from './monitorApi';

const tokens = (s: string) => new Set(normalizeSearch(s).split(/[^\p{L}\p{N}.]+/u).filter((w) => w.length > 1 || /\d/.test(w)));

export interface ReadLine { name: string; barcode?: string | null; quantity: number; unit?: string | null; unit_price: number }
export interface ReviewLine extends ReadLine { product: string | null; unit_id: string | null; confirmed: boolean }

export function guessLine(line: ReadLine, products: MonitorProduct[]): ReviewLine {
  let product: MonitorProduct | null = null, unit: string | null = null, sure = false;
  const hit = line.barcode ? findByCode(products, line.barcode) : null;
  if (hit) { product = hit.product; unit = (hit.unit as any)?.id || null; sure = true; }
  else {
    const wanted = tokens(line.name), name = normalizeSearch(line.name);
    let best = 0;
    for (const p of products) {
      if (p.is_bundle) continue;
      if (normalizeSearch(p.name) === name) { product = p; sure = true; break; }
      const own = tokens(p.name);
      let shared = 0;
      for (const w of wanted) if (own.has(w)) shared++;
      const score = shared / Math.max(1, wanted.size + own.size - shared);
      if (score > best && score >= 0.5) { best = score; product = p; }
    }
  }
  if (product && !unit && line.unit) unit = product.units.find((u) => normalizeSearch(u.name) === normalizeSearch(line.unit))?.id || null;
  return { ...line, product: product?.id || null, unit_id: unit, confirmed: sure };
}
