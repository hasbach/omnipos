import { getActiveSession } from './session.js';

export type CloudResult<T> = { ok: true; value: T } | { ok: false; reason: 'offline' | 'failed'; error?: unknown };

export class CloudTimeoutError extends Error {
  constructor() { super('Cloud call timed out'); this.name = 'CloudTimeoutError'; }
}

export function withTimeout<T>(p: PromiseLike<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new CloudTimeoutError()), ms);
    Promise.resolve(p).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

type RpcCaller = (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown; status?: number }>;
let rpcCaller: RpcCaller | null = null;
export function __setRpcCaller(fn: RpcCaller | null): void { rpcCaller = fn; }

export async function callRpc<T>(tenantId: number, fn: string, args: Record<string, unknown>, { timeoutMs = 10000 } = {}): Promise<CloudResult<T>> {
  const session = getActiveSession();
  if (!session || session.localId !== tenantId) return { ok: false, reason: 'offline' };
  try {
    const result = await withTimeout(rpcCaller ? rpcCaller(fn, args) : session.client.rpc(fn, args), timeoutMs);
    // No answer at all (no internet, server unreachable) comes back as an error with status 0, not as an exception.
    if (result.error) return { ok: false, reason: (result as { status?: number }).status === 0 ? 'offline' : 'failed', error: result.error };
    return { ok: true, value: result.data as T };
  } catch (error) {
    return { ok: false, reason: 'offline', error };
  }
}
