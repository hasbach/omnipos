import { db } from './db.js';
import { APP_VERSION } from './appVersion.js';
import type { SupabaseClient } from '@supabase/supabase-js';

// "Is this register still reaching the cloud?" (2026-12-02, Tasty incident: a register stopped
// syncing on 18 Nov and nobody noticed for two weeks; the new PC only got data up to that day).
//
// Every HEARTBEAT_INTERVAL_MS a register that has a live cloud session writes its own version to its
// tenants row. The cloud's set_synced_at trigger stamps tenants.synced_at on every update, so that
// column becomes "a register of this business last reached the cloud at", read by the Live Monitor and
// the Super Admin page. No cloud migration is needed: current_version is not a protected column.
//
// A successful heartbeat is also recorded locally (sync_health, a local-only table) so the POS can say
// "not synced since <time>" even after a restart or an offline sign-in, when the in-memory sync
// timers are empty.
export const HEARTBEAT_INTERVAL_MS = 10 * 60_000;
// Failed heartbeats are retried sooner, so the banner clears soon after the connection returns.
export const HEARTBEAT_RETRY_MS = 60_000;

function ensureTable() {
  db.exec(`CREATE TABLE IF NOT EXISTS sync_health (
    tenant_id INTEGER PRIMARY KEY,
    last_cloud_ok_at TEXT
  )`);
}

let lastAttempt: { key: string; at: number; ok: boolean } | null = null;

/** Test hook. */
export function __resetHeartbeatForTests() { lastAttempt = null; }

export function recordCloudOk(localId: number, at: number = Date.now()): void {
  ensureTable();
  db.prepare(`INSERT INTO sync_health (tenant_id, last_cloud_ok_at) VALUES (?, ?)
              ON CONFLICT(tenant_id) DO UPDATE SET last_cloud_ok_at = excluded.last_cloud_ok_at`)
    .run(localId, new Date(at).toISOString());
}

/** ISO time this register last confirmed it reached the cloud, or null if never. */
export function getLastCloudOk(localId: number): string | null {
  ensureTable();
  const row = db.prepare('SELECT last_cloud_ok_at FROM sync_health WHERE tenant_id = ?').get(localId) as any;
  return row?.last_cloud_ok_at ?? null;
}

/**
 * Sends the heartbeat when due. Never throws; a failure only means the next attempt comes sooner.
 * Returns true when a heartbeat was sent and accepted.
 */
export async function maybeHeartbeat(
  session: { localId: number; globalId: string | null; client: SupabaseClient } | null,
  now: number = Date.now()
): Promise<boolean> {
  if (!session || !session.globalId) return false;
  const key = `${session.localId}:${session.globalId}`;
  if (lastAttempt && lastAttempt.key === key) {
    const wait = lastAttempt.ok ? HEARTBEAT_INTERVAL_MS : HEARTBEAT_RETRY_MS;
    if (now - lastAttempt.at < wait) return false;
  }
  lastAttempt = { key, at: now, ok: false };
  try {
    const { error } = await session.client
      .from('tenants')
      .update({ current_version: APP_VERSION })
      .eq('global_id', session.globalId);
    if (error) return false;
    lastAttempt.ok = true;
    recordCloudOk(session.localId, Date.now());
    return true;
  } catch {
    return false;
  }
}
