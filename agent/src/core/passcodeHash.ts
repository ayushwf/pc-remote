/**
 * argon2id hashing of the PC passcode, as a standard PHC string:
 *   $argon2id$v=19$m=19456,t=3,p=1$<salt>$<hash>
 *
 * Two implementations give byte-identical output:
 *  - Node's built-in `crypto.argon2Sync` (fast). Electron's Node is built on BoringSSL, where the
 *    function exists but throws "Argon2 algorithm not supported", so it is tried once and, if it
 *    throws, never used again;
 *  - the audited pure-JavaScript one from @noble/hashes (about half a second per hash).
 * A hash made by either verifies with either, so nothing stored ever needs migrating.
 *
 * The PC app runs hashing in a worker thread (passcodeWorker.ts). Everywhere else the in-process
 * hasher uses noble's async variant, which yields to the event loop while it works.
 */
import * as nodeCrypto from 'node:crypto';
import { argon2id as nobleArgon2id, argon2idAsync as nobleArgon2idAsync } from '@noble/hashes/argon2';

export interface Argon2Params {
  /** Memory in KiB. */
  m: number;
  /** Passes. */
  t: number;
  /** Parallelism. */
  p: number;
}

/** OWASP's argon2id baseline (19 MiB, 2 passes), with one more pass. */
export const DEFAULT_ARGON2_PARAMS: Argon2Params = { m: 19_456, t: 3, p: 1 };
const HASH_LENGTH = 32;
const SALT_LENGTH = 16;
/** Limits for parameters read back from a stored hash. */
const MAX_PARAMS: Argon2Params = { m: 1_048_576, t: 10, p: 4 };

/** The shape of Node's built-in `crypto.argon2Sync`. */
export type NativeArgon2 = (
  algorithm: 'argon2id',
  parameters: { message: Buffer; nonce: Buffer; parallelism: number; tagLength: number; memory: number; passes: number },
) => Buffer;

/** Node's built-in argon2: absent before Node 24.7, present but failing in Electron. */
export const builtInArgon2: NativeArgon2 | null = (() => {
  const candidate = (nodeCrypto as unknown as { argon2Sync?: unknown }).argon2Sync;
  return typeof candidate === 'function' ? (candidate as NativeArgon2) : null;
})();

export interface Argon2Engine {
  /** Which implementation the last derivation used ('untested' before the first one). */
  readonly kind: 'native' | 'noble' | 'untested';
  derive(passcode: string, salt: Uint8Array, params: Argon2Params): Promise<Buffer>;
  deriveSync(passcode: string, salt: Uint8Array, params: Argon2Params): Buffer;
}

export interface Argon2EngineOptions {
  /** The built-in implementation to try first; null: use noble only. Default: Node's. */
  native?: NativeArgon2 | null;
  /** Called once, when the built-in implementation throws and noble takes over. */
  onFallback?: (error: unknown) => void;
  /** How often (ms) the async noble variant yields to the event loop. */
  asyncTick?: number;
}

export function createArgon2Engine(options: Argon2EngineOptions = {}): Argon2Engine {
  let native = options.native === undefined ? builtInArgon2 : options.native;
  let kind: Argon2Engine['kind'] = native ? 'untested' : 'noble';
  const nobleOptions = (params: Argon2Params) => ({ m: params.m, t: params.t, p: params.p, dkLen: HASH_LENGTH });

  /** The built-in implementation, or null if there is none or it does not work here. */
  const tryNative = (passcode: string, salt: Uint8Array, params: Argon2Params): Buffer | null => {
    if (!native) return null;
    try {
      const derived = native('argon2id', {
        message: Buffer.from(passcode, 'utf8'),
        nonce: Buffer.from(salt),
        parallelism: params.p,
        tagLength: HASH_LENGTH,
        memory: params.m,
        passes: params.t,
      });
      kind = 'native';
      return Buffer.from(derived);
    } catch (error) {
      // e.g. "Argon2 algorithm not supported" under Electron (BoringSSL): use noble from now on.
      native = null;
      kind = 'noble';
      options.onFallback?.(error);
      return null;
    }
  };

  return {
    get kind() {
      return kind;
    },
    deriveSync(passcode, salt, params) {
      return tryNative(passcode, salt, params) ?? Buffer.from(nobleArgon2id(passcode, salt, nobleOptions(params)));
    },
    async derive(passcode, salt, params) {
      const fast = tryNative(passcode, salt, params);
      if (fast) return fast;
      return Buffer.from(await nobleArgon2idAsync(passcode, salt, { ...nobleOptions(params), asyncTick: options.asyncTick ?? 10 }));
    },
  };
}

// ----- PHC strings --------------------------------------------------------------------------------

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64').replace(/=+$/, '');

export function formatPhc(params: Argon2Params, salt: Uint8Array, hash: Uint8Array): string {
  return `$argon2id$v=19$m=${params.m},t=${params.t},p=${params.p}$${b64(salt)}$${b64(hash)}`;
}

const PHC = /^\$argon2id\$v=19\$m=(\d{1,7}),t=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9+/]{16,64})\$([A-Za-z0-9+/]{16,128})$/;

export function parsePhc(stored: string): { params: Argon2Params; salt: Buffer; hash: Buffer } | null {
  const match = PHC.exec(stored);
  if (!match) return null;
  const params = { m: Number(match[1]), t: Number(match[2]), p: Number(match[3]) };
  if (params.m < 8 * params.p || params.m > MAX_PARAMS.m || params.t < 1 || params.t > MAX_PARAMS.t || params.p < 1 || params.p > MAX_PARAMS.p) {
    return null;
  }
  return { params, salt: Buffer.from(match[4] ?? '', 'base64'), hash: Buffer.from(match[5] ?? '', 'base64') };
}

export function isPasscodeHash(value: string): boolean {
  return parsePhc(value) !== null;
}

const matches = (actual: Buffer, expected: Buffer) => actual.length === expected.length && nodeCrypto.timingSafeEqual(actual, expected);

// ----- synchronous API (worker thread, tests) ------------------------------------------------------

const sharedEngine = createArgon2Engine();

export function hashPasscodeSync(passcode: string, params: Argon2Params = DEFAULT_ARGON2_PARAMS, engine: Argon2Engine = sharedEngine): string {
  const salt = nodeCrypto.randomBytes(SALT_LENGTH);
  return formatPhc(params, salt, engine.deriveSync(passcode, salt, params));
}

/** Constant-time check of a passcode against a stored PHC string. */
export function verifyPasscodeSync(passcode: string, stored: string, engine: Argon2Engine = sharedEngine): boolean {
  const parsed = parsePhc(stored);
  return parsed !== null && matches(engine.deriveSync(passcode, parsed.salt, parsed.params), parsed.hash);
}

/** Kept for existing callers. */
export const hashPasscode = hashPasscodeSync;
export const verifyPasscode = verifyPasscodeSync;

// ----- asynchronous hashers (what the passcode manager uses) -----------------------------------------

export interface PasscodeHasher {
  hash(passcode: string, params?: Argon2Params): Promise<string>;
  /** Constant-time; false for anything that is not a valid stored hash. */
  verify(passcode: string, stored: string): Promise<boolean>;
}

/** Hashes on the calling thread; noble's async variant keeps the event loop responsive. */
export function createInProcessHasher(engine: Argon2Engine = createArgon2Engine()): PasscodeHasher {
  return {
    async hash(passcode, params = DEFAULT_ARGON2_PARAMS) {
      const salt = nodeCrypto.randomBytes(SALT_LENGTH);
      return formatPhc(params, salt, await engine.derive(passcode, salt, params));
    },
    async verify(passcode, stored) {
      const parsed = parsePhc(stored);
      return parsed !== null && matches(await engine.derive(passcode, parsed.salt, parsed.params), parsed.hash);
    },
  };
}
