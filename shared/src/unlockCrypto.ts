/**
 * End-to-end encryption of unlock requests (phone -> PC) and their answers (PC -> phone), with
 * WebCrypto only, so the same code runs in the browser and in Node/Electron.
 *
 *   key agreement  ECDH P-256: a one-time phone key pair + the PC's long-lived key pair
 *   key derivation HKDF-SHA-256 (salt = phone public key || PC public key)
 *   encryption     AES-256-GCM, random 96-bit IV, the PC's device id and the direction as AAD
 *
 * The server relays the result without being able to read it, so it never sees the passcode,
 * and a request sealed for one PC cannot be opened by (or replayed to) another PC.
 */
import type { Sealed, UnlockRequest } from './passcode.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HKDF_INFO = encoder.encode('pc-remote unlock v1');
const CURVE = { name: 'ECDH', namedCurve: 'P-256' } as const;


function subtle(): SubtleCrypto {
  return globalThis.crypto.subtle;
}

export function toBase64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('Invalid base64url text');
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(a.length + b.length));
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function aad(direction: 'request' | 'response', deviceId: string): Uint8Array<ArrayBuffer> {
  const bytes = encoder.encode(`pc-remote/${direction}/${deviceId}`);
  return concat(bytes, new Uint8Array(0));
}

/** The PC's key pair: public key (raw point) and private key (PKCS#8), base64url. */
export interface UnlockKeyPair {
  publicKey: string;
  privateKey: string;
}

/** A derived AES key for one unlock exchange. */
export interface UnlockChannel {
  key: CryptoKey;
  deviceId: string;
}

export async function createUnlockKeyPair(): Promise<UnlockKeyPair> {
  const pair = await subtle().generateKey(CURVE, true, ['deriveBits']);
  const publicKey = new Uint8Array(await subtle().exportKey('raw', pair.publicKey));
  const privateKey = new Uint8Array(await subtle().exportKey('pkcs8', pair.privateKey));
  return { publicKey: toBase64url(publicKey), privateKey: toBase64url(privateKey) };
}

/**
 * RFC 5869 HKDF with SHA-256, built from WebCrypto HMAC alone. Same output as WebCrypto's HKDF;
 * used only where a runtime's WebCrypto has no HKDF (some embedded runtimes lack algorithms).
 */
export async function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array<ArrayBuffer>> {
  const hmac = async (key: Uint8Array, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> => {
    // An empty salt means HashLen zero bytes (RFC 5869, section 2.2).
    const raw = concat(key.length > 0 ? key : new Uint8Array(32), new Uint8Array(0));
    const imported = await subtle().importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await subtle().sign('HMAC', imported, concat(data, new Uint8Array(0))));
  };
  const prk = await hmac(salt, ikm);
  const okm = new Uint8Array(new ArrayBuffer(length));
  let block: Uint8Array = new Uint8Array(0);
  for (let counter = 1, offset = 0; offset < length; counter += 1) {
    block = await hmac(prk, concat(concat(block, info), Uint8Array.of(counter)));
    okm.set(block.subarray(0, Math.min(block.length, length - offset)), offset);
    offset += block.length;
  }
  return okm;
}

/** Which HKDF this runtime uses: WebCrypto's own, or the HMAC-based fallback. */
export let unlockKdf: 'webcrypto' | 'hmac' = 'webcrypto';

async function deriveChannelKey(privateKey: CryptoKey, peerPublic: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const peer = await subtle().importKey('raw', peerPublic, CURVE, false, []);
  const secret = await subtle().deriveBits({ name: 'ECDH', public: peer }, privateKey, 256);
  try {
    const material = await subtle().importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    return await subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: HKDF_INFO }, material, { name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]);
  } catch {
    unlockKdf = 'hmac';
    const okm = await hkdfSha256(new Uint8Array(secret), salt, HKDF_INFO, 32);
    return subtle().importKey('raw', okm, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }
}

async function seal(key: CryptoKey, additionalData: Uint8Array<ArrayBuffer>, payload: unknown): Promise<Sealed> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData }, key, encoder.encode(JSON.stringify(payload))));
  return { iv: toBase64url(iv), ct: toBase64url(ct) };
}

async function open(key: CryptoKey, additionalData: Uint8Array<ArrayBuffer>, sealed: Sealed): Promise<unknown> {
  const plain = await subtle().decrypt({ name: 'AES-GCM', iv: fromBase64url(sealed.iv), additionalData }, key, fromBase64url(sealed.ct));
  return JSON.parse(decoder.decode(plain)) as unknown;
}

/** Phone: encrypts `payload` for the PC whose public key is `pcPublicKey`. */
export async function sealUnlockRequest(
  pcPublicKey: string,
  deviceId: string,
  payload: unknown,
): Promise<{ request: UnlockRequest; channel: UnlockChannel }> {
  const pcPublic = fromBase64url(pcPublicKey);
  const ephemeral = await subtle().generateKey(CURVE, true, ['deriveBits']);
  const epk = new Uint8Array(await subtle().exportKey('raw', ephemeral.publicKey));
  const key = await deriveChannelKey(ephemeral.privateKey, pcPublic, concat(epk, pcPublic));
  const sealed = await seal(key, aad('request', deviceId), payload);
  return { request: { epk: toBase64url(epk), ...sealed }, channel: { key, deviceId } };
}

/** PC: decrypts a request sealed for its key; throws if it was not (or was tampered with). */
export async function openUnlockRequest(
  keys: UnlockKeyPair,
  deviceId: string,
  request: UnlockRequest,
): Promise<{ payload: unknown; channel: UnlockChannel }> {
  const privateKey = await subtle().importKey('pkcs8', fromBase64url(keys.privateKey), CURVE, false, ['deriveBits']);
  const epk = fromBase64url(request.epk);
  const key = await deriveChannelKey(privateKey, epk, concat(epk, fromBase64url(keys.publicKey)));
  const payload = await open(key, aad('request', deviceId), request);
  return { payload, channel: { key, deviceId } };
}

/** PC: encrypts the answer for the phone that sent the request. */
export function sealUnlockReply(channel: UnlockChannel, payload: unknown): Promise<Sealed> {
  return seal(channel.key, aad('response', channel.deviceId), payload);
}

/** Phone: decrypts the PC's answer. */
export function openUnlockReply(channel: UnlockChannel, sealed: Sealed): Promise<unknown> {
  return open(channel.key, aad('response', channel.deviceId), sealed);
}

/** A short code identifying a PC's key, e.g. "4F2A 91C0 7D3E", to compare on both screens. */
export async function unlockKeyFingerprint(publicKey: string): Promise<string> {
  const digest = new Uint8Array(await subtle().digest('SHA-256', fromBase64url(publicKey)));
  const hex = [...digest.slice(0, 6)].map((byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join('');
  return `${hex.slice(0, 4)} ${hex.slice(4, 8)} ${hex.slice(8, 12)}`;
}
