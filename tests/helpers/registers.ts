// Several real registers at once, each in its own process with its own database, all talking to one local cloud
// (tests/helpers/cloudServer.ts): what two businesses, or two tills of one business, really do to each other.
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export interface Register {
  tenantId: number;
  api: (method: string, url: string, body?: any, userId?: number) => Promise<{ status: number; body: any }>;
  /** Same, but fails the test when the answer is not 200. */
  ok: (method: string, url: string, body?: any, userId?: number) => Promise<any>;
  sql: (query: string, ...params: any[]) => Promise<any[]>;
  /** One full sync round (push, pull, online monitor), with every pull due. */
  sync: () => Promise<void>;
  close: () => Promise<void>;
}

/** `script`: another version's registerProcess.ts; `dir`: an existing register folder to open. */
export async function startRegister(cloudUrl: string, email: string, password: string, other: { script?: string; dir?: string } = {}): Promise<Register> {
  const file = other.script || fileURLToPath(new URL('./registerProcess.ts', import.meta.url));
  const child: ChildProcess = fork(file, [], { env: { ...process.env, SUPABASE_URL: cloudUrl, ...(other.dir ? { OMNIPOS_TEST_DIR: other.dir } : {}) }, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = '';
  child.stdout?.on('data', (d) => { output += d; });
  child.stderr?.on('data', (d) => { output += d; });
  let next = 0;
  const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  child.on('message', (m: any) => {
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) w?.reject(new Error(m.error)); else w?.resolve(m.value);
  });
  child.on('exit', () => { for (const w of waiting.values()) w.reject(new Error('register stopped: ' + output.slice(-2000))); waiting.clear(); });
  const call = (op: string, args: any = {}) => new Promise<any>((resolve, reject) => { const id = ++next; waiting.set(id, { resolve, reject }); child.send({ id, op, ...args }); });
  const { tenantId } = await call('login', { email, password });
  const api: Register['api'] = (method, url, body, userId) => call('api', { method, url, body, userId });
  return {
    tenantId, api,
    ok: async (method, url, body, userId) => {
      const r = await api(method, url, body, userId);
      if (r.status !== 200) throw new Error(`${method} ${url} ${JSON.stringify(body)?.slice(0, 300)} -> ${r.status} ${JSON.stringify(r.body)}`);
      return r.body;
    },
    sql: (query, ...params) => call('sql', { query, params }),
    sync: () => call('sync'),
    close: async () => { await call('close').catch(() => {}); child.kill(); },
  };
}
