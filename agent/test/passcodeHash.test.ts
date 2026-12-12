/**
 * argon2id where the runtime has no working built-in argon2 (Electron's Node is built on
 * BoringSSL: `crypto.argon2Sync` exists but throws "Argon2 algorithm not supported"), and the
 * worker thread that keeps the PC app's main thread free while hashing.
 */
import path from 'node:path';
import { type RequestOrigin, openUnlockReply, sealUnlockRequest, unlockGrantSchema } from '@pc-remote/shared';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MemoryPasscodeStore, PasscodeManager } from '../src/core/passcode.ts';
import {
  builtInArgon2,
  createArgon2Engine,
  createInProcessHasher,
  hashPasscodeSync,
  type NativeArgon2,
  verifyPasscodeSync,
} from '../src/core/passcodeHash.ts';
import { createWorkerHasher, type WorkerHasher } from '../src/core/passcodeWorker.ts';

/** What Electron's built-in argon2 does. */
const electronLikeArgon2: NativeArgon2 = () => {
  throw new Error('Argon2 algorithm not supported');
};
/** "2580", hashed with Node's built-in argon2id and the default parameters. */
const NODE_HASH_OF_2580 = '$argon2id$v=19$m=19456,t=3,p=1$S8uLDig641XevKSTvTmGtw$+GTuM32hY8gof0XW/T8r1e26rkGZnkFd+HXYGDylb4Q';
const CHEAP = { m: 256, t: 1, p: 1 };
const DEVICE = 'device-a';
const ALICE: RequestOrigin = { userId: 'alice', sessionId: 'alice-phone' };

async function unlockWith(manager: PasscodeManager, pin: string) {
  const { request, channel } = await sealUnlockRequest(manager.publicKey ?? '', DEVICE, { pin, ts: Date.now() });
  const answer = await manager.unlock(request, ALICE, DEVICE);
  return answer.sealed ? { outcome: answer.outcome, grant: unlockGrantSchema.parse(await openUnlockReply(channel, answer.sealed)) } : { outcome: answer.outcome };
}

describe('when the built-in argon2 throws "not supported" (Electron)', () => {
  it('sets, checks and changes the passcode with the pure-JavaScript argon2id', async () => {
    const onFallback = vi.fn();
    const engine = createArgon2Engine({ native: electronLikeArgon2, onFallback });
    const manager = new PasscodeManager({ store: new MemoryPasscodeStore(), argon2: CHEAP, hasher: createInProcessHasher(engine) });
    await manager.init();

    await manager.set('482915');
    expect(engine.kind).toBe('noble');
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.calls[0]?.[0]).toMatchObject({ message: 'Argon2 algorithm not supported' });

    expect((await unlockWith(manager, '000000')).outcome).toBe('wrong');
    const unlocked = await unlockWith(manager, '482915');
    expect(unlocked.outcome).toBe('ok');
    expect(manager.gate({ ...ALICE, token: unlocked.grant?.token ?? null })).toEqual({ ok: true });

    await expect(manager.set('111111', '999999')).rejects.toThrow('current passcode is not correct');
    await manager.set('111111', '482915');
    expect((await unlockWith(manager, '482915')).outcome).toBe('wrong');
    expect((await unlockWith(manager, '111111')).outcome).toBe('ok');
    expect(onFallback).toHaveBeenCalledTimes(1); // tried once, then noble only
  });

  it('keeps hashes interchangeable: same parameters, same output with either implementation', async () => {
    const noble = createArgon2Engine({ native: electronLikeArgon2 });
    const native = createArgon2Engine({ native: builtInArgon2 });
    // A hash made by the installed app (noble) verifies in plain Node, and the other way round.
    const fromNoble = await createInProcessHasher(noble).hash('2580');
    expect(fromNoble).toMatch(/^\$argon2id\$v=19\$m=19456,t=3,p=1\$/);
    expect(verifyPasscodeSync('2580', fromNoble, native)).toBe(true);
    expect(await createInProcessHasher(noble).verify('2580', NODE_HASH_OF_2580)).toBe(true);
    expect(await createInProcessHasher(noble).verify('2581', NODE_HASH_OF_2580)).toBe(false);
    expect(verifyPasscodeSync('2580', hashPasscodeSync('2580', CHEAP, native), noble)).toBe(true);
  });

  it('refuses stored hashes with absurd parameters instead of trying them', async () => {
    const hasher = createInProcessHasher(createArgon2Engine({ native: null }));
    const huge = NODE_HASH_OF_2580.replace('m=19456', 'm=9999999');
    expect(await hasher.verify('2580', huge)).toBe(false);
    expect(await hasher.verify('2580', 'not a hash')).toBe(false);
  });
});

describe('argon2id in a worker thread (as the PC app runs it)', () => {
  let source = '';
  const hashers: WorkerHasher[] = [];

  beforeAll(async () => {
    // The same bundle scripts/build.mjs embeds in the app.
    const bundle = await build({
      entryPoints: [path.resolve(import.meta.dirname, '../src/core/argon2Worker.ts')],
      outfile: 'argon2Worker.js',
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      logLevel: 'silent',
    });
    source = bundle.outputFiles[0]?.text ?? '';
  });

  afterAll(async () => {
    for (const hasher of hashers) await hasher.close();
  });

  it('hashes and checks off the main thread, with noble as in Electron, keeping this thread free', async () => {
    const hasher = createWorkerHasher(source, { forceNoble: true });
    hashers.push(hasher);
    let last = Date.now();
    let longestPause = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      longestPause = Math.max(longestPause, now - last);
      last = now;
    }, 5);
    try {
      const stored = await hasher.hash('2580');
      expect(stored).toMatch(/^\$argon2id\$v=19\$m=19456,t=3,p=1\$/);
      expect(await hasher.verify('2580', stored)).toBe(true);
      expect(await hasher.verify('2581', stored)).toBe(false);
      expect(await hasher.verify('2580', NODE_HASH_OF_2580)).toBe(true);
    } finally {
      clearInterval(timer);
    }
    expect(hasher.engine).toBe('noble');
    // Four pure-JavaScript argon2id runs (~2 s): this thread never stalled for long.
    expect(longestPause).toBeLessThan(250);
  });

  it('drives the passcode manager', async () => {
    const hasher = createWorkerHasher(source, { forceNoble: true });
    hashers.push(hasher);
    const manager = new PasscodeManager({ store: new MemoryPasscodeStore(), argon2: CHEAP, hasher });
    await manager.init();
    await manager.set('482915');
    expect((await unlockWith(manager, '482915')).outcome).toBe('ok');
    expect((await unlockWith(manager, '000000')).outcome).toBe('wrong');
  });

  it('falls back to hashing in-process if the worker cannot run', async () => {
    const onError = vi.fn();
    const hasher = createWorkerHasher('throw new Error("worker broke")', { onError, fallback: createInProcessHasher(createArgon2Engine({ native: null })) });
    hashers.push(hasher);
    const stored = await hasher.hash('2580', CHEAP);
    expect(await hasher.verify('2580', stored)).toBe(true);
    expect(onError).toHaveBeenCalled();
  });
});
