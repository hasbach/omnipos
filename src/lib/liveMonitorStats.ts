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
  type?: string;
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

// Older callers that omit type supply sales only.
export function computeMonitorStats(rows: MonitorStatRow[], since: Date): MonitorStats {
  let todayTotal = 0;
  let todayCount = 0;
  const activeUsers = new Set<string>();
  for (const row of rows) {
    if (row.type && row.type !== "sale") continue;
    if (row.created_at && new Date(normalizeCloudTimestamp(row.created_at)) < since) continue;
    todayTotal += Number(row.total_amount) || 0;
    todayCount += 1;
    activeUsers.add(monitorUserKey(row.user_id));
  }
  return { todayTotal, todayCount, activeUsers };
}

type Invoice={type:string;total_amount:number;user_id:number|string|null;user_name?:string;cash:number;paid:number};
export function summarize(rows: Invoice[], flows: {type:string;amount:number}[]) {
  const staff = new Map<number|string, {name:string; cash:number; credit:number; total:number}>();
  let sales=0,purchases=0,refunds=0,cash=0,credit=0,count=0;
  for(const row of rows){
    const amount=Number(row.total_amount);
    if(row.type==='purchase') purchases+=amount;
    if(row.type==='refund') refunds+=amount;
    if(row.type!=='sale'||amount<=0) continue;
    const paid=Math.max(0,Math.min(amount,Number(row.paid)));
    const tender=Math.min(paid,Math.max(0,Number(row.cash)));
    const person=staff.get(row.user_id) ?? {name:row.user_name||'—',cash:0,credit:0,total:0};
    person.total+=amount; person.cash+=tender; person.credit+=amount-paid;
    staff.set(row.user_id,person);
    sales+=amount; cash+=tender; credit+=amount-paid; count++;
  }
  const flow=(kind:string)=>flows.reduce((n,f)=>n+(f.type===kind?Number(f.amount):0),0);
  return {sales,purchases,refunds,cash,credit,count,staff:[...staff.values()].sort((a,b)=>b.total-a.total),inflow:flow('in'),outflow:flow('out')};
}
