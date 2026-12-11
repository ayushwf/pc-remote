import { createHash, createHmac, hkdfSync, randomBytes, randomInt } from 'node:crypto';

/** URL-safe random token with an identifying prefix (helps secret scanners). */
export function randomToken(prefix: string, bytes = 32): string {
  return `${prefix}_${randomBytes(bytes).toString('base64url')}`;
}

/** SHA-256 hex digest. Used for high-entropy secrets (refresh/device tokens). */
export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** HMAC-SHA256 hex digest. Used for low-entropy secrets (6-digit pairing codes). */
export function hmacSha256(key: Buffer, value: string): string {
  return createHmac('sha256', key).update(value, 'utf8').digest('hex');
}

/** Derives an independent sub-key from the main secret (so one secret serves several purposes safely). */
export function deriveKey(secret: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, 'pc-remote', purpose, 32));
}

/** Uniformly random string of decimal digits (crypto-secure). */
export function randomDigits(length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += String(randomInt(0, 10));
  return out;
}
