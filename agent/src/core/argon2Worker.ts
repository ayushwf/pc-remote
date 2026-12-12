/**
 * Worker thread that hashes and checks passcodes, so the ~0.5 s of pure-JavaScript argon2id never
 * blocks the PC app's main thread. Bundled into a string at build time (see scripts/build.mjs) and
 * started with `new Worker(source, { eval: true })`, so it needs no file of its own in the app.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { type Argon2Params, createArgon2Engine, hashPasscodeSync, verifyPasscodeSync } from './passcodeHash.ts';

type Request =
  | { id: number; op: 'hash'; passcode: string; params: Argon2Params }
  | { id: number; op: 'verify'; passcode: string; stored: string };

const forceNoble = (workerData as { forceNoble?: boolean } | null)?.forceNoble === true;
const engine = createArgon2Engine(forceNoble ? { native: null } : {});

parentPort?.on('message', (request: Request) => {
  try {
    const value = request.op === 'hash' ? hashPasscodeSync(request.passcode, request.params, engine) : verifyPasscodeSync(request.passcode, request.stored, engine);
    parentPort?.postMessage({ id: request.id, ok: true, value, engine: engine.kind });
  } catch (error) {
    parentPort?.postMessage({ id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
