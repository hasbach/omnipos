// Which cloud-sync banner the POS shows (src/components/CloudSyncBanner.tsx), from GET /api/sync/status.
export interface SyncStatus {
  state: 'ok' | 'offline' | 'auth_expired' | 'not_signed_in';
  email?: string;
  cloudSync?: boolean;
  lastCloudOkAt?: string | null;
  pendingCounts?: Record<string, number>;
}

// A register that has not reached the cloud for this long gets the amber "not synced since" banner.
export const SYNC_STALE_MS = 60 * 60_000;

export type SyncBannerKind = 'none' | 'auth_expired' | 'stale';

export function syncBannerKind(status: SyncStatus | null, now: number = Date.now()): SyncBannerKind {
  if (!status || status.cloudSync === false) return 'none';
  if (status.state === 'auth_expired') return 'auth_expired';
  const last = status.lastCloudOkAt ? Date.parse(status.lastCloudOkAt) : NaN;
  if (Number.isNaN(last)) {
    // Never confirmed (e.g. first run after the update, before the first heartbeat): only warn
    // when the register is clearly not connected.
    return status.state === 'ok' ? 'none' : 'stale';
  }
  return now - last > SYNC_STALE_MS ? 'stale' : 'none';
}
