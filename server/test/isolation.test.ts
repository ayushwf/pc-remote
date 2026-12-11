/**
 * Cross-user isolation: user A must never be able to see, pair, rename, unpair, command
 * or observe user B's devices, and a device can only act on its own commands.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import type { CommandDto, DeviceDto } from '@pc-remote/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bearer,
  confirmPairing,
  createPairingCode,
  createTestServer,
  type PairedSetup,
  registerDevice,
  sendCommand,
  setupPairedDevice,
  signup,
  TestAgent,
  TestPhone,
  type TestServer,
  type TestUser,
} from './helpers.ts';

let server: TestServer;
let alice: PairedSetup;
let bob: PairedSetup;

beforeEach(async () => {
  server = await createTestServer({ listen: true });
  alice = await setupPairedDevice(server.app, 'Alice PC');
  bob = await setupPairedDevice(server.app, 'Bob PC');
});

afterEach(async () => {
  await server.close();
});

const as = (user: TestUser) => bearer(user.accessToken);

describe('user A vs user B devices', () => {
  it('A cannot see B’s devices', async () => {
    const list = await server.app.inject({ method: 'GET', url: '/api/devices', headers: as(alice.user) });
    const ids = list.json<{ devices: DeviceDto[] }>().devices.map((d) => d.id);
    expect(ids).toEqual([alice.deviceId]);

    const detail = await server.app.inject({ method: 'GET', url: `/api/devices/${bob.deviceId}`, headers: as(alice.user) });
    expect(detail.statusCode).toBe(404);
    // Same answer as for an id that does not exist at all.
    const missing = await server.app.inject({
      method: 'GET',
      url: '/api/devices/00000000-0000-4000-8000-000000000000',
      headers: as(alice.user),
    });
    expect(missing.statusCode).toBe(404);
    expect(detail.json()).toEqual(missing.json());
  });

  it('A cannot rename B’s device', async () => {
    const res = await server.app.inject({
      method: 'PATCH',
      url: `/api/devices/${bob.deviceId}`,
      headers: as(alice.user),
      payload: { name: 'pwned' },
    });
    expect(res.statusCode).toBe(404);
    const row = await server.app.ctx.db.device.findUniqueOrThrow({ where: { id: bob.deviceId } });
    expect(row.name).toBe('Bob PC');
  });

  it('A cannot unpair B’s device', async () => {
    const res = await server.app.inject({ method: 'DELETE', url: `/api/devices/${bob.deviceId}`, headers: as(alice.user) });
    expect(res.statusCode).toBe(404);
    const row = await server.app.ctx.db.device.findUniqueOrThrow({ where: { id: bob.deviceId } });
    expect(row.revoked).toBe(false);
  });

  it('A cannot command B’s device, and nothing reaches B’s PC', async () => {
    const bobAgent = await TestAgent.connect(server.wsBase, bob.deviceToken);
    const res = await sendCommand(server.app, alice.user.accessToken, bob.deviceId, { type: 'shutdown' });
    expect(res.statusCode).toBe(404);
    expect(await server.app.ctx.db.command.count({ where: { deviceId: bob.deviceId } })).toBe(0);
    await sleep(150);
    expect(bobAgent.queue.all().filter((m) => m.type === 'command')).toEqual([]);
    await bobAgent.close();
  });

  it('A cannot read B’s command history, commands or screenshots', async () => {
    const created = await sendCommand(server.app, bob.user.accessToken, bob.deviceId, { type: 'lock' });
    const commandId = created.json<{ command: CommandDto }>().command.id;

    for (const url of [
      `/api/devices/${bob.deviceId}/commands`,
      `/api/commands/${commandId}`,
      `/api/commands/${commandId}/screenshot`,
    ]) {
      const res = await server.app.inject({ method: 'GET', url, headers: as(alice.user) });
      expect(res.statusCode, url).toBe(404);
    }
    // Bob can.
    const own = await server.app.inject({ method: 'GET', url: `/api/commands/${commandId}`, headers: as(bob.user) });
    expect(own.statusCode).toBe(200);
  });

  it('A cannot pair B’s PC with B’s code, and the attempt does not burn B’s code', async () => {
    const bobDevice = await registerDevice(server.app, bob.user.accessToken, 'Bob laptop');
    const { code } = await createPairingCode(server.app, bobDevice.deviceToken);

    const attempt = await confirmPairing(server.app, alice.user.accessToken, code);
    expect(attempt.statusCode).toBe(400);
    expect(attempt.json()).toMatchObject({ error: { code: 'invalid_code' } });
    const row = await server.app.ctx.db.device.findUniqueOrThrow({ where: { id: bobDevice.deviceId } });
    expect(row.pairedAt).toBeNull();
    expect(row.userId).toBe(bob.user.userId);

    expect((await confirmPairing(server.app, bob.user.accessToken, code)).statusCode).toBe(200);
  });

  it('A’s live socket never receives events about B’s devices', async () => {
    const alicePhone = await TestPhone.connect(server.wsBase, alice.user.accessToken);
    const bobPhone = await TestPhone.connect(server.wsBase, bob.user.accessToken);
    const bobAgent = await TestAgent.connect(server.wsBase, bob.deviceToken);
    bobAgent.heartbeat();
    await bobPhone.next('device_status', 3000, (m) => m.deviceId === bob.deviceId && m.online);

    await sendCommand(server.app, bob.user.accessToken, bob.deviceId, { type: 'lock' });
    await bobPhone.next('command_update');
    await server.app.inject({
      method: 'PATCH',
      url: `/api/devices/${bob.deviceId}`,
      headers: as(bob.user),
      payload: { name: 'Bob renamed' },
    });
    await bobPhone.next('device_updated');
    await sleep(150);

    const leaked = alicePhone.queue
      .all()
      .filter(
        (m) =>
          (m.type === 'device_status' && m.deviceId === bob.deviceId) ||
          (m.type === 'command_update' && m.command.deviceId === bob.deviceId) ||
          (m.type === 'device_updated' && m.device.id === bob.deviceId),
      );
    expect(leaked).toEqual([]);
    await Promise.all([alicePhone.close(), bobPhone.close(), bobAgent.close()]);
  });
});

describe('device credentials', () => {
  it('a device token cannot call user endpoints', async () => {
    const res = await server.app.inject({ method: 'GET', url: '/api/devices', headers: bearer(bob.deviceToken) });
    expect(res.statusCode).toBe(401);
    const cmd = await sendCommand(server.app, bob.deviceToken, bob.deviceId, { type: 'lock' });
    expect(cmd.statusCode).toBe(401);
  });

  it('an agent cannot report results for another device’s command', async () => {
    const aliceAgent = await TestAgent.connect(server.wsBase, alice.deviceToken);
    const bobAgent = await TestAgent.connect(server.wsBase, bob.deviceToken);
    const created = await sendCommand(server.app, alice.user.accessToken, alice.deviceId, { type: 'lock' });
    const { command } = created.json<{ command: CommandDto }>();
    await aliceAgent.next('command');

    bobAgent.result(command.id, false, { error: 'spoofed by bob' });
    await sleep(150);
    let row = await server.app.ctx.db.command.findUniqueOrThrow({ where: { id: command.id } });
    expect(row.status).toBe('delivered');

    aliceAgent.result(command.id, true, { result: { kind: 'message', message: 'Locked' } });
    await sleep(150);
    row = await server.app.ctx.db.command.findUniqueOrThrow({ where: { id: command.id } });
    expect(row.status).toBe('succeeded');
    await Promise.all([aliceAgent.close(), bobAgent.close()]);
  });

  it('a phone socket from a foreign origin is refused', async () => {
    const other: TestUser = await signup(server.app);
    await expect(TestPhone.connect(server.wsBase, other.accessToken, 'https://evil.example')).rejects.toThrow(/403/);
  });
});
