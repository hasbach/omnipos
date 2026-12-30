/**
 * Case-, diacritic- and Arabic-variant-insensitive normalisation (alef/hamza forms, ya/alef-maqsura,
 * taa marbuta, tashkeel, tatweel; Arabic-Indic digits -> ASCII). Same idea as import/fields.normalizeHeader
 * but keeps punctuation (phone numbers) and does not strip the definite article.
 */
export function normalizeSearch(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  let s = String(raw).toLowerCase();
  s = s.normalize('NFD').replace(/[̀-ͯ]/g, ''); // latin accents
  s = s.replace(/[ً-ٰٟـ]/g, ''); // tashkeel + tatweel
  s = s.replace(/[آأإٱ]/g, 'ا'); // alef variants -> alef
  s = s.replace(/[ىئ]/g, 'ي'); // alef maqsura / hamza-on-ya -> ya
  s = s.replace(/ة/g, 'ه'); // taa marbuta -> ha
  s = s.replace(/ؤ/g, 'و'); // hamza-on-waw -> waw
  s = s.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  return s.replace(/\s+/g, ' ').trim();
}
