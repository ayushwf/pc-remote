import type { DeviceDto } from '@pc-remote/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bearer,
  confirmPairing,
  createPairingCode,
  createTestServer,
  registerDevice,
  signup,
  TestAgent,
  type TestServer,
} from './helpers.ts';

let server: TestServer;
afterEach(async () => {
  await server?.close();
});

const listDevices = async (token: string) => {
  const res = await server.app.inject({ method: 'GET', url: '/api/devices', headers: bearer(token) });
  return res.json<{ devices: DeviceDto[] }>().devices;
};

describe('device registration', () => {
  it('requires a logged-in user', async () => {
    server = await createTestServer();
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/agent/register',
      payload: { name: 'PC', platform: 'win32', hostname: 'pc', agentVersion: '1.0.0' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns a device token once and stores only its hash; unpaired devices are not listed', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const device = await registerDevice(server.app, user.accessToken, 'Gaming PC');
    expect(device.deviceToken).toMatch(/^pcr_dev_/);
    const row = await server.app.ctx.db.device.findUniqueOrThrow({ where: { id: device.deviceId } });
    expect(row.tokenHash).not.toBe(device.deviceToken);
    expect(row.pairedAt).toBeNull();
    expect(await listDevices(user.accessToken)).toEqual([]);

    const self = await server.app.inject({ method: 'GET', url: '/api/agent/me', headers: bearer(device.deviceToken) });
    expect(self.json()).toMatchObject({ id: device.deviceId, name: 'Gaming PC', paired: false });
  });

  it('validates registration input', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    for (const payload of [
      { name: '', platform: 'win32', hostname: 'pc', agentVersion: '1' },
      { name: 'PC', platform: 'android', hostname: 'pc', agentVersion: '1' },
      { name: 'x'.repeat(65), platform: 'win32', hostname: 'pc', agentVersion: '1' },
      { name: 'bad\nname', platform: 'linux', hostname: 'pc', agentVersion: '1' },
    ]) {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/agent/register',
        headers: bearer(user.accessToken),
        payload,
      });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
  });
});

describe('pairing codes', () => {
  it('issues a 6-digit code valid for 5 minutes with a pairing URL', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const device = await registerDevice(server.app, user.accessToken);
    const code = await createPairingCode(server.app, device.deviceToken);
    expect(code.code).toMatch(/^\d{6}$/);
    expect(code.ttlSeconds).toBe(300);
    expect(new Date(code.expiresAt).getTime() - server.clock.now().getTime()).toBe(300_000);
    expect(code.pairUrl).toBe(`http://localhost:5173/pair#code=${code.code}`);

    const stored = await server.app.ctx.db.pairingCode.findFirstOrThrow({ where: { deviceId: device.deviceId } });
    expect(stored.codeHash).not.toContain(code.code);
  });

  it('pairs with a valid code and notifies the PC', async () => {
    server = await createTestServer({ listen: true });
    const user = await signup(server.app);
    const device = await registerDevice(server.app, user.accessToken, 'Office PC');
    const agent = await TestAgent.open(server.wsBase, device.deviceToken);
    const authOk = await agent.next('auth_ok');
    expect(authOk.paired).toBe(false);

    const { code } = await createPairingCode(server.app, device.deviceToken);
    const res = await confirmPairing(server.app, user.accessToken, code);
    expect(res.statusCode).toBe(200);
    expect(res.json<{ device: DeviceDto }>().device).toMatchObject({ id: device.deviceId, name: 'Office PC', online: true });

    const paired = await agent.next('paired');
    expect(paired.name).toBe('Office PC');
    const devices = await listDevices(user.accessToken);
    expect(devices.map((d) => d.id)).toEqual([device.deviceId]);
    expect(devices[0]?.pairedAt).not.toBeNull();
    expect(await server.app.ctx.db.auditLog.count({ where: { action: 'device.paired' } })).toBe(1);
    await agent.close();
  });

  it('rejects an expired code', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const device = await registerDevice(server.app, user.accessToken);
    const { code } = await createPairingCode(server.app, device.deviceToken);
    server.clock.advance(300_001);
    const res = await confirmPairing(server.app, user.accessToken, code);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'invalid_code' } });
    expect(await listDevices(user.accessToken)).toEqual([]);
  });

  it('rejects a code that was already used', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const device = await registerDevice(server.app, user.accessToken);
    const { code } = await createPairingCode(server.app, device.deviceToken);
    expect((await confirmPairing(server.app, user.accessToken, code)).statusCode).toBe(200);
    const again = await confirmPairing(server.app, user.accessToken, code);
    expect(again.statusCode).toBe(400);
    expect(again.json()).toMatchObject({ error: { code: 'invalid_code' } });
  });

  it('rejects a wrong code and malformed codes', async () => {
    // Raise the attempt limit: this test makes more failed attempts than the default allows.
    server = await createTestServer({ config: { rateLimits: { pairingConfirm: { max: 20, windowMs: 60_000 } } } });
    const user = await signup(server.app);
    const device = await registerDevice(server.app, user.accessToken);
    const { code } = await createPairingCode(server.app, device.deviceToken);
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
    expect((await confirmPairing(server.app, user.accessToken, wrong)).statusCode).toBe(400);
    for (const bad of ['12345', '1234567', 'abcdef', '']) {
      const res = await confirmPairing(server.app, user.accessToken, bad);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: 'validation_error' } });
    }
    // The real code still works afterwards.
    expect((await confirmPairing(server.app, user.accessToken, code)).statusCode).toBe(200);
  });

  it('invalidates the previous code when a new one is generated', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const device = await registerDevice(server.app, user.accessToken);
    const first = await createPairingCode(server.app, device.deviceToken);
    const second = await createPairingCode(server.app, device.deviceToken);
    if (first.code !== second.code) {
      expect((await confirmPairing(server.app, user.accessToken, first.code)).statusCode).toBe(400);
    }
    expect((await confirmPairing(server.app, user.accessToken, second.code)).statusCode).toBe(200);
  });

  it('rate limits pairing attempts per account', async () => {
    server = await createTestServer({ config: { rateLimits: { pairingConfirm: { max: 3, windowMs: 60_000 } } } });
    const user = await signup(server.app);
    const device = await registerDevice(server.app, user.accessToken);
    const { code } = await createPairingCode(server.app, device.deviceToken);
    for (let i = 0; i < 3; i++) {
      expect((await confirmPairing(server.app, user.accessToken, '000000')).statusCode).toBe(400);
    }
    // Even the correct code is refused once the limit is hit.
    const blocked = await confirmPairing(server.app, user.accessToken, code);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ error: { code: 'rate_limited' } });
  });

  it('rate limits pairing code generation per device', async () => {
    server = await createTestServer({ config: { rateLimits: { pairingCode: { max: 2, windowMs: 60_000 } } } });
    const user = await signup(server.app);
    const device = await registerDevice(server.app, user.accessToken);
    await createPairingCode(server.app, device.deviceToken);
    await createPairingCode(server.app, device.deviceToken);
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/agent/pairing-code',
      headers: bearer(device.deviceToken),
    });
    expect(res.statusCode).toBe(429);
  });

  it('cannot pair a device that has been revoked', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const device = await registerDevice(server.app, user.accessToken);
    const { code } = await createPairingCode(server.app, device.deviceToken);
    const logout = await server.app.inject({ method: 'DELETE', url: '/api/agent/me', headers: bearer(device.deviceToken) });
    expect(logout.statusCode).toBe(204);
    expect((await confirmPairing(server.app, user.accessToken, code)).statusCode).toBe(400);
  });
});
