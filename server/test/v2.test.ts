/**
 * v2 server behaviour: feature checks, the schedule window, clipboard privacy, live media,
 * the activity timeline and compatibility with PCs that still run v1.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ActivityDto, CommandDto, DeviceDto } from '@pc-remote/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bearer,
  createTestServer,
  openSocket,
  type PairedSetup,
  sendCommand,
  setupPairedDevice,
  signup,
  TestAgent,
  TestPhone,
  type TestServer,
} from './helpers.ts';

const ALL_FEATURES = ['media', 'now_playing', 'apps', 'find_pc', 'brightness', 'keep_awake', 'clipboard', 'schedule', 'activity'];
const DAY = 86_400_000;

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
const v2Agent = (state: Record<string, unknown> = {}) =>
  TestAgent.connect(server.wsBase, setup.deviceToken, { protocol: 2, features: ALL_FEATURES, ...state });
const getCommand = async (id: string) =>
  (await server.app.inject({ method: 'GET', url: `/api/commands/${id}`, headers: bearer(setup.user.accessToken) })).json<{
    command: CommandDto;
  }>().command;
const getDevice = async () =>
  (await server.app.inject({ method: 'GET', url: '/api/devices', headers: bearer(setup.user.accessToken) }))
    .json<{ devices: DeviceDto[] }>()
    .devices.find((d) => d.id === setup.deviceId);
const getActivity = (accessToken = setup.user.accessToken, deviceId = setup.deviceId) =>
  server.app.inject({ method: 'GET', url: `/api/devices/${deviceId}/activity`, headers: bearer(accessToken) });

describe('features', () => {
  it('asks to update PC Remote when a v1 PC gets a v2 command', async () => {
    const agent = await TestAgent.connect(server.wsBase, setup.deviceToken); // v1: no protocol, no features
    const res = await send({ type: 'media_next' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'not_supported', message: expect.stringContaining('newest PC Remote') } });
    // v1 commands still work.
    expect((await send({ type: 'lock' })).statusCode).toBe(202);
    await agent.close();
  });

  it('refuses commands for features the PC does not offer', async () => {
    const agent = await v2Agent({ features: ['media', 'schedule', 'activity'] });
    const res = await send({ type: 'brightness_up' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'not_supported', message: expect.stringContaining('not supported on this PC') } });
    expect((await send({ type: 'media_play_pause' })).statusCode).toBe(202);
    await agent.close();
  });

  it('remembers the features of an offline PC', async () => {
    const agent = await v2Agent({ features: ['apps'] });
    await agent.close();
    await sleep(100);
    expect((await getDevice())?.features).toEqual(['apps']);
    expect((await send({ type: 'list_apps' })).statusCode).toBe(202); // queued for when it is back
    expect((await send({ type: 'find_pc' })).statusCode).toBe(409);
  });

  it('drops feature names it does not know (sent by a newer PC)', async () => {
    const agent = await v2Agent({ features: ['apps', 'teleport'] });
    expect((await getDevice())?.features).toEqual(['apps']);
    await agent.close();
  });

  it('delivers v2 commands with their validated parameters', async () => {
    const agent = await v2Agent();
    const created = (await send({ type: 'close_app', params: { pid: 4242, name: 'notepad' } })).json<{ command: CommandDto }>().command;
    const delivered = await agent.next('command');
    expect(delivered.command).toEqual({ type: 'close_app', params: { pid: 4242, name: 'notepad' } });
    agent.result(created.id, true, { result: { kind: 'message', message: 'Asked Notepad to close.' } });
    await sleep(100);
    expect((await getCommand(created.id)).status).toBe('succeeded');
    // Bad parameters never reach the PC.
    expect((await send({ type: 'close_app', params: { pid: -1, name: 'x' } })).statusCode).toBe(400);
    expect((await send({ type: 'brightness_set', params: { level: 101 } })).statusCode).toBe(400);
    expect((await send({ type: 'keep_awake', params: { enabled: 'yes' } })).statusCode).toBe(400);
    await agent.close();
  });

  it('accepts app lists, brightness and media results from the PC', async () => {
    const agent = await v2Agent();
    const list = (await send({ type: 'list_apps' })).json<{ command: CommandDto }>().command;
    await agent.next('command');
    const apps = [{ pid: 1, name: 'notepad', label: 'Notepad', title: 'a.txt', icon: null }];
    agent.result(list.id, true, { result: { kind: 'apps', apps } });
    await sleep(100);
    expect((await getCommand(list.id)).result).toEqual({ kind: 'apps', apps });
    // A result of the wrong kind for the command is refused.
    const brightness = (await send({ type: 'brightness_up' })).json<{ command: CommandDto }>().command;
    await agent.next('command');
    agent.result(brightness.id, true, { result: { kind: 'apps', apps } });
    await sleep(100);
    expect((await getCommand(brightness.id)).status).not.toBe('succeeded');
    await agent.close();
  });
});

describe('scheduled actions', () => {
  it('only accepts a time between one minute and seven days ahead', async () => {
    const agent = await v2Agent();
    const now = server.clock.now().getTime();
    const at = (ms: number) => new Date(now + ms).toISOString();
    expect((await send({ type: 'schedule_action', params: { action: 'shutdown', at: at(-60_000) } })).statusCode).toBe(400);
    expect((await send({ type: 'schedule_action', params: { action: 'shutdown', at: at(30_000) } })).statusCode).toBe(400);
    expect((await send({ type: 'schedule_action', params: { action: 'shutdown', at: at(8 * DAY) } })).statusCode).toBe(400);
    expect((await send({ type: 'schedule_action', params: { action: 'hibernate', at: at(3_600_000) } })).statusCode).toBe(400);
    const ok = await send({ type: 'schedule_action', params: { action: 'restart', at: at(3_600_000) } });
    expect(ok.statusCode).toBe(202);
    expect((await agent.next('command')).command).toEqual({
      type: 'schedule_action',
      params: { action: 'restart', at: at(3_600_000) },
    });
    await agent.close();
  });

  it('shows the schedule kept on the PC, live and after it goes offline', async () => {
    const phone = await TestPhone.connect(server.wsBase, setup.user.accessToken);
    const at = server.clock.now().getTime() + 2 * 3_600_000;
    const agent = await v2Agent({ scheduled: { action: 'restart', at }, keepAwake: true });
    const status = await phone.next('device_status', 3000, (m) => m.online);
    expect(status).toMatchObject({ keepAwake: true, scheduled: { action: 'restart', at: new Date(at).toISOString() } });
    // Cancelled on the PC: the next heartbeat says so.
    agent.send({
      type: 'heartbeat',
      paused: false,
      dryRun: true,
      stats: { cpuPercent: 1, memoryPercent: 1, memoryUsedBytes: 1, memoryTotalBytes: 2, uptimeSeconds: 1, battery: null },
      features: ALL_FEATURES,
      keepAwake: true,
      scheduled: null,
    });
    await phone.next('device_status', 3000, (m) => m.scheduled === null);
    // Scheduled again, then the PC goes offline: the phone still sees it (last known state).
    agent.send({
      type: 'heartbeat',
      paused: false,
      dryRun: true,
      stats: { cpuPercent: 1, memoryPercent: 1, memoryUsedBytes: 1, memoryTotalBytes: 2, uptimeSeconds: 1, battery: null },
      features: ALL_FEATURES,
      keepAwake: false,
      scheduled: { action: 'shutdown', at },
    });
    await phone.next('device_status', 3000, (m) => m.scheduled?.action === 'shutdown');
    await agent.close();
    await phone.next('device_status', 3000, (m) => !m.online);
    expect(await getDevice()).toMatchObject({
      online: false,
      keepAwake: false,
      scheduled: { action: 'shutdown', at: new Date(at).toISOString() },
      nowPlaying: null,
    });
    await phone.close();
  });
});

describe('clipboard privacy', () => {
  it('forgets the text as soon as the PC has handled it', async () => {
    const agent = await v2Agent();
    const created = (await send({ type: 'clipboard_set', params: { text: 'my secret note' } })).json<{ command: CommandDto }>()
      .command;
    expect((await agent.next('command')).command.params).toEqual({ text: 'my secret note' });
    agent.result(created.id, true, { result: { kind: 'message', message: 'Copied 14 characters.' } });
    await sleep(150);
    const done = await getCommand(created.id);
    expect(done.status).toBe('succeeded');
    expect(done.params).toEqual({ length: 14 });
    const stored = await server.app.ctx.db.command.findUnique({ where: { id: created.id } });
    expect(JSON.stringify(stored)).not.toContain('my secret note');
    const audit = await server.app.ctx.db.auditLog.findMany({ where: { commandId: created.id } });
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain('my secret note');
    await agent.close();
  });

  it('also forgets the text when the command expires undelivered', async () => {
    const agent = await v2Agent();
    await agent.close(); // features are remembered; the PC is now offline
    await sleep(100);
    const created = (await send({ type: 'clipboard_set', params: { text: 'never delivered' } })).json<{ command: CommandDto }>()
      .command;
    expect(created.status).toBe('pending');
    server.clock.advance(61_000);
    await server.app.ctx.services.commands.sweep();
    const expired = await getCommand(created.id);
    expect(expired.status).toBe('expired');
    expect(expired.params).toEqual({ length: 15 });
    const stored = await server.app.ctx.db.command.findUnique({ where: { id: created.id } });
    expect(JSON.stringify(stored)).not.toContain('never delivered');
  });
});

describe('now playing', () => {
  it('relays what is playing to the phone and clears it when the PC disconnects', async () => {
    const phone = await TestPhone.connect(server.wsBase, setup.user.accessToken);
    const agent = await v2Agent();
    const track = { title: 'Song', artist: 'Band', app: 'Spotify', status: 'playing', art: null };
    agent.send({ type: 'media', nowPlaying: track });
    expect((await phone.next('device_media')).nowPlaying).toEqual(track);
    expect((await getDevice())?.nowPlaying).toEqual(track);
    // Invalid media frames (e.g. script in the artwork) are ignored, the connection stays up.
    agent.send({ type: 'media', nowPlaying: { ...track, art: 'javascript:alert(1)' } });
    await sleep(150);
    expect((await getDevice())?.nowPlaying).toEqual(track);
    await agent.close();
    expect((await phone.next('device_media', 3000, (m) => m.nowPlaying === null)).nowPlaying).toBeNull();
    await phone.close();
  });

  it('is never sent to other users', async () => {
    const other = await signup(server.app);
    const otherPhone = await TestPhone.connect(server.wsBase, other.accessToken);
    const agent = await v2Agent();
    agent.send({ type: 'media', nowPlaying: { title: 'Private', artist: '', app: 'Music', status: 'playing', art: null } });
    await sleep(300);
    expect(otherPhone.queue.all().filter((m) => m.type === 'device_media' || m.type === 'device_status')).toEqual([]);
    await Promise.all([agent.close(), otherPhone.close()]);
  });
});

describe('activity timeline', () => {
  const event = (type: string, at: number, id = randomUUID()) => ({ id, type, at });

  it('stores events, acknowledges them and ignores re-sends', async () => {
    const agent = await v2Agent();
    const now = server.clock.now().getTime();
    const events = [event('lock', now - 60_000), event('unlock', now - 30_000)];
    agent.send({ type: 'activity', events });
    expect((await agent.next('activity_ack')).ids).toEqual(events.map((e) => e.id));
    agent.send({ type: 'activity', events }); // the ack was "lost": sent again
    await agent.next('activity_ack');
    const res = await getActivity();
    expect(res.statusCode).toBe(200);
    const list = res.json<{ events: ActivityDto[] }>().events;
    expect(list.map((e) => e.type)).toEqual(['unlock', 'lock']);
    expect(list[0]?.at).toBe(new Date(now - 30_000).toISOString());
    await agent.close();
  });

  it('acknowledges but does not keep events outside the 30 days (or in the future)', async () => {
    const agent = await v2Agent();
    const now = server.clock.now().getTime();
    const old = event('boot', now - 31 * DAY);
    const future = event('wake', now + DAY);
    agent.send({ type: 'activity', events: [old, future] });
    expect((await agent.next('activity_ack')).ids).toEqual([old.id, future.id]);
    expect((await getActivity()).json<{ events: ActivityDto[] }>().events).toEqual([]);
    await agent.close();
  });

  it('deletes events after 30 days', async () => {
    const agent = await v2Agent();
    agent.send({ type: 'activity', events: [event('sleep', server.clock.now().getTime())] });
    await agent.next('activity_ack');
    expect((await getActivity()).json<{ events: ActivityDto[] }>().events).toHaveLength(1);
    await agent.close();
    server.clock.advance(31 * DAY);
    await server.app.ctx.services.commands.sweep();
    expect(await server.app.ctx.db.activityEvent.count()).toBe(0);
  });

  it('is private to the owner of the PC', async () => {
    const agent = await v2Agent();
    agent.send({ type: 'activity', events: [event('lock', server.clock.now().getTime())] });
    await agent.next('activity_ack');
    const other = await signup(server.app);
    expect((await getActivity(other.accessToken)).statusCode).toBe(404);
    expect((await getActivity(setup.user.accessToken, randomUUID())).statusCode).toBe(404);
    expect(
      (await server.app.inject({ method: 'GET', url: `/api/devices/${setup.deviceId}/activity` })).statusCode,
    ).toBe(401);
    await agent.close();
  });

  it('refuses activity from a v1 connection and from frames that are not valid', async () => {
    const v1 = await TestAgent.connect(server.wsBase, setup.deviceToken);
    v1.send({ type: 'activity', events: [event('lock', server.clock.now().getTime())] });
    await sleep(200);
    expect(v1.queue.all().filter((m) => m.type === 'activity_ack')).toEqual([]);
    await v1.close();
    const agent = await v2Agent();
    agent.send({ type: 'activity', events: [{ id: 'not-a-uuid', type: 'lock', at: 1 }] });
    agent.send({ type: 'activity', events: [event('self_destruct', 1)] });
    await sleep(200);
    expect(agent.queue.all().filter((m) => m.type === 'activity_ack')).toEqual([]);
    expect(agent.closeCode).toBeNull(); // ignored, not disconnected
    expect(await server.app.ctx.db.activityEvent.count()).toBe(0);
    await agent.close();
  });
});

describe('protocol compatibility', () => {
  it('tells the PC which protocol the server speaks', async () => {
    const agent = await TestAgent.open(server.wsBase, setup.deviceToken, { protocol: 2, features: ALL_FEATURES });
    expect((await agent.next('auth_ok')).protocol).toBe(2);
    await agent.close();
  });

  it('ignores unknown messages from a newer PC instead of disconnecting it', async () => {
    const phone = await TestPhone.connect(server.wsBase, setup.user.accessToken);
    const agent = await v2Agent();
    agent.send({ type: 'something_from_v3', payload: 1 });
    await sleep(150);
    expect(agent.closeCode).toBeNull();
    agent.heartbeat();
    await phone.next('device_status', 3000, (m) => m.online && m.stats !== null);
    await Promise.all([agent.close(), phone.close()]);
  });

  it('still closes a socket whose first message is not a valid auth frame', async () => {
    const ws = await openSocket(`${server.wsBase}/ws/agent`);
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    ws.send(JSON.stringify({ type: 'something_from_v3' }));
    expect(await closed).toBeGreaterThanOrEqual(4000);
  });
});
