// Index-usable ("sargable") local-day filters.
//
// Reports compare local calendar days: date(created_at,'localtime') BETWEEN @from AND @to. Wrapping
// the column in date() means SQLite can't use the (tenant_id, created_at) index, so every report —
// even "today" — walks the tenant's whole live + archived history. The helpers below pair that exact
// predicate with a padded range on the raw stored text (UTC 'YYYY-MM-DD HH:MM:SS'), which the index
// can serve. The exact predicate is kept, so the rows returned are unchanged: the padded range is a
// strict superset of every row whose local day is in range.
//
// Padding: a local day D spans UTC D-1 10:00 (UTC+14) .. D+1 12:00 (UTC-12). Two days either side
// also covers stored values carrying their own UTC offset ('...+03:00'). A bound that isn't a plain,
// real YYYY-MM-DD day gets no padding (the raw bound always matches), so odd inputs behave as before.
//
// Stored values must start with their YYYY-MM-DD date, as every writer does (SQLite CURRENT_TIMESTAMP,
// synced ISO strings with 'T'/'Z'/offset/fractions). The one shape date() accepts that the raw range
// can't cover is a bare Julian-day number ('2461000.5'), which nothing stores in created_at.

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function shiftDay(day: unknown, deltaDays: number): string | null {
  if (typeof day !== "string") return null;
  const m = DAY_RE.exec(day);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const t = new Date(0);
  t.setUTCFullYear(y, mo - 1, d);
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null; // e.g. 2026-02-30
  t.setUTCDate(t.getUTCDate() + deltaDays);
  const out = t.toISOString().slice(0, 10);
  return DAY_RE.test(out) ? out : null;
}

/** Raw lower bound (inclusive) for rows whose local day is >= `day`. */
export function utcFloor(day: unknown): string {
  return shiftDay(day, -2) ?? "";
}

/** Raw upper bound (exclusive) for rows whose local day is <= `day`. */
export function utcCeil(day: unknown): string {
  return shiftDay(day, 3) ?? "￿";
}

/** `(col >= ? AND col < ? AND date(col,'localtime') BETWEEN ? AND ?)` — bind with localDayRangeParams(from, to). */
export function localDayRange(col: string): string {
  return `(${col} >= ? AND ${col} < ? AND date(${col},'localtime') BETWEEN ? AND ?)`;
}

export function localDayRangeParams(from: string, to: string): string[] {
  return [utcFloor(from), utcCeil(to), from, to];
}
