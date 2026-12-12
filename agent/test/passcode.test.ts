/** The PC passcode: argon2id storage, lockout, and unlock tokens bound to PC, user and session. */
import {
  PASSCODE_NOT_SET_MESSAGE,
  type RequestOrigin,
  sealUnlockRequest,
  UNLOCK_REQUIRED_MESSAGE,
  openUnlockReply,
  unlockGrantSchema,
  type UnlockRequest,
} from '@pc-remote/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryPasscodeStore, PasscodeManager } from '../src/core/passcode.ts';
import { hashPasscode, verifyPasscode } from '../src/core/passcodeHash.ts';

const CHEAP = { m: 256, t: 1, p: 1 };
const DEVICE = 'device-a';
const ALICE: RequestOrigin = { userId: 'alice', sessionId: 'alice-phone' };

let clock = Date.parse('2026-12-12T12:00:00Z');
const now = () => clock;

function setup(store = new MemoryPasscodeStore()) {
  const events = {
    onFailedAttempt: vi.fn(),
    onLocked: vi.fn(),
    onChanged: vi.fn(),
    onStateChange: vi.fn(),
    onRefused: vi.fn(),
  };
  const manager = new PasscodeManager({ store, now, argon2: CHEAP, events });
  return { manager, store, events };
}

async function request(manager: PasscodeManager, pin: string, options: { device?: string; ts?: number } = {}) {
  const key = manager.publicKey;
  if (!key) throw new Error('no key');
  return sealUnlockRequest(key, options.device ?? DEVICE, { pin, ts: options.ts ?? clock });
}

async function unlockWith(manager: PasscodeManager, pin: string, origin: RequestOrigin = ALICE) {
  const { request: sealed, channel } = await request(manager, pin);
  const answer = await manager.unlock(sealed, origin, DEVICE);
  const grant = answer.sealed ? unlockGrantSchema.parse(await openUnlockReply(channel, answer.sealed)) : null;
  return { answer, grant };
}

afterEach(() => {
  clock = Date.parse('2026-12-12T12:00:00Z');
});

describe('argon2id storage', () => {
  it('stores only a salted argon2id hash, never the passcode', async () => {
    const { manager, store } = setup();
    await manager.init();
    await manager.set('482915');
    const record = JSON.stringify(store.record);
    expect(record).not.toContain('482915');
    expect(store.record?.hash).toMatch(/^\$argon2id\$v=19\$m=256,t=1,p=1\$/);
    // Salted: the same passcode hashes differently every time.
    expect(hashPasscode('482915', CHEAP)).not.toBe(hashPasscode('482915', CHEAP));
  });

  it('verifies with the standard parameters (identical output from the built-in and noble implementations)', () => {
    const stored = hashPasscode('2580');
    expect(stored).toMatch(/^\$argon2id\$v=19\$m=19456,t=3,p=1\$/);
    expect(verifyPasscode('2580', stored)).toBe(true);
    expect(verifyPasscode('2581', stored)).toBe(false);
    expect(verifyPasscode('2580', 'garbage')).toBe(false);
  });

  it('accepts only 4 to 8 digits, and changing needs the current passcode', async () => {
    const { manager, events } = setup();
    await manager.init();
    await expect(manager.set('123')).rejects.toThrow('at least 4');
    await expect(manager.set('12345678901')).rejects.toThrow('at most 8');
    await expect(manager.set('12ab')).rejects.toThrow('digits');
    await manager.set('1234');
    await expect(manager.set('5678')).rejects.toThrow('current passcode is not correct');
    await expect(manager.set('5678', '0000')).rejects.toThrow('current passcode is not correct');
    await manager.set('5678', '1234');
    expect(events.onChanged.mock.calls.map((call) => call[0] as string)).toEqual(['set', 'changed']);
  });
});

describe('unlocking', () => {
  it('rejects a wrong passcode and accepts the right one with a 5-minute token', async () => {
    const { manager, events } = setup();
    await manager.init();
    await manager.set('482915');
    const wrong = await unlockWith(manager, '000000');
    expect(wrong.answer).toEqual({ outcome: 'wrong', attemptsLeft: 4 });
    expect(events.onFailedAttempt).toHaveBeenCalledWith(4);
    const right = await unlockWith(manager, '482915');
    expect(right.answer.outcome).toBe('ok');
    expect(right.grant?.expiresIn).toBe(300_000);
    expect(manager.gate({ ...ALICE, token: right.grant?.token ?? null })).toEqual({ ok: true });
  });

  it('locks after 5 wrong attempts, for 5 minutes, then longer each time', async () => {
    const { manager, events } = setup();
    await manager.init();
    await manager.set('482915');
    for (let i = 4; i >= 1; i -= 1) expect((await unlockWith(manager, '111111')).answer).toEqual({ outcome: 'wrong', attemptsLeft: i });
    const fifth = await unlockWith(manager, '111111');
    expect(fifth.answer).toEqual({ outcome: 'locked', lockedUntil: clock + 5 * 60_000 });
    expect(events.onLocked).toHaveBeenCalledTimes(1);
    expect(manager.state.lockedUntil).toBe(clock + 5 * 60_000);

    // Even the right passcode is refused while locked.
    expect((await unlockWith(manager, '482915')).answer.outcome).toBe('locked');
    clock += 5 * 60_000;
    expect(manager.state.lockedUntil).toBeNull();
    for (let i = 0; i < 5; i += 1) await unlockWith(manager, '222222');
    expect(manager.state.lockedUntil).toBe(clock + 15 * 60_000);
    clock += 15 * 60_000;
    for (let i = 0; i < 5; i += 1) await unlockWith(manager, '333333');
    expect(manager.state.lockedUntil).toBe(clock + 60 * 60_000);

    // A correct passcode after the lock resets the escalation.
    clock += 60 * 60_000;
    expect((await unlockWith(manager, '482915')).answer.outcome).toBe('ok');
    for (let i = 0; i < 5; i += 1) await unlockWith(manager, '444444');
    expect(manager.state.lockedUntil).toBe(clock + 5 * 60_000);
  });

  it('keeps the lockout across a restart of PC Remote', async () => {
    const store = new MemoryPasscodeStore();
    const first = setup(store).manager;
    await first.init();
    await first.set('482915');
    for (let i = 0; i < 5; i += 1) await unlockWith(first, '999999');
    const restarted = setup(store).manager;
    await restarted.init();
    expect(restarted.state.lockedUntil).toBe(clock + 5 * 60_000);
    expect((await unlockWith(restarted, '482915')).answer.outcome).toBe('locked');
  });

  it('handles parallel guesses one at a time (no extra attempts by racing)', async () => {
    const { manager } = setup();
    await manager.init();
    await manager.set('482915');
    const answers = await Promise.all(Array.from({ length: 8 }, async () => (await unlockWith(manager, '777777')).answer.outcome));
    expect(answers.filter((outcome) => outcome === 'wrong')).toHaveLength(4);
    expect(answers.filter((outcome) => outcome === 'locked')).toHaveLength(4);
  });

  it('refuses requests sealed for another PC, replays and stale requests', async () => {
    const { manager } = setup();
    await manager.init();
    await manager.set('482915');
    const other = setup().manager;
    await other.init();

    const forOtherPc = await request(other, '482915');
    expect((await manager.unlock(forOtherPc.request, ALICE, DEVICE)).outcome).toBe('invalid');
    const forOtherId = await request(manager, '482915', { device: 'device-b' });
    expect((await manager.unlock(forOtherId.request, ALICE, DEVICE)).outcome).toBe('invalid');

    const once = await request(manager, '482915');
    expect((await manager.unlock(once.request, ALICE, DEVICE)).outcome).toBe('ok');
    expect((await manager.unlock(once.request, ALICE, DEVICE)).outcome).toBe('invalid'); // replay

    const stale = await request(manager, '482915', { ts: clock - 6 * 60_000 });
    expect((await manager.unlock(stale.request, ALICE, DEVICE)).outcome).toBe('invalid');
    const tampered: UnlockRequest = { ...once.request, ct: `${once.request.ct.slice(0, -2)}AA` };
    expect((await manager.unlock(tampered, ALICE, DEVICE)).outcome).toBe('invalid');
  });

  it('says when no passcode is set yet', async () => {
    const { manager } = setup();
    await manager.init();
    expect((await unlockWith(manager, '1234')).answer.outcome).toBe('not_set');
  });
});

describe('unlock tokens', () => {
  async function unlocked() {
    const { manager } = setup();
    await manager.init();
    await manager.set('482915');
    const { grant } = await unlockWith(manager, '482915');
    if (!grant) throw new Error('not unlocked');
    return { manager, token: grant.token };
  }

  it('refuses commands without a token once a passcode is set', async () => {
    const { manager } = await unlocked();
    expect(manager.gate(undefined)).toEqual({ ok: false, reason: UNLOCK_REQUIRED_MESSAGE });
    expect(manager.gate({ ...ALICE, token: null })).toEqual({ ok: false, reason: UNLOCK_REQUIRED_MESSAGE });
  });

  it('expires after 5 minutes', async () => {
    const { manager, token } = await unlocked();
    clock += 4 * 60_000 + 59_000;
    expect(manager.gate({ ...ALICE, token }).ok).toBe(true);
    clock += 1_000;
    expect(manager.gate({ ...ALICE, token }).ok).toBe(false);
  });

  it('is bound to the phone session and user that unlocked (a stolen token is useless)', async () => {
    const { manager, token } = await unlocked();
    expect(manager.gate({ userId: 'alice', sessionId: 'alice-laptop', token }).ok).toBe(false);
    expect(manager.gate({ userId: 'mallory', sessionId: 'alice-phone', token }).ok).toBe(false);
    expect(manager.gate({ userId: 'mallory', sessionId: 'mallory-phone', token }).ok).toBe(false);
  });

  it('only works on the PC that issued it', async () => {
    const { token } = await unlocked();
    const { manager: otherPc } = await unlocked();
    expect(otherPc.gate({ ...ALICE, token }).ok).toBe(false);
  });

  it('is revoked when the passcode is changed or reset, and by a lockout', async () => {
    const changed = await unlocked();
    await changed.manager.set('111111', '482915');
    expect(changed.manager.gate({ ...ALICE, token: changed.token }).ok).toBe(false);
    const reset = await unlocked();
    await reset.manager.reset('222222');
    expect(reset.manager.gate({ ...ALICE, token: reset.token }).ok).toBe(false);
    const locked = await unlocked();
    for (let i = 0; i < 5; i += 1) await unlockWith(locked.manager, '000000');
    expect(locked.manager.gate({ ...ALICE, token: locked.token }).ok).toBe(false);
  });

  it('a newly paired PC refuses commands until a passcode is set; an existing one does not', async () => {
    const existing = setup().manager;
    await existing.init();
    expect(existing.gate(undefined)).toEqual({ ok: true });
    await existing.markRequired();
    expect(existing.gate(undefined)).toEqual({ ok: false, reason: PASSCODE_NOT_SET_MESSAGE });
  });

  it('forgot passcode: reset needs no old passcode and clears the lockout', async () => {
    const { manager, events } = setup();
    await manager.init();
    await manager.set('482915');
    for (let i = 0; i < 5; i += 1) await unlockWith(manager, '000000');
    expect(manager.state.lockedUntil).not.toBeNull();
    await manager.reset('135790');
    expect(manager.state.lockedUntil).toBeNull();
    expect((await unlockWith(manager, '135790')).answer.outcome).toBe('ok');
    expect(events.onChanged).toHaveBeenLastCalledWith('reset');
  });
});

describe('unlocks across a restart of PC Remote', () => {
  it('keeps valid unlocks (as hashes only) and drops expired ones', async () => {
    const store = new MemoryPasscodeStore();
    const first = setup(store).manager;
    await first.init();
    await first.set('482915');
    const { grant } = await unlockWith(first, '482915');
    const token = grant?.token ?? '';
    expect(JSON.stringify(store.record)).not.toContain(token);

    const restarted = setup(store).manager;
    await restarted.init();
    expect(restarted.gate({ ...ALICE, token }).ok).toBe(true);
    expect(restarted.gate({ userId: 'alice', sessionId: 'other', token }).ok).toBe(false);

    clock += 5 * 60_000;
    const later = setup(store).manager;
    await later.init();
    expect(later.gate({ ...ALICE, token }).ok).toBe(false);
  });

  it('a change of passcode revokes the saved unlocks too', async () => {
    const store = new MemoryPasscodeStore();
    const first = setup(store).manager;
    await first.init();
    await first.set('482915');
    const { grant } = await unlockWith(first, '482915');
    await first.set('111111', '482915');
    const restarted = setup(store).manager;
    await restarted.init();
    expect(restarted.gate({ ...ALICE, token: grant?.token ?? null }).ok).toBe(false);
  });
});
