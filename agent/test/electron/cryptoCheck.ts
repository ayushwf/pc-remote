/**
 * The passcode crypto, run exactly as the PC app uses it, inside the real Electron runtime.
 * Electron's Node is built on BoringSSL rather than OpenSSL, and some algorithms behave
 * differently there (2.0.0 shipped with a built-in argon2 that throws "not supported").
 *
 * Bundled and run by `npm run check:electron-crypto` (scripts/electron-crypto-check.mjs), both as
 * Electron's Node (ELECTRON_RUN_AS_NODE) and as a real Electron main process; the Windows
 * installer workflow runs it before building. Exit code 0 = every check passed.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { App } from 'electron';
import {
  createUnlockKeyPair,
  openUnlockReply,
  openUnlockRequest,
  type RequestOrigin,
  sealUnlockReply,
  sealUnlockRequest,
  fromBase64url,
  hkdfSha256,
  toBase64url,
  unlockGrantSchema,
  unlockKdf,
  unlockKeyFingerprint,
} from '@pc-remote/shared';
import { MemoryPasscodeStore, PasscodeManager } from '../../src/core/passcode.ts';
import { builtInArgon2, createArgon2Engine, createInProcessHasher } from '../../src/core/passcodeHash.ts';
import { createWorkerHasher } from '../../src/core/passcodeWorker.ts';

/** The bundled passcode worker, as embedded in the app (see scripts/build.mjs). */
declare const __PCREMOTE_ARGON2_WORKER__: string;

/** "2580" hashed by Node's built-in argon2id (OpenSSL) with the app's default parameters. */
const NODE_HASH_OF_2580 = '$argon2id$v=19$m=19456,t=3,p=1$S8uLDig641XevKSTvTmGtw$+GTuM32hY8gof0XW/T8r1e26rkGZnkFd+HXYGDylb4Q';

/** A throwaway key pair, and an unlock request for it sealed by plain Node (as a phone would). */
const SEALED_ELSEWHERE = {
  keys: {
    publicKey: 'BLORYOTDfyw6rc5BfUyQvOV_h4y-NZIm8jP7QDJTJzpC3VoO4QGpBQxccqVCOOE3--sxLoRXkjDR3crk3XGBnY4',
    privateKey:
      'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQguj1DPt9Fa0KHztRnOf02VWVmuhOAX1VBBYOMj8Nb03ShRANCAASzkWDkw38sOq3OQX1MkLzlf4eMvjWSJvIz-0AyUyc6Qt1aDuEBqQUMXHKlQjjhN_vrMS6EV5Iw0d3K5N1xgZ2O',
  },
  deviceId: 'fixture-device',
  request: {
    epk: 'BG-ipT_e26S4COg-jiP49gOUzME0HsnmXhdNP8OyLKmeVKh5eOp2QkGQAnjQI1fV9Ntz_tpzSXHZl3IvvljKq8w',
    iv: '091HGH9NX7J7V3B5',
    ct: 'q9FcIZunRuFCnxyK0tbra96o9HFlsTmOuy2emnIDtk9WA-1_UQ',
  },
};

const ORIGIN: RequestOrigin = { userId: 'user', sessionId: 'session' };

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}
const results: Array<{ name: string; ok: boolean; detail: string }> = [];

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function check(name: string, fn: () => Promise<string | undefined> | string | undefined): Promise<void> {
  try {
    results.push({ name, ok: true, detail: (await fn()) ?? '' });
  } catch (error) {
    results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
}

async function run(): Promise<number> {
  const tls = process.versions.boringssl ? 'BoringSSL' : `OpenSSL ${process.versions.openssl ?? '?'}`;
  print(`Runtime: Electron ${process.versions.electron ?? '(none, plain Node)'}, Node ${process.versions.node}, ${tls}, process type ${process.type ?? 'node'}`);

  await check('node:crypto: randomBytes, SHA-256, timingSafeEqual, randomUUID', () => {
    const token = randomBytes(32).toString('base64url');
    assert(token.length === 43, 'randomBytes/base64url');
    const digest = createHash('sha256').update('pc-remote').digest('hex');
    assert(digest === createHash('sha256').update('pc-remote').digest('hex') && digest.length === 64, 'sha256');
    assert(timingSafeEqual(Buffer.from('abc'), Buffer.from('abc')), 'timingSafeEqual');
    assert(/^[0-9a-f-]{36}$/.test(randomUUID()), 'randomUUID');
    return undefined;
  });

  await check('globals the app relies on: structuredClone, btoa/atob, getRandomValues', () => {
    const copy = structuredClone({ a: [1, { b: 2 }] });
    assert(copy.a[1] !== undefined && JSON.stringify(copy) === '{"a":[1,{"b":2}]}', 'structuredClone');
    assert(atob(btoa('pc-remote')) === 'pc-remote', 'btoa/atob');
    assert(globalThis.crypto.getRandomValues(new Uint8Array(16)).some((byte) => byte !== 0), 'getRandomValues');
    return undefined;
  });

  await check('HMAC-based HKDF fallback (RFC 5869 test case 1)', async () => {
    const hex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (byte) => parseInt(byte, 16));
    const okm = await hkdfSha256(hex('0b'.repeat(22)), hex('000102030405060708090a0b0c'), hex('f0f1f2f3f4f5f6f7f8f9'), 42);
    assert(
      Buffer.from(okm).toString('hex') === '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
      'wrong output',
    );
    return undefined;
  });

  await check('built-in argon2 (for information: Electron is expected to refuse it)', () => {
    if (!builtInArgon2) return 'not present: the app uses @noble/hashes';
    try {
      builtInArgon2('argon2id', { message: Buffer.from('x'), nonce: randomBytes(16), parallelism: 1, tagLength: 32, memory: 64, passes: 1 });
      return 'works';
    } catch (error) {
      return `throws "${error instanceof Error ? error.message : String(error)}": the app falls back to @noble/hashes`;
    }
  });

  await check('in-process hasher: hash and verify with the default parameters', async () => {
    const engine = createArgon2Engine();
    const hasher = createInProcessHasher(engine);
    const stored = await hasher.hash('2580');
    assert(stored.startsWith('$argon2id$v=19$m=19456,t=3,p=1$'), `unexpected hash ${stored}`);
    assert(await hasher.verify('2580', stored), 'the right passcode was refused');
    assert(!(await hasher.verify('2581', stored)), 'a wrong passcode was accepted');
    return `engine: ${engine.kind}`;
  });

  await check('a hash made by Node (OpenSSL) verifies here: identical output', async () => {
    const hasher = createInProcessHasher();
    assert(await hasher.verify('2580', NODE_HASH_OF_2580), 'the Node hash did not verify');
    assert(!(await hasher.verify('2581', NODE_HASH_OF_2580)), 'a wrong passcode verified');
    return undefined;
  });

  await check('worker-thread hasher, as the app runs it', async () => {
    const hasher = createWorkerHasher(__PCREMOTE_ARGON2_WORKER__, {
      onError: (error) => {
        throw error instanceof Error ? error : new Error(String(error));
      },
    });
    try {
      const started = Date.now();
      const stored = await hasher.hash('2580');
      assert(await hasher.verify('2580', stored), 'the right passcode was refused');
      assert(!(await hasher.verify('2581', stored)), 'a wrong passcode was accepted');
      assert(await hasher.verify('2580', NODE_HASH_OF_2580), 'the Node hash did not verify');
      return `engine in the worker: ${hasher.engine ?? '?'}, 4 runs in ${Date.now() - started} ms`;
    } finally {
      await hasher.close();
    }
  });

  await check('WebCrypto: ECDH P-256 key pair, exported raw + PKCS#8', async () => {
    const keys = await createUnlockKeyPair();
    assert(fromBase64url(keys.publicKey).length === 65, 'public key size');
    assert(fromBase64url(keys.privateKey).length > 100, 'private key size');
    return `security code ${await unlockKeyFingerprint(keys.publicKey)}`;
  });

  await check('unlock request and reply round trip (ECDH + HKDF + AES-GCM)', async () => {
    const keys = await createUnlockKeyPair();
    const { request, channel } = await sealUnlockRequest(keys.publicKey, 'device', { pin: '482915', ts: 1 });
    assert(!JSON.stringify(request).includes('482915'), 'the passcode is visible in the request');
    const opened = await openUnlockRequest(keys, 'device', request);
    assert(JSON.stringify(opened.payload) === JSON.stringify({ pin: '482915', ts: 1 }), 'wrong payload');
    const reply = await sealUnlockReply(opened.channel, { token: 't', expiresIn: 1 });
    assert(JSON.stringify(await openUnlockReply(channel, reply)) === JSON.stringify({ token: 't', expiresIn: 1 }), 'wrong reply');
    return `key derivation: ${unlockKdf === 'webcrypto' ? 'WebCrypto HKDF' : 'HMAC-based HKDF fallback'}`;
  });

  await check('opens a request sealed by another runtime (plain Node, like a phone)', async () => {
    const opened = await openUnlockRequest(SEALED_ELSEWHERE.keys, SEALED_ELSEWHERE.deviceId, SEALED_ELSEWHERE.request);
    assert(JSON.stringify(opened.payload) === JSON.stringify({ pin: '2580', ts: 1 }), 'wrong payload');
    return undefined;
  });

  await check('tampered requests and other device ids are refused', async () => {
    const bytes = fromBase64url(SEALED_ELSEWHERE.request.ct);
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    const tampered = { ...SEALED_ELSEWHERE.request, ct: toBase64url(bytes) };
    const refused = async (promise: Promise<unknown>) => promise.then(() => false, () => true);
    assert(await refused(openUnlockRequest(SEALED_ELSEWHERE.keys, SEALED_ELSEWHERE.deviceId, tampered)), 'a tampered request opened');
    assert(await refused(openUnlockRequest(SEALED_ELSEWHERE.keys, 'other-device', SEALED_ELSEWHERE.request)), 'opened for another device');
    return undefined;
  });

  await check('passcode manager with the worker hasher: set, unlock, wrong passcode, change', async () => {
    const hasher = createWorkerHasher(__PCREMOTE_ARGON2_WORKER__);
    try {
      const manager = new PasscodeManager({ store: new MemoryPasscodeStore(), hasher });
      await manager.init();
      await manager.set('482915');
      const attempt = async (pin: string) => {
        const { request, channel } = await sealUnlockRequest(manager.publicKey ?? '', 'device', { pin, ts: Date.now() });
        const answer = await manager.unlock(request, ORIGIN, 'device');
        return { outcome: answer.outcome, token: answer.sealed ? unlockGrantSchema.parse(await openUnlockReply(channel, answer.sealed)).token : null };
      };
      assert((await attempt('000000')).outcome === 'wrong', 'a wrong passcode was accepted');
      const unlocked = await attempt('482915');
      assert(unlocked.outcome === 'ok' && manager.gate({ ...ORIGIN, token: unlocked.token }).ok, 'the right passcode did not unlock');
      await manager.set('135790', '482915');
      assert((await attempt('135790')).outcome === 'ok', 'the changed passcode did not unlock');
      assert(!manager.gate({ ...ORIGIN, token: unlocked.token }).ok, 'the old token survived the change');
      return undefined;
    } finally {
      await hasher.close();
    }
  });

  for (const result of results) print(`  [${result.ok ? 'ok' : 'FAIL'}] ${result.name}${result.detail ? `  (${result.detail})` : ''}`);
  const failed = results.filter((result) => !result.ok).length;
  // A report file as well: the runner checks which kind of process really ran the checks.
  const reportFile = process.env.PCREMOTE_CHECK_REPORT;
  if (reportFile) {
    writeFileSync(reportFile, JSON.stringify({ electron: process.versions.electron ?? null, processType: process.type ?? 'node', results }));
  }
  print(failed ? `${failed} of ${results.length} checks FAILED` : `${results.length}/${results.length} checks passed`);
  return failed ? 1 : 0;
}

if (process.versions.electron && process.type === 'browser') {
  // A real Electron main process, like the PC app's.
  const { app } = createRequire(`${process.cwd()}/`)('electron') as { app: App };
  app.disableHardwareAcceleration();
  void app
    .whenReady()
    .then(run)
    .then(
      (code) => app.exit(code),
      (error: unknown) => {
        console.error(error);
        app.exit(1);
      },
    );
} else {
  void run().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error);
      process.exit(1);
    },
  );
}
