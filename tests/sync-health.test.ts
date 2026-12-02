// "Not synced since" alert (2026-12-02, Tasty incident): a register stopped reaching the cloud on
// 18 Nov and nobody noticed for two weeks. Covers the register heartbeat (server/syncHealth.ts), the
// persisted last-contact time on /api/sync/status, the POS banner decision (src/lib/syncBanner.ts)
// and the cloud-side staleness check used by the Live Monitor / Super Admin (src/lib/registerHealth.ts).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestApp, seedTenant } from "./helpers/testApp.js";
import { syncBannerKind, SYNC_STALE_MS } from "../src/lib/syncBanner.js";
import { registerSync, compareVersions, MONITOR_STALE_MS, HEARTBEAT_MIN_VERSION } from "../src/lib/registerHealth.js";

let app: Awaited<ReturnType<typeof createTestApp>>;
let health: typeof import("../server/syncHealth.js");
let tenant: number;
const GID = "bbbbbbbb-0000-4000-8000-000000000001";

type Call = { table: string; update?: any; eq?: [string, any] };
let calls: Call[] = [];
let fail: "error" | "throw" | null = null;
const fakeClient: any = {
  from(table: string) {
    const c: Call = { table };
    const q: any = {
      update(v: any) { c.update = v; return q; },
      eq(col: string, v: any) { c.eq = [col, v]; return q; },
      then(resolve: any, reject: any) {
        calls.push(c);
        if (fail === "throw") return Promise.reject(new Error("fetch failed")).then(resolve, reject);
        return Promise.resolve({ error: fail === "error" ? { message: "nope" } : null }).then(resolve, reject);
      },
    };
    return q;
  },
};
const sess = () => ({ localId: tenant, globalId: GID, client: fakeClient });

before(async () => {
  app = await createTestApp();
  health = await import("../server/syncHealth.js");
  tenant = seedTenant(app.db, "Tasty Test", "tasty@example.com");
  app.db.prepare("UPDATE tenants SET global_id = ? WHERE id = ?").run(GID, tenant);
});
after(async () => { await app.close(); });
beforeEach(() => {
  calls = [];
  fail = null;
  health.__resetHeartbeatForTests();
  app.db.exec("CREATE TABLE IF NOT EXISTS sync_health (tenant_id INTEGER PRIMARY KEY, last_cloud_ok_at TEXT); DELETE FROM sync_health");
});

test("heartbeat writes the register version to its own tenants row and records the contact locally", async () => {
  const t0 = Date.parse("2026-12-02T10:00:00Z");
  assert.equal(await health.maybeHeartbeat(sess(), t0), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].table, "tenants");
  assert.ok(calls[0].update.current_version, "sends current_version (the cloud trigger stamps synced_at)");
  assert.deepEqual(Object.keys(calls[0].update), ["current_version"], "touches no protected column");
  assert.deepEqual(calls[0].eq, ["global_id", GID]);
  assert.ok(health.getLastCloudOk(tenant));
});

test("heartbeat is throttled to one per 10 minutes, and a failure retries after a minute", async () => {
  const t0 = Date.parse("2026-12-02T10:00:00Z");
  await health.maybeHeartbeat(sess(), t0);
  assert.equal(await health.maybeHeartbeat(sess(), t0 + 5 * 60_000), false);
  assert.equal(calls.length, 1, "no request inside the interval");
  assert.equal(await health.maybeHeartbeat(sess(), t0 + health.HEARTBEAT_INTERVAL_MS), true);
  assert.equal(calls.length, 2);

  fail = "throw"; // offline
  const t1 = t0 + 2 * health.HEARTBEAT_INTERVAL_MS;
  const before = health.getLastCloudOk(tenant);
  assert.equal(await health.maybeHeartbeat(sess(), t1), false, "never throws");
  assert.equal(health.getLastCloudOk(tenant), before, "a failed heartbeat does not count as contact");
  assert.equal(await health.maybeHeartbeat(sess(), t1 + 30_000), false, "waits before retrying");
  fail = "error";
  assert.equal(await health.maybeHeartbeat(sess(), t1 + health.HEARTBEAT_RETRY_MS), false);
  fail = null;
  assert.equal(await health.maybeHeartbeat(sess(), t1 + 2 * health.HEARTBEAT_RETRY_MS), true, "recovers once back online");
});

test("no heartbeat without a cloud session", async () => {
  assert.equal(await health.maybeHeartbeat(null), false);
  assert.equal(await health.maybeHeartbeat({ localId: tenant, globalId: null, client: fakeClient }), false);
  assert.equal(calls.length, 0);
});

test("/api/sync/status reports the persisted last cloud contact (survives restarts / offline sign-in)", async () => {
  let st = await app.api("GET", "/api/sync/status", { tenantId: tenant });
  assert.equal(st.status, 200);
  assert.equal(st.body.state, "not_signed_in");
  assert.equal(st.body.cloudSync, true);
  assert.equal(st.body.lastCloudOkAt, null);
  assert.equal(syncBannerKind(st.body), "stale", "signed in offline and never synced: warn");

  health.recordCloudOk(tenant, Date.parse("2026-11-18T18:32:00Z"));
  st = await app.api("GET", "/api/sync/status", { tenantId: tenant });
  assert.equal(st.body.lastCloudOkAt, "2026-11-18T18:32:00.000Z");
  assert.equal(syncBannerKind(st.body, Date.parse("2026-12-01T12:00:00Z")), "stale");
});

test("accounts that never sync (demo seed) get no sync warning", async () => {
  const existing = app.db.prepare("SELECT id FROM tenants WHERE email = 'demo@example.com'").get() as any;
  const demo = existing ? existing.id : seedTenant(app.db, "Demo", "demo@example.com");
  const st = await app.api("GET", "/api/sync/status", { tenantId: demo });
  assert.equal(st.body.cloudSync, false);
  assert.equal(syncBannerKind(st.body), "none");
});

test("POS banner decision", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const recent = new Date(now - 5 * 60_000).toISOString();
  const old = new Date(now - SYNC_STALE_MS - 1).toISOString();
  assert.equal(syncBannerKind(null, now), "none");
  assert.equal(syncBannerKind({ state: "ok", lastCloudOkAt: recent }, now), "none");
  assert.equal(syncBannerKind({ state: "offline", lastCloudOkAt: recent }, now), "none", "a short blip is not alarming");
  assert.equal(syncBannerKind({ state: "offline", lastCloudOkAt: old }, now), "stale");
  assert.equal(syncBannerKind({ state: "ok", lastCloudOkAt: old }, now), "stale", "session alive but the cloud is unreachable");
  assert.equal(syncBannerKind({ state: "ok", lastCloudOkAt: null }, now), "none", "first run after the update, heartbeat not sent yet");
  assert.equal(syncBannerKind({ state: "not_signed_in", lastCloudOkAt: null }, now), "stale");
  assert.equal(syncBannerKind({ state: "auth_expired", lastCloudOkAt: recent }, now), "auth_expired");
  assert.equal(syncBannerKind({ state: "not_signed_in", cloudSync: false, lastCloudOkAt: null }, now), "none", "super admin / demo never sync");
});

test("cloud-side register staleness (Live Monitor / Super Admin)", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  assert.ok(compareVersions("1.14.10", "1.14.2") > 0);
  assert.ok(compareVersions("1.14.1", HEARTBEAT_MIN_VERSION) < 0);
  assert.equal(compareVersions("1.14.2", "1.14.2"), 0);
  // Older registers only touch the row at sign-in: never a false alarm.
  assert.deepEqual(registerSync({ current_version: "1.14.1", synced_at: "2026-11-18 18:32:00+00" }, MONITOR_STALE_MS, now), { kind: "unknown" });
  assert.deepEqual(registerSync({ current_version: HEARTBEAT_MIN_VERSION, synced_at: null }, MONITOR_STALE_MS, now), { kind: "unknown" });
  const stale = registerSync({ current_version: "1.15.0", synced_at: "2026-11-18 18:32:08.617452+00" }, MONITOR_STALE_MS, now);
  assert.equal(stale.kind, "stale");
  assert.equal((stale as any).lastAt, "2026-11-18T18:32:08.617Z");
  assert.equal(registerSync({ current_version: "1.15.0", synced_at: "2026-12-02T11:55:00Z" }, MONITOR_STALE_MS, now).kind, "ok");
  assert.equal(registerSync({ current_version: "1.15.0", synced_at: "2026-12-02 11:55:00" }, MONITOR_STALE_MS, now).kind, "ok", "timestamp without zone is UTC");
});
