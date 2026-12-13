/**
 * The passcode on the phone. The fake backend plays the PC: it really decrypts the request with
 * the PC's private key and seals the grant for the phone, so the end-to-end encryption is real.
 */
import {
  createUnlockKeyPair,
  type DeviceDto,
  openUnlockReply,
  openUnlockRequest,
  sealUnlockReply,
  type UnlockKeyPair,
  unlockPayloadSchema,
  unlockRequestSchema,
} from '@pc-remote/shared';
import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { pinKey } from '../src/pages/passcode.tsx';
import { apiError, FakeBackend, FakeLive, json, makeDevice, renderApp, type RecordedCall } from './helpers.tsx';

const PIN = '48291573';
const TOKEN = 'T'.repeat(43);
let pc: UnlockKeyPair;

beforeEach(async () => {
  localStorage.clear();
  pc = await createUnlockKeyPair();
});

function lockedDevice(overrides: Partial<DeviceDto> = {}): DeviceDto {
  return makeDevice({
    features: ['passcode', 'media', 'apps', 'schedule', 'activity'],
    passcode: { set: true, required: true, lockedUntil: null },
    unlockKey: pc.publicKey,
    ...overrides,
  });
}

/** What the PC does with an unlock request (only for the right passcode). */
function pcAnswers(options: { expiresIn?: number; seen?: unknown[]; stamps?: number[] } = {}) {
  return async (call: RecordedCall) => {
    options.seen?.push(call.body);
    const request = unlockRequestSchema.parse(call.body);
    const { payload, channel } = await openUnlockRequest(pc, 'dev-1', request);
    const { pin, ts } = unlockPayloadSchema.parse(payload);
    options.stamps?.push(ts);
    if (pin !== PIN) return apiError(403, 'wrong_passcode', 'Wrong passcode. 4 attempts left before it locks.');
    return json(200, { sealed: await sealUnlockReply(channel, { token: TOKEN, expiresIn: options.expiresIn ?? 300_000 }) });
  };
}

async function open(device: DeviceDto, prepare?: (backend: FakeBackend) => void) {
  const backend = new FakeBackend().signedIn().withDevices(device);
  prepare?.(backend);
  const live = new FakeLive();
  const view = renderApp('/devices/dev-1', backend, live);
  await screen.findByText(device.name, { selector: '.hero-title strong' });
  await waitFor(() => expect(live.active).toBe(true));
  live.connect();
  return view;
}

async function typePin(user: ReturnType<typeof renderApp>['user'], pin: string) {
  const keypad = screen.getByRole('group', { name: 'Passcode keypad' });
  for (const digit of pin) await user.click(within(keypad).getByRole('button', { name: digit }));
}

describe('passcode on the phone', () => {
  it('shows the keypad instead of the controls, and keeps the status visible', async () => {
    await open(lockedDevice());
    expect(screen.getByRole('heading', { name: 'Enter the passcode' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Power' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Shut down' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Live status')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Unlock' })).toBeDisabled();
  });

  it('unlocks end-to-end encrypted, then sends the token with every command', async () => {
    const seen: unknown[] = [];
    const { user, backend } = await open(lockedDevice(), (b) => b.overrides.set('POST /api/devices/dev-1/unlock', pcAnswers({ seen })));
    await typePin(user, PIN);
    expect(screen.getByRole('status', { name: '8 digits entered' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Unlock' }));

    expect(await screen.findByRole('heading', { name: 'Power' })).toBeInTheDocument();
    // What reached the server: only ciphertext and a one-time public key, never the passcode.
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0] as object).sort()).toEqual(['ct', 'epk', 'iv']);
    expect(JSON.stringify(backend.calls)).not.toContain(PIN);

    await user.click(screen.getByRole('button', { name: 'Lock' }));
    await waitFor(() =>
      expect(backend.callsTo('POST', '/api/devices/dev-1/commands').map((call) => call.body)).toEqual([
        { type: 'lock', params: {}, unlockToken: TOKEN },
      ]),
    );
    expect(screen.getByRole('button', { name: /^Unlocked for \d+:\d{2}\. Lock now$/ })).toBeInTheDocument();
  });

  it("time-stamps the request by the server's clock, not this phone's", async () => {
    const stamps: number[] = [];
    const skew = -(13 * 60 + 30) * 60_000;
    const { user } = await open(lockedDevice(), (b) => {
      b.overrides.set('POST /api/devices/dev-1/unlock', pcAnswers({ stamps }));
      b.overrides.set('GET /api/devices', () => {
        const response = json(200, { devices: [lockedDevice()] });
        response.headers.set('date', new Date(Date.now() + skew).toUTCString());
        return response;
      });
    });
    await typePin(user, PIN);
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    expect(await screen.findByRole('heading', { name: 'Power' })).toBeInTheDocument();
    expect(stamps).toHaveLength(1);
    expect(Math.abs((stamps[0] ?? 0) - (Date.now() + skew))).toBeLessThan(2_000);
  });

  it("fetches the PC's current key when the PC says the phone used an outdated one", async () => {
    const { user, backend } = await open(lockedDevice(), (b) =>
      b.overrides.set('POST /api/devices/dev-1/unlock', () =>
        json(400, { error: { code: 'bad_request', message: 'The PC could not decrypt the request.', details: { reason: 'key_mismatch' } } }),
      ),
    );
    const before = backend.callsTo('GET', '/api/devices').length;
    await typePin(user, PIN);
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    expect(await screen.findByText('The PC could not decrypt the request.')).toBeInTheDocument();
    await waitFor(() => expect(backend.callsTo('GET', '/api/devices').length).toBe(before + 1));
  });

  it('says how many attempts are left after a wrong passcode', async () => {
    const { user } = await open(lockedDevice(), (b) => b.overrides.set('POST /api/devices/dev-1/unlock', pcAnswers()));
    await typePin(user, '0000');
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    expect(await screen.findByText('Wrong passcode. 4 attempts left before it locks.')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: '0 digits entered' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Power' })).not.toBeInTheDocument();
  });

  it('shows the lockout with a countdown and disables the keypad', async () => {
    const lockedUntil = new Date(Date.now() + 4 * 60_000 + 30_000).toISOString();
    await open(lockedDevice({ passcode: { set: true, required: true, lockedUntil } }));
    expect(screen.getByText(/Too many wrong passcodes\. Try again in 4:[23]\d\./)).toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'Passcode keypad' })).getByRole('button', { name: '5' })).toBeDisabled();
  });

  it('locks again when the unlock expires', async () => {
    const { user } = await open(lockedDevice(), (b) => b.overrides.set('POST /api/devices/dev-1/unlock', pcAnswers({ expiresIn: 5_400 })));
    await typePin(user, PIN);
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    expect(await screen.findByRole('heading', { name: 'Power' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Enter the passcode' }, { timeout: 3000 })).toBeInTheDocument();
  });

  it('asks again when the server or the PC refuses the token', async () => {
    const { user, backend } = await open(lockedDevice(), (b) => {
      b.overrides.set('POST /api/devices/dev-1/unlock', pcAnswers());
      b.overrides.set('POST /api/devices/dev-1/commands', () => apiError(403, 'unlock_required', 'This PC is locked.'));
    });
    await typePin(user, PIN);
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    await user.click(await screen.findByRole('button', { name: 'Lock' }));
    expect(await screen.findByRole('heading', { name: 'Enter the passcode' })).toBeInTheDocument();
    expect(backend.callsTo('POST', '/api/devices/dev-1/commands')).toHaveLength(1);
  });

  it('asks to finish the setup on the PC when a passcode is required but not set yet', async () => {
    await open(lockedDevice({ passcode: { set: false, required: true, lockedUntil: null } }));
    expect(screen.getByRole('heading', { name: /Finish setting up/ })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Power' })).not.toBeInTheDocument();
  });

  it('suggests a passcode for an existing PC without one, and keeps the controls', async () => {
    await open(lockedDevice({ passcode: { set: false, required: false, lockedUntil: null } }));
    expect(screen.getByText(/Tip: set a passcode in PC Remote on this PC/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Power' })).toBeInTheDocument();
  });

  it('warns when the PC key changed since the last unlock, until the codes are compared', async () => {
    const before = await createUnlockKeyPair();
    pinKey('dev-1', before.publicKey);
    const { user } = await open(lockedDevice());
    expect(screen.getByRole('alert')).toHaveTextContent("This PC's security code changed");
    expect(within(screen.getByRole('group', { name: 'Passcode keypad' })).getByRole('button', { name: '1' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'The codes match' }));
    expect(within(screen.getByRole('group', { name: 'Passcode keypad' })).getByRole('button', { name: '1' })).toBeEnabled();
  });

  it('the grant can only be opened by the phone that asked', async () => {
    // Sanity check of the fake PC: a grant sealed for one request does not open with another.
    const first = await import('@pc-remote/shared').then((m) => m.sealUnlockRequest(pc.publicKey, 'dev-1', { pin: PIN, ts: 1 }));
    const second = await import('@pc-remote/shared').then((m) => m.sealUnlockRequest(pc.publicKey, 'dev-1', { pin: PIN, ts: 1 }));
    const { channel } = await openUnlockRequest(pc, 'dev-1', first.request);
    const sealed = await sealUnlockReply(channel, { token: TOKEN, expiresIn: 1000 });
    await expect(openUnlockReply(second.channel, sealed)).rejects.toThrow();
  });
});
