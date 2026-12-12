/**
 * A PasscodeHasher that runs argon2id in a worker thread (see argon2Worker.ts). If the worker
 * cannot start or fails, it falls back to hashing in-process, so a passcode can always be set
 * and checked.
 */
import { Worker } from 'node:worker_threads';
import { type Argon2Params, createInProcessHasher, DEFAULT_ARGON2_PARAMS, type PasscodeHasher } from './passcodeHash.ts';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

type Reply = { id: number; ok: true; value: unknown; engine?: string } | { id: number; ok: false; error: string };

export interface WorkerHasher extends PasscodeHasher {
  /** The implementation the worker used last ('native' or 'noble'), once it has hashed once. */
  readonly engine: string | null;
  close(): Promise<void>;
}

export function createWorkerHasher(
  source: string,
  options: { forceNoble?: boolean; fallback?: PasscodeHasher; onError?: (error: unknown) => void } = {},
): WorkerHasher {
  let worker: Worker | null = null;
  let sequence = 0;
  let engine: string | null = null;
  const pending = new Map<number, Pending>();
  const fallback = options.fallback ?? createInProcessHasher();

  const failAll = (error: Error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };

  const start = (): Worker => {
    const created = new Worker(source, { eval: true, workerData: { forceNoble: options.forceNoble === true } });
    created.unref();
    created.on('message', (reply: Reply) => {
      const entry = pending.get(reply.id);
      if (!entry) return;
      pending.delete(reply.id);
      if (reply.ok) {
        if (reply.engine) engine = reply.engine;
        entry.resolve(reply.value);
      } else {
        entry.reject(new Error(reply.error));
      }
    });
    created.on('error', (error) => {
      if (worker === created) worker = null;
      failAll(error instanceof Error ? error : new Error(String(error)));
    });
    created.on('exit', () => {
      if (worker === created) worker = null;
      failAll(new Error('The passcode worker stopped.'));
    });
    return created;
  };

  const call = (message: { op: 'hash'; passcode: string; params: Argon2Params } | { op: 'verify'; passcode: string; stored: string }) =>
    new Promise<unknown>((resolve, reject) => {
      worker ??= start();
      sequence += 1;
      pending.set(sequence, { resolve, reject });
      worker.postMessage({ id: sequence, ...message });
    });

  return {
    get engine() {
      return engine;
    },
    async hash(passcode, params = DEFAULT_ARGON2_PARAMS) {
      try {
        const value = await call({ op: 'hash', passcode, params });
        if (typeof value === 'string') return value;
        throw new Error('The passcode worker returned no hash.');
      } catch (error) {
        options.onError?.(error);
        return fallback.hash(passcode, params);
      }
    },
    async verify(passcode, stored) {
      try {
        const value = await call({ op: 'verify', passcode, stored });
        if (typeof value === 'boolean') return value;
        throw new Error('The passcode worker returned no answer.');
      } catch (error) {
        options.onError?.(error);
        return fallback.verify(passcode, stored);
      }
    },
    async close() {
      const current = worker;
      worker = null;
      await current?.terminate();
    },
  };
}
