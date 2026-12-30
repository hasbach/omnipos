// One register of tests/helpers/registers.ts: the real routes and sync engine, driven over process messages.
import { createTestApp, type TestApp } from './testApp.js';

let app: TestApp, tenantId: number, sync: any, inbox: any, session: any;
let clock = Date.now();
const ops: Record<string, (m: any) => Promise<any>> = {
  async login({ email, password }) {
    app = await createTestApp();
    [sync, inbox, session] = await Promise.all([import('../../server/sync.js'), import('../../server/monitorInbox.js'), import('../../server/session.js')]);
    const r = await app.api('POST', '/api/auth/login', { body: { email, password } });
    if (r.status !== 200) throw new Error('login: ' + JSON.stringify(r.body));
    tenantId = session.getActiveSession().localId;
    return { tenantId };
  },
  api: ({ method, url, body, userId }) => app.api(method, url, { tenantId, userId, body }),
  sql: async ({ query, params }) => { const s = app.db.prepare(query); return s.reader ? s.all(...params) : [s.run(...params)]; },
  async sync() {
    clock += 10 * 60_000; // every pull is due again
    await sync.runSyncCycleAt(clock);
    inbox.resetMonitorInbox();
    await inbox.checkMonitorInbox(session.getActiveSession());
    return null;
  },
  async close() { await app.close(); return null; },
};
process.on('message', async (m: any) => {
  try { process.send!({ id: m.id, value: await ops[m.op](m) }); }
  catch (e: any) { process.send!({ id: m.id, error: String(e?.stack || e) }); }
});
