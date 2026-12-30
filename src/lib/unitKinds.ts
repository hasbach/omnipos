// Unit names that mean the same thing, across spellings and languages, so a wholesaler's "Carton" and a shop's
// "box", or "pcs" and "حبة", are understood as the same kind of unit. Mirror of public._unit_kind in
// supabase/migrations/2026-12-30c_promotions_units.sql: keep the lists in step (tests/unit-kinds.test.ts checks).
export const UNIT_WORDS: Record<string, string[]> = {
  piece: ['', 'pc', 'pcs', 'piece', 'pieces', 'pce', 'pces', 'each', 'ea', 'unit', 'units', 'item', 'items', 'unite', 'unites', 'unité', 'unités', 'pièce', 'pièces', 'حبه', 'حبات', 'قطعه', 'قطع', 'وحده', 'وحدات'],
  box: ['box', 'boxes', 'bx', 'carton', 'cartons', 'ctn', 'case', 'cases', 'boite', 'boites', 'boîte', 'boîtes', 'caisse', 'caisses', 'كرتون', 'كرتونه', 'كراتين', 'صندوق', 'صناديق'],
  pack: ['pack', 'packs', 'packet', 'packets', 'pkt', 'pk', 'paquet', 'paquets', 'باكيت', 'باكيتات', 'رزمه', 'ربطه', 'حزمه'],
  dozen: ['dozen', 'dozens', 'dz', 'doz', 'douzaine', 'douzaines', 'دزينه', 'دزينات'],
  pallet: ['pallet', 'pallets', 'palette', 'palettes', 'طبليه', 'باليت'],
  bag: ['bag', 'bags', 'sac', 'sacs', 'sachet', 'sachets', 'كيس', 'اكياس'],
  bottle: ['bottle', 'bottles', 'bouteille', 'bouteilles', 'قنينه', 'قناني', 'زجاجه'],
  kg: ['kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms', 'kilogramme', 'kilogrammes', 'كغ', 'كلغ', 'كيلو', 'كيلوغرام'],
  g: ['g', 'gr', 'gram', 'grams', 'gramme', 'grammes', 'غ', 'غرام'],
  l: ['l', 'lt', 'ltr', 'liter', 'liters', 'litre', 'litres', 'ل', 'ليتر', 'لتر'],
  ml: ['ml', 'مل'],
  m: ['m', 'meter', 'meters', 'metre', 'metres', 'mètre', 'mètres', 'م', 'متر'],
};
const byWord = new Map(Object.entries(UNIT_WORDS).flatMap(([kind, words]) => words.map((w) => [w, kind] as const)));

/** 'Cartons' → 'box', 'pcs' → 'piece'; a name that is not in the lists is its own kind. */
export function unitKind(name: string | null | undefined): string {
  const word = String(name ?? '').trim().toLowerCase().replace(/\.+$/, '').replace(/ة/g, 'ه').replace(/[أإآ]/g, 'ا');
  return byWord.get(word) ?? word;
}

/** The kinds a business can choose to sell by, in the order shown. */
export const SELLING_KINDS = ['piece', 'pack', 'dozen', 'box', 'bag', 'bottle', 'pallet', 'kg', 'l'] as const;
/** Units that hold other units: one of them is never "a piece" to a shop. */
const CONTAINERS = new Set(['box', 'pack', 'dozen', 'pallet']);
export const isContainer = (name: string | null | undefined) => CONTAINERS.has(unitKind(name));

export interface OrderedUnit {
  /** The seller's unit ordered, how many of the seller's base unit it holds, and that base unit. */
  unit: string; factor: number; base: string;
  /** Known when the seller counts by the box and said what one contains. */
  content?: { qty: number; unit: string } | null;
}
export interface OwnUnits { unit: string | null; units?: { name: string; factor: number }[] }

/**
 * How many of MY base units one ordered unit brings: 1 box of 24 → 24 pieces. `sure` false = a guess to
 * confirm; null = nothing to go on, a person has to say (once: the answer is remembered).
 */
export function piecesFor(line: OrderedUnit, mine: OwnUnits): { pieces: number; sure: boolean } | null {
  const own = unitKind(mine.unit), base = unitKind(line.base), ordered = unitKind(line.unit);
  const of = (name: string): number | null => {
    const word = name.trim().toLowerCase();
    const exact = (mine.units || []).filter((u) => u.name.trim().toLowerCase() === word);
    const alike = exact.length ? exact : (mine.units || []).filter((u) => unitKind(u.name) === unitKind(name));
    return alike.length === 1 ? alike[0].factor : null; // two different "boxes" of mine: don't choose for them
  };
  const round = (n: number) => Math.round(n * 1e6) / 1e6;
  if (own === base) return { pieces: round(line.factor), sure: true };
  const c = line.content && line.content.qty > 0 ? line.content : null;
  if (c && unitKind(c.unit) === own) return { pieces: round(line.factor * c.qty), sure: true };
  if (ordered === own) return { pieces: 1, sure: true };
  const orderedUnit = of(line.unit);
  if (orderedUnit) return { pieces: round(orderedUnit), sure: true };
  const baseUnit = of(line.base);
  if (baseUnit) return { pieces: round(baseUnit * line.factor), sure: true };
  const weights: Record<string, [string, number]> = { kg: ['g', 1000], g: ['g', 1], l: ['ml', 1000], ml: ['ml', 1] };
  if (weights[base] && weights[own] && weights[base][0] === weights[own][0]) return { pieces: round(line.factor * weights[base][1] / weights[own][1]), sure: true };
  // "bottle", "can", "bag" against "piece": both count single items. Likely the same, but ask once.
  if (!isContainer(line.base) && !isContainer(mine.unit) && !weights[base] && !weights[own]) return { pieces: round(line.factor), sure: false };
  return null;
}

/** Buy 10, get 1 free: 25 bought → 2 free. Mirror of public._promo_free. */
export const promoFree = (quantity: number, promo?: { buy: number; free: number } | null) =>
  promo && promo.buy > 0 && promo.free > 0 && quantity > 0 ? Math.floor(quantity / promo.buy + 1e-9) * promo.free : 0;
