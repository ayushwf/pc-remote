/** Browser tabs: opt-in on the PC only, passcode required, titles delivered live and never stored. */
import { setTimeout as sleep } from 'node:timers/promises';
import type { CommandDto, DeviceDto } from '@pc-remote/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bearer, createTestServer, type PairedSetup, sendCommand, setupPairedDevice, TestAgent, TestPhone, type TestServer } from './helpers.ts';

const FEATURES = ['apps', 'activity', 'passcode', 'browser_tabs'];
const TOKEN = 'k'.repeat(43);
const PASSCODE = { set: true, required: true, lockedUntil: null };
const SECRET_TITLE = 'Very private search results';

let server: TestServer;
let setup: PairedSetup;

beforeEach(async () => {
  server = await createTestServer({ listen: true });
  setup = await setupPairedDevice(server.app);
});

afterEach(async () => {
  await server.close();
});

const agentWith = (state: Record<string, unknown>) =>
  TestAgent.connect(server.wsBase, setup.deviceToken, { protocol: 2, features: FEATURES, passcode: PASSCODE, ...state });
const send = (body: unknown) => sendCommand(server.app, setup.user.accessToken, setup.deviceId, body);
const device = async () =>
  (await server.app.inject({ method: 'GET', url: '/api/devices', headers: bearer(setup.user.accessToken) })).json<{
    devices: DeviceDto[];
  }>().devices[0];

describe('browser tabs', () => {
  it('are refused before reaching the PC while sharing is off', async () => {
    const agent = await agentWith({ tabsSharing: false });
    expect((await device())?.tabsSharing).toBe(false);
    const res = await send({ type: 'list_tabs', unlockToken: TOKEN });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'tabs_off' } });
    await sleep(100);
    expect(agent.queue.all().filter((m) => m.type === 'command')).toEqual([]);
    await agent.close();
  });

  it('need a passcode on the PC', async () => {
    const agent = await agentWith({ tabsSharing: true, passcode: { set: false, required: false, lockedUntil: null } });
    expect((await send({ type: 'list_tabs' })).json()).toMatchObject({ error: { code: 'passcode_not_set' } });
    await agent.close();
  });

  it('cannot be switched on from the phone: no command, endpoint or device field does it', async () => {
    const agent = await agentWith({ tabsSharing: false });
    for (const type of ['enable_tabs', 'tabs_sharing', 'browser_tabs']) {
      expect((await send({ type, params: { enabled: true } })).statusCode).toBe(400);
    }
    const patch = await server.app.inject({
      method: 'PATCH',
      url: `/api/devices/${setup.deviceId}`,
      headers: bearer(setup.user.accessToken),
      payload: { tabsSharing: true },
    });
    expect(patch.statusCode).toBe(400);
    const post = await server.app.inject({
      method: 'POST',
      url: `/api/devices/${setup.deviceId}/tabs`,
      headers: bearer(setup.user.accessToken),
      payload: { enabled: true },
    });
    expect(post.statusCode).toBe(404);
    expect((await device())?.tabsSharing).toBe(false);
    await agent.close();
  });

  it('reach the phone live, but the server stores only the count', async () => {
    const phone = await TestPhone.connect(server.wsBase, setup.user.accessToken);
    const agent = await agentWith({ tabsSharing: true });
    const created = (await send({ type: 'list_tabs', unlockToken: TOKEN })).json<{ command: CommandDto }>().command;
    expect((await agent.next('command')).auth).toMatchObject({ token: TOKEN });
    const windows = [{ browser: 'Chrome', title: `${SECRET_TITLE} - Google Chrome`, tabs: [{ title: SECRET_TITLE, active: true }] }];
    agent.result(created.id, true, { result: { kind: 'tabs', method: 'uia', windows, count: 1 } });

    const live = await phone.next('command_update', 3000, (m) => m.command.id === created.id && m.command.status === 'succeeded');
    expect(live.command.result).toEqual({ kind: 'tabs', method: 'uia', windows, count: 1 });

    const stored = await server.app.ctx.db.command.findUnique({ where: { id: created.id } });
    expect(JSON.stringify(stored)).not.toContain(SECRET_TITLE);
    const fetched = await server.app.inject({ method: 'GET', url: `/api/commands/${created.id}`, headers: bearer(setup.user.accessToken) });
    expect(fetched.json<{ command: CommandDto }>().command.result).toEqual({ kind: 'tabs', method: 'uia', windows: [], count: 1, redacted: true });
    const audit = await server.app.ctx.db.auditLog.findMany({ where: { commandId: created.id } });
    expect(JSON.stringify(audit)).not.toContain(SECRET_TITLE);
    await Promise.all([agent.close(), phone.close()]);
  });

  it('show the sharing state to the phone, live and while the PC is offline', async () => {
    const phone = await TestPhone.connect(server.wsBase, setup.user.accessToken);
    const agent = await agentWith({ tabsSharing: false });
    agent.send({
      type: 'heartbeat',
      paused: false,
      dryRun: true,
      stats: { cpuPercent: 1, memoryPercent: 1, memoryUsedBytes: 1, memoryTotalBytes: 2, uptimeSeconds: 1, battery: null },
      tabsSharing: true,
    });
    await phone.next('device_status', 3000, (m) => m.tabsSharing === true);
    await agent.close();
    await sleep(100);
    expect((await device())?.tabsSharing).toBe(true);
    await phone.close();
  });
});
