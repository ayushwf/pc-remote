import { describe, expect, it, vi } from 'vitest';
import {
  createUnlockKeyPair,
  fromBase64url,
  hkdfSha256,
  openUnlockReply,
  openUnlockRequest,
  passcodeSchema,
  sealUnlockReply,
  sealUnlockRequest,
  toBase64url,
  unlockKdf,
  unlockKeyFingerprint,
  UnlockOpenError,
  unlockKeySchema,
  unlockRequestSchema,
} from '../src/index.ts';

describe('passcode rules', () => {
  it('accepts 4 to 8 digits only', () => {
    for (const ok of ['0000', '1234', '12345678']) expect(passcodeSchema.safeParse(ok).success).toBe(true);
    for (const bad of ['123', '123456789', '12a4', ' 1234', '12.4', '１２３４', '']) expect(passcodeSchema.safeParse(bad).success).toBe(false);
  });
});

describe('end-to-end unlock encryption', () => {
  it('round-trips a request and its reply; the sealed request does not contain the passcode', async () => {
    const pc = await createUnlockKeyPair();
    expect(unlockKeySchema.safeParse(pc.publicKey).success).toBe(true);
    const { request, channel } = await sealUnlockRequest(pc.publicKey, 'device-1', { pin: '48291573', ts: 1 });
    expect(unlockRequestSchema.safeParse(request).success).toBe(true);
    expect(JSON.stringify(request)).not.toContain('48291573');

    const opened = await openUnlockRequest(pc, 'device-1', request);
    expect(opened.payload).toEqual({ pin: '48291573', ts: 1 });
    const reply = await sealUnlockReply(opened.channel, { token: 'x', expiresIn: 1000 });
    expect(await openUnlockReply(channel, reply)).toEqual({ token: 'x', expiresIn: 1000 });
  });

  it('cannot be opened by another PC, for another device id, or after tampering', async () => {
    const pc = await createUnlockKeyPair();
    const other = await createUnlockKeyPair();
    const { request } = await sealUnlockRequest(pc.publicKey, 'device-1', { pin: '1234', ts: 1 });
    await expect(openUnlockRequest(other, 'device-1', request)).rejects.toThrow();
    await expect(openUnlockRequest(pc, 'device-2', request)).rejects.toThrow();
    const bytes = fromBase64url(request.ct);
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    await expect(openUnlockRequest(pc, 'device-1', { ...request, ct: toBase64url(bytes) })).rejects.toThrow();
  });

  it('names the step that failed, and never quotes keys or decrypted text', async () => {
    const pc = await createUnlockKeyPair();
    const other = await createUnlockKeyPair();
    const { request, channel } = await sealUnlockRequest(pc.publicKey, 'device-1', { pin: '48291573', ts: 1 });
    const failure = async (keys: typeof pc, deviceId: string, sealed: typeof request) => {
      const error = await openUnlockRequest(keys, deviceId, sealed).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(UnlockOpenError);
      const { step, message } = error as UnlockOpenError;
      for (const secret of ['48291573', pc.privateKey, pc.publicKey, other.privateKey]) expect(message).not.toContain(secret);
      return { step, message };
    };

    expect(await failure(other, 'device-1', request)).toMatchObject({ step: 'decrypt', message: expect.stringContaining('AES-GCM authentication failed') as string });
    expect((await failure(pc, 'device-2', request)).step).toBe('decrypt');
    expect((await failure({ ...pc, privateKey: 'AAAA' }, 'device-1', request)).step).toBe('pc_key');
    expect((await failure(pc, 'device-1', { ...request, epk: `B${'A'.repeat(86)}` })).step).toBe('phone_key');

    // Correctly sealed, but not JSON: the parser's message (which would quote the text) stays out.
    const iv = new Uint8Array(new ArrayBuffer(12));
    const notJson = new TextEncoder().encode('pin=48291573');
    const additionalData = new TextEncoder().encode('pc-remote/request/device-1');
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, channel.key, notJson));
    expect(await failure(pc, 'device-1', { epk: request.epk, iv: toBase64url(iv), ct: toBase64url(ct) })).toEqual({
      step: 'payload',
      message: 'the decrypted request is not JSON',
    });
  });

  it('a reply cannot be passed off as a request (directions are bound)', async () => {
    const pc = await createUnlockKeyPair();
    const { request } = await sealUnlockRequest(pc.publicKey, 'device-1', { pin: '1234', ts: 1 });
    const { channel } = await openUnlockRequest(pc, 'device-1', request);
    const reply = await sealUnlockReply(channel, { pin: '0000', ts: 2 });
    await expect(openUnlockRequest(pc, 'device-1', { epk: request.epk, ...reply })).rejects.toThrow();
  });

  it('gives each key a short, stable fingerprint', async () => {
    const pc = await createUnlockKeyPair();
    const fingerprint = await unlockKeyFingerprint(pc.publicKey);
    expect(fingerprint).toMatch(/^[0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4}$/);
    expect(await unlockKeyFingerprint(pc.publicKey)).toBe(fingerprint);
  });
});

describe('HKDF fallback (for runtimes whose WebCrypto lacks HKDF)', () => {
  const hex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (byte) => parseInt(byte, 16));

  it('matches RFC 5869 test case 1', async () => {
    const okm = await hkdfSha256(hex('0b'.repeat(22)), hex('000102030405060708090a0b0c'), hex('f0f1f2f3f4f5f6f7f8f9'), 42);
    expect(Buffer.from(okm).toString('hex')).toBe(
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
    );
  });

  it('gives the same key as WebCrypto HKDF', async () => {
    const ikm = crypto.getRandomValues(new Uint8Array(32));
    const salt = crypto.getRandomValues(new Uint8Array(130));
    const info = new TextEncoder().encode('pc-remote unlock v1');
    const material = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    const native = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, material, 256));
    expect(await hkdfSha256(ikm, salt, info, 32)).toEqual(native);
  });

  it('a PC without WebCrypto HKDF still opens what a normal phone sealed, and vice versa', async () => {
    const pc = await createUnlockKeyPair();
    const { request, channel } = await sealUnlockRequest(pc.publicKey, 'device-1', { pin: '2580', ts: 1 });
    const realImportKey = crypto.subtle.importKey.bind(crypto.subtle) as (...args: unknown[]) => Promise<unknown>;
    // As in a runtime whose WebCrypto has no HKDF: importing an HKDF key fails.
    const spy = vi.spyOn(crypto.subtle, 'importKey').mockImplementation(((...args: unknown[]) =>
      args[2] === 'HKDF' ? Promise.reject(new Error('Unrecognized algorithm name')) : realImportKey(...args)) as typeof crypto.subtle.importKey);
    try {
      const opened = await openUnlockRequest(pc, 'device-1', request);
      expect(opened.payload).toEqual({ pin: '2580', ts: 1 });
      expect(unlockKdf).toBe('hmac');
      const reply = await sealUnlockReply(opened.channel, { token: 't', expiresIn: 1 });
      spy.mockRestore();
      expect(await openUnlockReply(channel, reply)).toEqual({ token: 't', expiresIn: 1 });
    } finally {
      spy.mockRestore();
    }
  });
});
