// "Today" figures for the Live Monitor PWA (src/pages/LiveMonitorWeb.tsx).
//
// The monitor used to pull the last 1000 transactions (with user/stakeholder embeds) and filter them
// for today on the client, which wasted Supabase egress and undercounted days with >1000 rows. It now
// asks the cloud only for today's rows (total_amount, user_id, created_at) and reduces them here.

// Normalize a timestamp coming from Supabase/Postgres into a value `new Date()` parses as UTC.
// PostgREST returns timestamptz as e.g. "2026-07-13T07:00:00+00:00" (offset, no "Z"), while the
// realtime payload can be the raw "2026-07-13 07:00:00" (space, no timezone at all). Blindly
// appending "Z" to the first form produced "...+00:00Z" — an Invalid Date — which silently
// dropped every row from the "today" filter and showed Sales Today as $0.
export function normalizeCloudTimestamp(raw: string | null | undefined): string {
  if (!raw) return raw as string;
  const s = String(raw);
  // Already carries timezone info ("Z" or a numeric offset like +00:00 / -05:00): keep as-is.
  if (s.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(s)) return s.replace(' ', 'T');
  // No timezone: the value is stored as UTC, so mark it as such.
  return `${s.replace(' ', 'T')}Z`;
}

// Local midnight of the device's day, i.e. the start of "today" for the monitor.
export function localMidnight(now: Date = new Date()): Date {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d;
}

export interface MonitorStatRow {
  total_amount: number | null;
  user_id?: string | null;
  created_at?: string | null;
}

export interface MonitorStats {
  todayTotal: number;
  todayCount: number;
  activeUsers: Set<string>;
}

// Key used to count distinct staff; rows without a user count as one "unknown" user, as before.
export function monitorUserKey(userId: string | null | undefined): string {
  return userId ? String(userId) : '';
}

// Sum today's rows the same way the monitor always has: plain total_amount across every type and
// currency. Rows before `since` are ignored (the cloud query already filters, this is a safety net).
export function computeMonitorStats(rows: MonitorStatRow[], since: Date): MonitorStats {
  let todayTotal = 0;
  let todayCount = 0;
  const activeUsers = new Set<string>();
  for (const row of rows) {
    if (row.created_at && new Date(normalizeCloudTimestamp(row.created_at)) < since) continue;
    todayTotal += Number(row.total_amount) || 0;
    todayCount += 1;
    activeUsers.add(monitorUserKey(row.user_id));
  }
  return { todayTotal, todayCount, activeUsers };
}
