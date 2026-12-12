/**
 * argon2id hashing of the PC passcode, as a standard PHC string:
 *   $argon2id$v=19$m=19456,t=3,p=1$<salt>$<hash>
 *
 * Uses Node's built-in implementation when the runtime has it (Node 24.7+), otherwise the
 * audited pure-JavaScript one from @noble/hashes. Both produce identical output.
 */
import * as nodeCrypto from 'node:crypto';
import { argon2id as nobleArgon2id } from '@noble/hashes/argon2';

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

type NodeArgon2 = (
  algorithm: 'argon2id',
  parameters: { message: Buffer; nonce: Buffer; parallelism: number; tagLength: number; memory: number; passes: number },
) => Buffer;

const nodeArgon2Sync = (nodeCrypto as unknown as { argon2Sync?: NodeArgon2 }).argon2Sync;

function derive(passcode: string, salt: Buffer, params: Argon2Params): Buffer {
  if (typeof nodeArgon2Sync === 'function') {
    return nodeArgon2Sync('argon2id', {
      message: Buffer.from(passcode, 'utf8'),
      nonce: salt,
      parallelism: params.p,
      tagLength: HASH_LENGTH,
      memory: params.m,
      passes: params.t,
    });
  }
  return Buffer.from(nobleArgon2id(passcode, salt, { m: params.m, t: params.t, p: params.p, dkLen: HASH_LENGTH }));
}

const b64 = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '');

export function hashPasscode(passcode: string, params: Argon2Params = DEFAULT_ARGON2_PARAMS): string {
  const salt = nodeCrypto.randomBytes(SALT_LENGTH);
  const hash = derive(passcode, salt, params);
  return `$argon2id$v=19$m=${params.m},t=${params.t},p=${params.p}$${b64(salt)}$${b64(hash)}`;
}

const PHC = /^\$argon2id\$v=19\$m=(\d{1,7}),t=(\d{1,3}),p=(\d{1,2})\$([A-Za-z0-9+/]{16,64})\$([A-Za-z0-9+/]{16,128})$/;

/** Constant-time check of a passcode against a stored PHC string. */
export function verifyPasscode(passcode: string, stored: string): boolean {
  const match = PHC.exec(stored);
  if (!match) return false;
  const params = { m: Number(match[1]), t: Number(match[2]), p: Number(match[3]) };
  const salt = Buffer.from(match[4] ?? '', 'base64');
  const expected = Buffer.from(match[5] ?? '', 'base64');
  const actual = derive(passcode, salt, params);
  return actual.length === expected.length && nodeCrypto.timingSafeEqual(actual, expected);
}

export function isPasscodeHash(value: string): boolean {
  return PHC.test(value);
}
