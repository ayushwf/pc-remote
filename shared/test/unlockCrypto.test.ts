import { describe, expect, it } from 'vitest';
import {
  createUnlockKeyPair,
  fromBase64url,
  openUnlockReply,
  openUnlockRequest,
  passcodeSchema,
  sealUnlockReply,
  sealUnlockRequest,
  toBase64url,
  unlockKeyFingerprint,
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
