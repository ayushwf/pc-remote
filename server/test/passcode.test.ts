/**
 * v2 passcode on the server: it relays end-to-end encrypted unlock requests (and so never sees
 * the passcode), passes unlock tokens to the PC without storing them, and refuses commands for
 * a locked PC early.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type CommandDto,
  createUnlockKeyPair,
  type DeviceDto,
  openUnlockRequest,
  sealUnlockReply,
  sealUnlockRequest,
  type UnlockKeyPair,
} from '@pc-remote/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bearer,
  createTestServer,
  type PairedSetup,
  PASSWORD,
  sendCommand,
  setupPairedDevice,
  signup,
  TestAgent,
  type TestServer,
} from './helpers.ts';

const FEATURES = ['media', 'apps', 'schedule', 'activity', 'passcode'];
const PIN = '48291573';
const TOKEN = 'k'.repeat(43);

let server: TestServer;
let setup: PairedSetup;
let keys: UnlockKeyPair;

beforeEach(async () => {
  server = await createTestServer({ listen: true });
  setup = await setupPairedDevice(server.app);
  keys = await createUnlockKeyPair();
});

afterEach(async () => {
  await server.close();
});

const passcodeAgent = (passcode = { set: true, required: true, lockedUntil: null as number | null }) =>
  TestAgent.connect(server.wsBase, setup.deviceToken, { protocol: 2, features: FEATURES, passcode, unlockKey: keys.publicKey });

const postUnlock = (body: unknown, accessToken = setup.user.accessToken, deviceId = setup.deviceId) =>
  server.app.inject({
    method: 'POST',
    url: `/api/devices/${deviceId}/unlock`,
    headers: bearer(accessToken),
    payload: body as Record<string, unknown>,
  });

async function sealed(pin = PIN) {
  return sealUnlockRequest(keys.publicKey, setup.deviceId, { pin, ts: Date.now() });
}

describe('unlock relay', () => {
  it('relays the sealed request with the authenticated origin and returns the sealed grant', async () => {
    const agent = await passcodeAgent();
    const { request } = await sealed();
    const pending = postUnlock(request);
    const relayed = await agent.next('unlock');
    expect(relayed.origin.userId).toBe(setup.user.userId);
    expect(relayed.origin.sessionId).toMatch(/.+/);
    expect(relayed.request).toEqual(request);

    // The PC opens it (only it can) and answers.
    const { payload, channel } = await openUnlockRequest(keys, setup.deviceId, relayed.request);
    expect(payload).toMatchObject({ pin: PIN });
    const grant = await sealUnlockReply(channel, { token: TOKEN, expiresIn: 300_000 });
    agent.send({ type: 'unlock_result', requestId: relayed.requestId, outcome: 'ok', sealed: grant });
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ sealed: grant });
    await agent.close();
  });

  it('never sees, stores or logs the passcode', async () => {
    const agent = await passcodeAgent();
    const { request } = await sealed();
    const pending = postUnlock(request);
    const relayed = await agent.next('unlock');
    agent.send({ type: 'unlock_result', requestId: relayed.requestId, outcome: 'wrong', attemptsLeft: 4 });
    await pending;
    // Everything the server handled or kept: the relayed frame, the device row, the audit log.
    expect(JSON.stringify(relayed)).not.toContain(PIN);
    const device = await server.app.ctx.db.device.findUnique({ where: { id: setup.deviceId } });
    expect(JSON.stringify(device)).not.toContain(PIN);
    const audit = await server.app.ctx.db.auditLog.findMany({ where: { deviceId: setup.deviceId } });
    expect(audit.map((a) => a.action)).toContain('device.unlock_failed');
    expect(JSON.stringify(audit)).not.toContain(PIN);
    expect(JSON.stringify(audit)).not.toContain(request.ct);
    await agent.close();
  });

  it('turns the PC answer into clear errors: wrong passcode, locked, not set', async () => {
    const agent = await passcodeAgent();
    const ask = async (answer: Record<string, unknown>) => {
      const pending = postUnlock((await sealed()).request);
      const relayed = await agent.next('unlock');
      agent.send({ type: 'unlock_result', requestId: relayed.requestId, ...answer });
      return pending;
    };
    const wrong = await ask({ outcome: 'wrong', attemptsLeft: 3 });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json()).toMatchObject({ error: { code: 'wrong_passcode', details: { attemptsLeft: 3 } } });
    const until = Date.now() + 5 * 60_000;
    const locked = await ask({ outcome: 'locked', lockedUntil: until });
    expect(locked.statusCode).toBe(423);
    expect(locked.json()).toMatchObject({ error: { code: 'passcode_locked', details: { lockedUntil: new Date(until).toISOString() } } });
    expect((await ask({ outcome: 'not_set' })).json()).toMatchObject({ error: { code: 'passcode_not_set' } });
    expect((await ask({ outcome: 'invalid' })).statusCode).toBe(400);
    await agent.close();
  });

  it("only the PC the request went to can answer it, and other users cannot unlock someone's PC", async () => {
    const agent = await passcodeAgent();
    const other = await setupPairedDevice(server.app, 'Other PC');
    const otherAgent = await TestAgent.connect(server.wsBase, other.deviceToken, { protocol: 2, features: FEATURES });

    const pending = postUnlock((await sealed()).request);
    const relayed = await agent.next('unlock');
    otherAgent.send({ type: 'unlock_result', requestId: relayed.requestId, outcome: 'ok', sealed: { iv: 'a'.repeat(16), ct: 'b'.repeat(40) } });
    await sleep(100);
    agent.send({ type: 'unlock_result', requestId: relayed.requestId, outcome: 'wrong', attemptsLeft: 4 });
    expect((await pending).statusCode).toBe(403);

    const mallory = await signup(server.app);
    expect((await postUnlock((await sealed()).request, mallory.accessToken)).statusCode).toBe(404);
    await Promise.all([agent.close(), otherAgent.close()]);
  });

  it('fails fast when the PC is offline, disconnects mid-way or runs v1', async () => {
    expect((await postUnlock((await sealed()).request)).json()).toMatchObject({ error: { code: 'pc_offline' } });
    const agent = await passcodeAgent();
    const pending = postUnlock((await sealed()).request);
    await agent.next('unlock');
    await agent.close();
    expect((await pending).json()).toMatchObject({ error: { code: 'pc_offline' } });
    const v1 = await TestAgent.connect(server.wsBase, setup.deviceToken);
    expect((await postUnlock((await sealed()).request)).json()).toMatchObject({ error: { code: 'not_supported' } });
    await v1.close();
  });

  it('accepts only a well-formed sealed request', async () => {
    const agent = await passcodeAgent();
    const { request } = await sealed();
    for (const body of [{}, { ...request, pin: PIN }, { ...request, epk: 'short' }, { pin: PIN }]) {
      expect((await postUnlock(body)).statusCode).toBe(400);
    }
    expect(agent.queue.all().filter((m) => m.type === 'unlock')).toEqual([]);
    await agent.close();
  });
});

describe('commands for a PC with a passcode', () => {
  const send = (body: unknown, accessToken = setup.user.accessToken) => sendCommand(server.app, accessToken, setup.deviceId, body);

  it('refuses commands without an unlock token before they reach the PC', async () => {
    const agent = await passcodeAgent();
    const res = await send({ type: 'lock' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: { code: 'unlock_required' } });
    expect((await send({ type: 'lock', unlockToken: 'not a token' })).statusCode).toBe(400);
    await sleep(100);
    expect(agent.queue.all().filter((m) => m.type === 'command')).toEqual([]);
    await agent.close();
  });

  it('passes the token and the sender session to the PC, and never stores the token', async () => {
    const agent = await passcodeAgent();
    const res = await send({ type: 'lock', unlockToken: TOKEN });
    expect(res.statusCode).toBe(202);
    const command = res.json<{ command: CommandDto }>().command;
    const delivered = await agent.next('command');
    expect(delivered.auth).toEqual({ userId: setup.user.userId, sessionId: expect.any(String), token: TOKEN });
    expect(command.params).toEqual({});
    const row = await server.app.ctx.db.command.findUnique({ where: { id: command.id } });
    expect(JSON.stringify(row)).not.toContain(TOKEN);
    const audit = await server.app.ctx.db.auditLog.findMany({ where: { commandId: command.id } });
    expect(JSON.stringify(audit)).not.toContain(TOKEN);
    await agent.close();
  });

  it('tells each phone session apart (tokens are bound to the session on the PC)', async () => {
    const agent = await passcodeAgent();
    const login = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: setup.user.email, password: PASSWORD },
    });
    const secondPhone = login.json<{ accessToken: string }>().accessToken;
    await send({ type: 'lock', unlockToken: TOKEN });
    await send({ type: 'lock', unlockToken: TOKEN }, secondPhone);
    const first = await agent.next('command');
    const second = await agent.next('command');
    expect(first.auth?.sessionId).not.toBe(second.auth?.sessionId);
    await agent.close();
  });

  it('asks to set a passcode on a newly paired PC that has none yet', async () => {
    const agent = await passcodeAgent({ set: false, required: true, lockedUntil: null });
    expect((await send({ type: 'lock' })).json()).toMatchObject({ error: { code: 'passcode_not_set' } });
    await agent.close();
  });

  it('still lets existing PCs without a passcode run commands', async () => {
    const agent = await passcodeAgent({ set: false, required: false, lockedUntil: null });
    expect((await send({ type: 'lock' })).statusCode).toBe(202);
    expect((await agent.next('command')).auth).toMatchObject({ token: null });
    await agent.close();
  });

  it('shows the passcode state and key to the phone, also while the PC is offline', async () => {
    const until = Date.now() + 60_000;
    const agent = await passcodeAgent({ set: true, required: true, lockedUntil: until });
    await agent.close();
    await sleep(100);
    const res = await server.app.inject({ method: 'GET', url: '/api/devices', headers: bearer(setup.user.accessToken) });
    const device = res.json<{ devices: DeviceDto[] }>().devices[0];
    expect(device?.passcode).toEqual({ set: true, required: true, lockedUntil: new Date(until).toISOString() });
    expect(device?.unlockKey).toBe(keys.publicKey);
    // Offline but known to have a passcode: still refused without a token.
    expect((await send({ type: 'lock' })).statusCode).toBe(403);
  });
});
