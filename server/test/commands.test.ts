import { setTimeout as sleep } from 'node:timers/promises';
import { type CommandDto, type DeviceDto, WS_CLOSE } from '@pc-remote/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXPIRED_MESSAGE, RESULT_TIMEOUT_MESSAGE } from '../src/services/commands.ts';
import {
  bearer,
  createTestServer,
  openSocket,
  type PairedSetup,
  sendCommand,
  setupPairedDevice,
  TestAgent,
  TestPhone,
  type TestServer,
} from './helpers.ts';

/** A valid 1x1 PNG. */
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

let server: TestServer;
let setup: PairedSetup;

beforeEach(async () => {
  server = await createTestServer({ listen: true });
  setup = await setupPairedDevice(server.app);
});

afterEach(async () => {
  await server.close();
});

const send = (body: unknown) => sendCommand(server.app, setup.user.accessToken, setup.deviceId, body);
const getCommand = async (id: string) => {
  const res = await server.app.inject({ method: 'GET', url: `/api/commands/${id}`, headers: bearer(setup.user.accessToken) });
  return res.json<{ command: CommandDto }>().command;
};

describe('command lifecycle', () => {
  it('pending -> delivered -> succeeded for an online PC, with live updates to the phone', async () => {
    const agent = await TestAgent.connect(server.wsBase, setup.deviceToken);
    const phone = await TestPhone.connect(server.wsBase, setup.user.accessToken);

    const res = await send({ type: 'volume_set', params: { level: 35 } });
    expect(res.statusCode).toBe(202);
    const created = res.json<{ command: CommandDto }>().command;
    expect(created.status).toBe('delivered');

    const delivered = await agent.next('command');
    expect(delivered).toMatchObject({
      commandId: created.id,
      command: { type: 'volume_set', params: { level: 35 } },
    });

    agent.result(created.id, true, { result: { kind: 'volume', level: 35, muted: false, message: 'Volume 35%' } });
    const update = await phone.next('command_update', 3000, (m) => m.command.status === 'succeeded');
    expect(update.command).toMatchObject({
      id: created.id,
      status: 'succeeded',
      result: { kind: 'volume', level: 35, muted: false },
    });
    const stored = await getCommand(created.id);
    expect(stored.status).toBe('succeeded');
    expect(stored.deliveredAt).not.toBeNull();
    expect(stored.completedAt).not.toBeNull();

    const audit = await server.app.ctx.db.auditLog.findMany({ where: { commandId: created.id }, orderBy: { createdAt: 'asc' } });
    expect(audit.map((a) => a.action)).toEqual(['command.sent', 'command.succeeded']);
    expect(audit[0]?.userId).toBe(setup.user.userId);
    expect(audit[0]?.deviceId).toBe(setup.deviceId);
    await Promise.all([agent.close(), phone.close()]);
  });

  it('records failures reported by the PC', async () => {
    const agent = await TestAgent.connect(server.wsBase, setup.deviceToken);
    const created = (await send({ type: 'lock' })).json<{ command: CommandDto }>().command;
    await agent.next('command');
    agent.result(created.id, false, { error: 'Remote control is paused on this PC' });
    await sleep(150);
    const stored = await getCommand(created.id);
    expect(stored.status).toBe('failed');
    expect(stored.error).toBe('Remote control is paused on this PC');
    await agent.close();
  });

  it('expires a command that is not delivered within 60 seconds and never delivers it later', async () => {
    const phone = await TestPhone.connect(server.wsBase, setup.user.accessToken);
    const created = (await send({ type: 'shutdown', params: { delaySeconds: 0 } })).json<{ command: CommandDto }>().command;
    expect(created.status).toBe('pending');
    expect(new Date(created.expiresAt).getTime() - new Date(created.createdAt).getTime()).toBe(60_000);

    server.clock.advance(59_000);
    await server.app.ctx.services.commands.sweep();
    expect((await getCommand(created.id)).status).toBe('pending');

    server.clock.advance(1_001);
    await server.app.ctx.services.commands.sweep();
    const expired = await getCommand(created.id);
    expect(expired.status).toBe('expired');
    expect(expired.error).toBe(EXPIRED_MESSAGE);
    await phone.next('command_update', 3000, (m) => m.command.id === created.id && m.command.status === 'expired');

    // The PC comes online hours later: the shutdown must NOT be delivered.
    server.clock.advance(3 * 3600_000);
    const agent = await TestAgent.connect(server.wsBase, setup.deviceToken);
    await sleep(200);
    expect(agent.queue.all().filter((m) => m.type === 'command')).toEqual([]);
    expect(await server.app.ctx.db.auditLog.count({ where: { action: 'command.expired' } })).toBe(1);
    await Promise.all([agent.close(), phone.close()]);
  });

  it('delivers a pending command when the PC reconnects within the window', async () => {
    const created = (await send({ type: 'lock' })).json<{ command: CommandDto }>().command;
    expect(created.status).toBe('pending');
    server.clock.advance(30_000);
    const agent = await TestAgent.open(server.wsBase, setup.deviceToken);
    await agent.next('auth_ok');
    const delivered = await agent.next('command');
    expect(delivered.commandId).toBe(created.id);
    expect((await getCommand(created.id)).status).toBe('delivered');
    await agent.close();
  });

  it('fails a delivered command when the PC never reports a result', async () => {
    const agent = await TestAgent.connect(server.wsBase, setup.deviceToken);
    const created = (await send({ type: 'sleep' })).json<{ command: CommandDto }>().command;
    await agent.next('command');
    server.clock.advance(121_000);
    await server.app.ctx.services.commands.sweep();
    const stored = await getCommand(created.id);
    expect(stored.status).toBe('failed');
    expect(stored.error).toBe(RESULT_TIMEOUT_MESSAGE);

    // A late result is ignored.
    agent.result(created.id, true);
    await sleep(150);
    expect((await getCommand(created.id)).status).toBe('failed');
    await agent.close();
  });

  it('ignores duplicate results', async () => {
    const agent = await TestAgent.connect(server.wsBase, setup.deviceToken);
    const created = (await send({ type: 'lock' })).json<{ command: CommandDto }>().command;
    await agent.next('command');
    agent.result(created.id, true, { result: { kind: 'message', message: 'Locked' } });
    agent.result(created.id, false, { error: 'second result' });
    await sleep(200);
    const stored = await getCommand(created.id);
    expect(stored.status).toBe('succeeded');
    expect(stored.error).toBeNull();
    await agent.close();
  });

  it('stores screenshots and serves them only to the owner', async () => {
    const agent = await TestAgent.connect(server.wsBase, setup.deviceToken);
    const created = (await send({ type: 'screenshot' })).json<{ command: CommandDto }>().command;
    await agent.next('command');
    agent.result(created.id, true, {
      result: { kind: 'screenshot', mime: 'image/png', width: 1, height: 1, dataBase64: PNG_1X1 },
    });
    await sleep(200);
    const stored = await getCommand(created.id);
    expect(stored.status).toBe('succeeded');
    expect(stored.result).toEqual({ kind: 'screenshot', mime: 'image/png', width: 1, height: 1, sizeBytes: 70 });

    const image = await server.app.inject({
      method: 'GET',
      url: `/api/commands/${created.id}/screenshot`,
      headers: bearer(setup.user.accessToken),
    });
    expect(image.statusCode).toBe(200);
    expect(image.headers['content-type']).toBe('image/png');
    expect(image.headers['cache-control']).toBe('private, no-store');
    expect(image.rawPayload.equals(Buffer.from(PNG_1X1, 'base64'))).toBe(true);
    await agent.close();
  });

  it('rejects screenshots that are not real images and results of the wrong kind', async () => {
    const agent = await TestAgent.connect(server.wsBase, setup.deviceToken);
    const shot = (await send({ type: 'screenshot' })).json<{ command: CommandDto }>().command;
    await agent.next('command');
    agent.result(shot.id, true, {
      result: { kind: 'screenshot', mime: 'image/png', width: 1, height: 1, dataBase64: Buffer.from('not a png').toString('base64') },
    });
    const lock = (await send({ type: 'lock' })).json<{ command: CommandDto }>().command;
    await agent.next('command', 3000, (m) => m.commandId === lock.id);
    agent.result(lock.id, true, {
      result: { kind: 'screenshot', mime: 'image/png', width: 1, height: 1, dataBase64: PNG_1X1 },
    });
    await sleep(200);
    expect(await getCommand(shot.id)).toMatchObject({ status: 'failed', error: 'The PC returned an invalid screenshot' });
    expect(await getCommand(lock.id)).toMatchObject({ status: 'failed', error: 'The PC returned an invalid result' });
    await agent.close();
  });

  it('lists history newest first with a limit', async () => {
    for (const type of ['lock', 'sleep', 'system_status']) {
      await send({ type });
      server.clock.advance(1000);
    }
    const res = await server.app.inject({
      method: 'GET',
      url: `/api/devices/${setup.deviceId}/commands?limit=2`,
      headers: bearer(setup.user.accessToken),
    });
    const { commands } = res.json<{ commands: CommandDto[] }>();
    expect(commands.map((c) => c.type)).toEqual(['system_status', 'sleep']);
  });
});

describe('command validation', () => {
  it.each([
    [{ type: 'exec', params: { command: 'calc.exe' } }],
    [{ type: 'volume_set', params: { level: 150 } }],
    [{ type: 'volume_set', params: {} }],
    [{ type: 'open_url', params: { url: 'javascript:alert(1)' } }],
    [{ type: 'open_url', params: { url: 'file:///etc/passwd' } }],
    [{ type: 'show_message', params: { text: 'x'.repeat(501) } }],
    [{ type: 'shutdown', params: { delaySeconds: 42 } }],
    [{ type: 'lock', params: { extra: true } }],
    [{}],
  ])('rejects %j without creating a command', async (body) => {
    const res = await send(body);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'validation_error' } });
    expect(await server.app.ctx.db.command.count()).toBe(0);
  });

  it('rate limits commands per user', async () => {
    await server.close();
    server = await createTestServer({ listen: true, config: { rateLimits: { commands: { max: 3, windowMs: 60_000 } } } });
    setup = await setupPairedDevice(server.app);
    for (let i = 0; i < 3; i++) expect((await send({ type: 'lock' })).statusCode).toBe(202);
    const blocked = await send({ type: 'lock' });
    expect(blocked.statusCode).toBe(429);
  });
});

describe('device management', () => {
  it('unpairing immediately disconnects the PC, kills its token and fails open commands', async () => {
    const agent = await TestAgent.connect(server.wsBase, setup.deviceToken);
    const created = (await send({ type: 'lock' })).json<{ command: CommandDto }>().command;
    await agent.next('command');

    const res = await server.app.inject({
      method: 'DELETE',
      url: `/api/devices/${setup.deviceId}`,
      headers: bearer(setup.user.accessToken),
    });
    expect(res.statusCode).toBe(204);
    expect(await agent.closed).toBe(WS_CLOSE.revoked);
    expect(await getCommand(created.id)).toMatchObject({ status: 'failed', error: 'The PC was unpaired' });

    const self = await server.app.inject({ method: 'GET', url: '/api/agent/me', headers: bearer(setup.deviceToken) });
    expect(self.statusCode).toBe(401);
    const retry = await TestAgent.open(server.wsBase, setup.deviceToken);
    expect(await retry.closed).toBe(WS_CLOSE.unauthorized);

    const list = await server.app.inject({ method: 'GET', url: '/api/devices', headers: bearer(setup.user.accessToken) });
    expect(list.json<{ devices: DeviceDto[] }>().devices).toEqual([]);
    expect((await send({ type: 'lock' })).statusCode).toBe(404);
  });

  it('renaming notifies the PC and the phone', async () => {
    const agent = await TestAgent.connect(server.wsBase, setup.deviceToken);
    const phone = await TestPhone.connect(server.wsBase, setup.user.accessToken);
    const res = await server.app.inject({
      method: 'PATCH',
      url: `/api/devices/${setup.deviceId}`,
      headers: bearer(setup.user.accessToken),
      payload: { name: '  Living room PC ' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ device: DeviceDto }>().device.name).toBe('Living room PC');
    expect((await agent.next('renamed')).name).toBe('Living room PC');
    expect((await phone.next('device_updated')).device.name).toBe('Living room PC');
    await Promise.all([agent.close(), phone.close()]);
  });

  it('knows the paused/dry-run state from the auth frame, before the first heartbeat', async () => {
    const phone = await TestPhone.connect(server.wsBase, setup.user.accessToken);
    await phone.next('device_status');
    const agent = await TestAgent.connect(server.wsBase, setup.deviceToken, { paused: true, dryRun: true });
    const online = await phone.next('device_status', 3000, (m) => m.online);
    expect(online).toMatchObject({ paused: true, dryRun: true });
    const list = await server.app.inject({ method: 'GET', url: '/api/devices', headers: bearer(setup.user.accessToken) });
    expect(list.json<{ devices: DeviceDto[] }>().devices[0]).toMatchObject({ online: true, paused: true, dryRun: true });
    await Promise.all([agent.close(), phone.close()]);
  });

  it('reports online/offline, stats and paused state live', async () => {
    const phone = await TestPhone.connect(server.wsBase, setup.user.accessToken);
    const initial = await phone.next('device_status');
    expect(initial).toMatchObject({ deviceId: setup.deviceId, online: false });

    const agent = await TestAgent.connect(server.wsBase, setup.deviceToken);
    await phone.next('device_status', 3000, (m) => m.online);
    agent.heartbeat(true);
    const paused = await phone.next('device_status', 3000, (m) => m.paused);
    expect(paused.stats).toMatchObject({ cpuPercent: 12.5, battery: { percent: 80, charging: true } });

    const list = await server.app.inject({ method: 'GET', url: '/api/devices', headers: bearer(setup.user.accessToken) });
    expect(list.json<{ devices: DeviceDto[] }>().devices[0]).toMatchObject({ online: true, paused: true, dryRun: true });

    await agent.close();
    const offline = await phone.next('device_status', 3000, (m) => !m.online);
    expect(offline.lastSeenAt).not.toBeNull();
    await phone.close();
  });
});

describe('websocket protocol', () => {
  it('closes agent sockets with bad tokens, bad frames or frames before auth', async () => {
    const badToken = await TestAgent.open(server.wsBase, 'pcr_dev_not-a-real-token-value');
    expect(await badToken.closed).toBe(WS_CLOSE.unauthorized);

    const ws = await openSocket(`${server.wsBase}/ws/agent`);
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    ws.send('{not json');
    expect(await closed).toBe(WS_CLOSE.protocolError);

    const early = await openSocket(`${server.wsBase}/ws/agent`);
    const earlyClosed = new Promise<number>((resolve) => early.on('close', (code) => resolve(code)));
    early.send(JSON.stringify({ type: 'heartbeat', paused: false, dryRun: true, stats: {} }));
    expect(await earlyClosed).toBe(WS_CLOSE.protocolError); // invalid stats -> schema violation
  });

  it('replaces an older connection of the same device', async () => {
    const first = await TestAgent.connect(server.wsBase, setup.deviceToken);
    const second = await TestAgent.connect(server.wsBase, setup.deviceToken);
    expect(await first.closed).toBe(WS_CLOSE.replaced);
    const created = (await send({ type: 'lock' })).json<{ command: CommandDto }>().command;
    expect((await second.next('command')).commandId).toBe(created.id);
    await second.close();
  });

  it('rejects phone sockets with invalid tokens and unknown paths', async () => {
    const ws = await openSocket(`${server.wsBase}/ws/client`, { origin: 'http://localhost:5173' });
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    ws.send(JSON.stringify({ type: 'auth', accessToken: 'nope' }));
    expect(await closed).toBe(WS_CLOSE.unauthorized);
    await expect(openSocket(`${server.wsBase}/ws/other`)).rejects.toThrow(/404/);
  });
});
