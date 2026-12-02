// Cloud-side "is the register still syncing?" check for the Live Monitor and the Super Admin page.
//
// From HEARTBEAT_MIN_VERSION on, every register with a live cloud session updates its tenants row every
// 10 minutes (server/syncHealth.ts), and the cloud trigger stamps tenants.synced_at. Older registers
// only touch the row at sign-in, so for them synced_at says nothing about sync health: report
// 'unknown' instead of a false alarm.
export const HEARTBEAT_MIN_VERSION = '1.14.2';
// Live Monitor: long enough that a normal night closure doesn't trip it, short enough to catch a
// dead register the next day.
export const MONITOR_STALE_MS = 12 * 60 * 60_000;
// Super Admin: flag a business whose registers haven't synced for a day.
export const ADMIN_STALE_MS = 24 * 60 * 60_000;

export function compareVersions(a: string, b: string): number {
  const pa = String(a || '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

export type RegisterSync =
  | { kind: 'unknown' }
  | { kind: 'ok' | 'stale'; lastAt: string };

export function registerSync(
  tenant: { synced_at?: string | null; current_version?: string | null },
  staleMs: number,
  now: number = Date.now()
): RegisterSync {
  if (!tenant.current_version || compareVersions(tenant.current_version, HEARTBEAT_MIN_VERSION) < 0) return { kind: 'unknown' };
  if (!tenant.synced_at) return { kind: 'unknown' };
  // Postgres text form ("2026-11-18 18:32:08.617452+00") has a space and an hour-only offset, which
  // Date.parse rejects; PostgREST JSON ("...T...+00:00") is fine. Normalize both to ISO.
  const raw = String(tenant.synced_at).trim().replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  const iso = /(Z|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw}Z`;
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return { kind: 'unknown' };
  return { kind: now - at > staleMs ? 'stale' : 'ok', lastAt: new Date(at).toISOString() };
}
