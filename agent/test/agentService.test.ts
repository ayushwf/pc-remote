/**
 * AgentService + AgentConnection against a fake relay (a local ws server speaking the real
 * protocol). The real server is covered end-to-end by e2e/run.ts.
 */
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import {
  openUnlockReply,
  sealUnlockRequest,
  systemStatsSchema,
  TABS_OFF_MESSAGE,
  UNLOCK_REQUIRED_MESSAGE,
  unlockGrantSchema,
} from '@pc-remote/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { AgentService } from '../src/core/agentService.ts';
import { rawDataToText } from '../src/core/connection.ts';
import { MemoryCredentialStore, type StoredCredentials } from '../src/core/credentials.ts';
import { DRY_RUN_TRACK } from '../src/core/executor.ts';
import { silentLogger } from '../src/core/logger.ts';
import { MemoryStateStore } from '../src/core/stateStore.ts';
import type { Logger } from '../src/core/types.ts';
import { fakeUi, mockRunner } from './helpers.ts';

type Json = Record<string, unknown>;

class Inbox {
  private readonly items: Json[] = [];
  private readonly waiters: Array<{ match: (m: Json) => boolean; resolve: (m: Json) => void }> = [];

  push(message: Json): void {
    const index = this.waiters.findIndex((w) => w.match(message));
    if (index >= 0) {
      const [waiter] = this.waiters.splice(index, 1);
      waiter?.resolve(message);
    } else {
      this.items.push(message);
    }
  }

  next(match: (m: Json) => boolean = () => true, timeoutMs = 5000): Promise<Json> {
    const index = this.items.findIndex(match);
    if (index >= 0) return Promise.resolve(this.items.splice(index, 1)[0] as Json);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for a message')), timeoutMs);
      this.waiters.push({
        match,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }
}

interface RelayConnection {
  socket: WebSocket;
  inbox: Inbox;
  send(message: Json): void;
}

async function startRelay() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/ws/agent' });
  await once(wss, 'listening');
  const pending: RelayConnection[] = [];
  const waiting: Array<(c: RelayConnection) => void> = [];
  wss.on('connection', (socket) => {
    const inbox = new Inbox();
    socket.on('message', (data) => inbox.push(JSON.parse(rawDataToText(data)) as Json));
    const connection = { socket, inbox, send: (m: Json) => socket.send(JSON.stringify(m)) };
    const waiter = waiting.shift();
    if (waiter) waiter(connection);
    else pending.push(connection);
  });
  return {
    url: `http://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    nextConnection: () =>
      new Promise<RelayConnection>((resolve) => {
        const ready = pending.shift();
        if (ready) resolve(ready);
        else waiting.push(resolve);
      }),
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
    },
  };
}

const TOKEN = `pcr_dev_${'t'.repeat(43)}`;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
  });
}

const CONFIG = { webUrl: 'http://web.test', serverVersion: '1.0.0', commandTtlSeconds: 60, pairingCodeTtlSeconds: 300 };

async function setup(
  options: { credentials?: StoredCredentials | null; fetchImpl?: typeof fetch; stateStore?: MemoryStateStore; logger?: Logger } = {},
) {
  const relay = await startRelay();
  cleanups.push(() => relay.close());
  const store = new MemoryCredentialStore(
    options.credentials === undefined
      ? { version: 1, serverUrl: relay.url, deviceId: 'dev-1', deviceToken: TOKEN, email: 'alice@example.com' }
      : options.credentials,
  );
  const ui = fakeUi();
  const onPaired = vi.fn();
  const { runner } = mockRunner();
  const service = new AgentService({
    platform: 'win32',
    agentVersion: '1.0.0-test',
    dryRun: true,
    serverUrl: relay.url,
    credentials: store,
    ui,
    logger: options.logger ?? silentLogger,
    runner,
    hostname: 'TEST-PC',
    osVersion: '10.0.26100',
    noticeSeconds: 1,
    fetchImpl: options.fetchImpl ?? (async () => jsonResponse(CONFIG)),
    onPaired,
    connectionOptions: { backoff: { baseMs: 20, maxMs: 100, jitter: 0 }, livenessTimeoutMs: 5000, replacedDelayMs: 50 },
    ...(options.stateStore ? { stateStore: options.stateStore } : {}),
    argon2: { m: 256, t: 1, p: 1 },
  });
  cleanups.push(() => service.dispose());
  return { relay, store, service, ui, runner, onPaired };
}

async function connectAndAuth(relay: Awaited<ReturnType<typeof startRelay>>, paired = true) {
  const connection = await relay.nextConnection();
  const auth = await connection.inbox.next((m) => m.type === 'auth');
  connection.send({ type: 'auth_ok', deviceId: 'dev-1', name: 'Test PC', paired, heartbeatIntervalMs: 60_000 });
  return { connection, auth };
}

const commandMessage = (commandId: string, command: Json, expiresInMs = 60_000) => ({
  type: 'command',
  commandId,
  command,
  expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
});

describe('agent service with a relay', () => {
  it('authenticates with the device token and sends heartbeats', async () => {
    const { relay, service } = await setup();
    await service.init();
    const { connection, auth } = await connectAndAuth(relay);
    expect(auth).toEqual({
      type: 'auth',
      token: TOKEN,
      agentVersion: '1.0.0-test',
      paused: false,
      dryRun: true,
      // v2 additions (a v1 server ignores them)
      protocol: 2,
      features: expect.arrayContaining(['media', 'now_playing', 'apps', 'find_pc', 'brightness', 'keep_awake', 'clipboard', 'schedule', 'activity', 'passcode', 'browser_tabs']),
      keepAwake: false,
      scheduled: null,
      // Passcode state and the public unlock key, never the passcode or its hash.
      passcode: { set: false, required: false, lockedUntil: null },
      unlockKey: expect.stringMatching(/^[A-Za-z0-9_-]{87}$/),
      tabsSharing: false,
    });
    const heartbeat = await connection.inbox.next((m) => m.type === 'heartbeat');
    expect(heartbeat).toMatchObject({ paused: false, dryRun: true });
    expect(() => systemStatsSchema.parse(heartbeat.stats)).not.toThrow();
    await vi.waitFor(() => expect(service.snapshot()).toMatchObject({ connection: 'online', paired: true, deviceName: 'Test PC' }));
    expect(service.snapshot().webUrl).toBe('http://web.test');
  });

  it('executes valid commands (dry run) and reports results', async () => {
    const { relay, service, runner } = await setup();
    await service.init();
    const { connection } = await connectAndAuth(relay);
    connection.send(commandMessage('c-1', { type: 'volume_set', params: { level: 30 } }));
    const result = await connection.inbox.next((m) => m.type === 'command_result');
    expect(result).toEqual({
      type: 'command_result',
      commandId: 'c-1',
      success: true,
      result: { kind: 'volume', level: 30, muted: false, message: 'Dry run (simulated): Volume 30%' },
    });
    connection.send(commandMessage('c-2', { type: 'shutdown', params: { delaySeconds: 0 } }));
    const shutdown = await connection.inbox.next((m) => m.type === 'command_result' && m.commandId === 'c-2');
    expect(shutdown).toMatchObject({ success: true, result: { message: expect.stringContaining('Dry run') } });
    expect(runner.run).not.toHaveBeenCalledWith(expect.stringContaining('shutdown.exe'), expect.anything(), expect.anything());
    await vi.waitFor(() => expect(service.snapshot().activity.map((a) => a.label)).toEqual(['Shut down', 'Set volume']));
  });

  it('rejects commands with invalid parameters without executing them', async () => {
    const { relay, service, ui } = await setup();
    await service.init();
    const { connection } = await connectAndAuth(relay);
    connection.send(commandMessage('bad-1', { type: 'volume_set', params: { level: 101 } }));
    connection.send(commandMessage('bad-2', { type: 'show_message', params: { text: 'hi', extra: 'x' } }));
    connection.send(commandMessage('bad-3', { type: 'open_url', params: { url: 'file:///etc/passwd' } }));
    for (const id of ['bad-1', 'bad-2', 'bad-3']) {
      const result = await connection.inbox.next((m) => m.commandId === id);
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('Rejected an invalid command') });
    }
    expect(ui.showMessage).not.toHaveBeenCalled();
  });

  it('ignores command types outside the whitelist', async () => {
    const { relay, service } = await setup();
    await service.init();
    const { connection } = await connectAndAuth(relay);
    connection.send(commandMessage('evil', { type: 'run_shell', params: { cmd: 'calc.exe' } }));
    connection.send(commandMessage('ok', { type: 'lock', params: {} }));
    const next = await connection.inbox.next((m) => m.type === 'command_result');
    expect(next.commandId).toBe('ok');
  });

  it('refuses commands that arrive long after they expired', async () => {
    const { relay, service } = await setup();
    await service.init();
    const { connection } = await connectAndAuth(relay);
    connection.send(commandMessage('late', { type: 'lock', params: {} }, -11 * 60_000));
    expect(await connection.inbox.next((m) => m.type === 'command_result')).toMatchObject({
      success: false,
      error: expect.stringContaining('too late'),
    });
  });

  it('tells the server immediately when remote control is paused', async () => {
    const { relay, service } = await setup();
    await service.init();
    const { connection } = await connectAndAuth(relay);
    await connection.inbox.next((m) => m.type === 'heartbeat');
    service.setPaused(true);
    expect(await connection.inbox.next((m) => m.type === 'heartbeat')).toMatchObject({ paused: true });
    connection.send(commandMessage('p-1', { type: 'lock', params: {} }));
    expect(await connection.inbox.next((m) => m.type === 'command_result')).toMatchObject({
      success: false,
      error: 'Remote control is paused on this PC.',
    });
  });

  it('notices pairing done on the phone', async () => {
    const { relay, service, onPaired } = await setup();
    await service.init();
    const { connection } = await connectAndAuth(relay, false);
    await vi.waitFor(() => expect(service.snapshot()).toMatchObject({ connection: 'online', paired: false }));
    connection.send({ type: 'paired', name: 'Office PC' });
    await vi.waitFor(() => expect(service.snapshot()).toMatchObject({ paired: true, deviceName: 'Office PC' }));
    expect(onPaired).toHaveBeenCalledTimes(1);
  });

  it('reconnects after the connection drops', async () => {
    const { relay, service } = await setup();
    await service.init();
    const first = await connectAndAuth(relay);
    first.connection.socket.terminate();
    const second = await connectAndAuth(relay);
    expect(second.auth.token).toBe(TOKEN);
    await vi.waitFor(() => expect(service.snapshot().connection).toBe('online'));
  });

  it('signs out locally when the server revokes the device', async () => {
    const { relay, service, store } = await setup();
    await service.init();
    const { connection } = await connectAndAuth(relay);
    await vi.waitFor(() => expect(service.snapshot().connection).toBe('online'));
    connection.socket.close(4003, 'Device revoked');
    await vi.waitFor(() => expect(service.snapshot().phase).toBe('signed_out'));
    expect(service.snapshot().notice).toMatch(/removed from your account/);
    expect(await store.load()).toBeNull();
  });
});

describe('sign-in and registration', () => {
  it('logs in, registers the PC, ends the temporary session and connects', async () => {
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      requests.push({ url: input, init });
      const path = new URL(input).pathname;
      if (path === '/api/auth/login') {
        return jsonResponse(
          {
            user: { id: 'u1', email: 'alice@example.com', createdAt: new Date().toISOString() },
            accessToken: 'access-1',
            accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
          },
          { headers: { 'set-cookie': 'pcr_refresh=pcr_rt_secret; Path=/api/auth; HttpOnly; SameSite=Strict' } },
        );
      }
      if (path === '/api/agent/register') {
        return jsonResponse({ deviceId: 'dev-9', deviceToken: TOKEN, name: 'Gaming PC' }, { status: 201 });
      }
      if (path === '/api/auth/logout') return new Response(null, { status: 204 });
      return jsonResponse(CONFIG);
    }) as typeof fetch;

    const { relay, service, store } = await setup({ credentials: null, fetchImpl });
    await service.init();
    expect(service.snapshot()).toMatchObject({ phase: 'signed_out', suggestedName: 'TEST-PC' });

    await expect(service.authenticate({ mode: 'signup', email: 'a@b.co', password: 'short', confirmPassword: 'short' })).rejects.toThrow(
      'at least 8',
    );
    await expect(
      service.authenticate({ mode: 'signup', email: 'a@b.co', password: 'long enough 1', confirmPassword: 'different 1' }),
    ).rejects.toThrow('do not match');

    await service.authenticate({ mode: 'login', email: ' Alice@Example.com ', password: 'correct horse' });
    expect(service.snapshot()).toMatchObject({ phase: 'naming', email: 'alice@example.com' });
    await service.register('Gaming PC');

    const login = requests.find((r) => r.url.endsWith('/api/auth/login'));
    expect(JSON.parse(login?.init?.body as string)).toEqual({ email: 'alice@example.com', password: 'correct horse' });
    const register = requests.find((r) => r.url.endsWith('/api/agent/register'));
    expect((register?.init?.headers as Record<string, string>).authorization).toBe('Bearer access-1');
    expect(JSON.parse(register?.init?.body as string)).toEqual({
      name: 'Gaming PC',
      platform: 'win32',
      hostname: 'TEST-PC',
      osVersion: '10.0.26100',
      agentVersion: '1.0.0-test',
    });
    const logout = requests.find((r) => r.url.endsWith('/api/auth/logout'));
    expect(logout?.init?.headers).toMatchObject({ cookie: 'pcr_refresh=pcr_rt_secret', 'x-pc-remote-client': 'agent' });

    expect(await store.load()).toMatchObject({ deviceId: 'dev-9', deviceToken: TOKEN, serverUrl: relay.url });
    expect(service.snapshot()).toMatchObject({ phase: 'ready', deviceName: 'Gaming PC', paired: false });
    const { auth } = await connectAndAuth(relay, false);
    expect(auth.token).toBe(TOKEN);
  });
});

describe('agent service, protocol 2', () => {
  async function v2Auth(relay: Awaited<ReturnType<typeof startRelay>>) {
    const connection = await relay.nextConnection();
    const auth = await connection.inbox.next((m) => m.type === 'auth');
    connection.send({ type: 'auth_ok', deviceId: 'dev-1', name: 'Test PC', paired: true, heartbeatIntervalMs: 60_000, protocol: 2 });
    return { connection, auth };
  }

  it('sends activity events and forgets them once the server confirms them', async () => {
    const stateStore = new MemoryStateStore();
    const { relay, service } = await setup({ stateStore });
    await service.init();
    const { connection } = await v2Auth(relay);
    service.recordActivity('lock', 1_700_000_000_000);
    const message = await connection.inbox.next((m) => m.type === 'activity');
    const events = message.events as Array<{ id: string; type: string; at: number }>;
    expect(events).toEqual([{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), type: 'lock', at: 1_700_000_000_000 }]);
    expect(stateStore.current.activity).toHaveLength(1);
    connection.send({ type: 'activity_ack', ids: [events[0]?.id] });
    await vi.waitFor(() => expect(stateStore.current.activity).toEqual([]));
  });

  it('keeps events recorded while offline and sends them after connecting', async () => {
    const stateStore = new MemoryStateStore();
    const { relay, service } = await setup({ stateStore });
    service.recordActivity('wake', 1_700_000_100_000);
    await service.init();
    const { connection } = await v2Auth(relay);
    const message = await connection.inbox.next((m) => m.type === 'activity');
    expect(message.events).toEqual([expect.objectContaining({ type: 'wake', at: 1_700_000_100_000 })]);
  });

  it('sends what is playing (simulated in dry-run mode)', async () => {
    const { relay, service } = await setup();
    await service.init();
    const { connection } = await v2Auth(relay);
    const media = await connection.inbox.next((m) => m.type === 'media');
    expect(media.nowPlaying).toEqual(DRY_RUN_TRACK);
  });

  it('never sends v2 messages to a v1 server', async () => {
    const stateStore = new MemoryStateStore();
    const { relay, service } = await setup({ stateStore });
    await service.init();
    const { connection } = await connectAndAuth(relay);
    service.recordActivity('unlock');
    await expect(connection.inbox.next((m) => m.type === 'activity' || m.type === 'media', 300)).rejects.toThrow('Timed out');
    // Kept for later, in case the server is upgraded.
    expect(stateStore.current.activity).toHaveLength(1);
  });

  it('restores a scheduled action and keep-awake after PC Remote restarts', async () => {
    const at = Date.now() + 3_600_000;
    const stateStore = new MemoryStateStore({ scheduled: { action: 'restart', at }, keepAwake: true });
    const { relay, service, ui } = await setup({ stateStore });
    await service.init();
    expect(service.snapshot()).toMatchObject({ scheduled: { action: 'restart', at }, keepAwake: true });
    expect(ui.setKeepAwake).not.toHaveBeenCalled(); // dry run: simulated only
    const { auth } = await v2Auth(relay);
    expect(auth).toMatchObject({ scheduled: { action: 'restart', at }, keepAwake: true });
  });

  it('saves a schedule set from the phone and reports it right away', async () => {
    const stateStore = new MemoryStateStore();
    const { relay, service } = await setup({ stateStore });
    await service.init();
    const { connection } = await v2Auth(relay);
    const at = new Date(Date.now() + 2 * 3_600_000);
    connection.send(commandMessage('s-1', { type: 'schedule_action', params: { action: 'sleep', at: at.toISOString() } }));
    const result = await connection.inbox.next((m) => m.type === 'command_result' && m.commandId === 's-1');
    expect(result).toMatchObject({ success: true, result: { kind: 'scheduled', executeAt: at.getTime() } });
    expect(stateStore.current.scheduled).toEqual({ action: 'sleep', at: at.getTime() });
    const heartbeat = await connection.inbox.next((m) => m.type === 'heartbeat' && m.scheduled !== null);
    expect(heartbeat.scheduled).toEqual({ action: 'sleep', at: at.getTime() });

    connection.send(commandMessage('s-2', { type: 'cancel_shutdown', params: {} }));
    await connection.inbox.next((m) => m.type === 'command_result' && m.commandId === 's-2');
    expect(stateStore.current.scheduled).toBeNull();
    expect(service.snapshot().scheduled).toBeNull();
  });

  it('turns keep-awake on from the phone and remembers it', async () => {
    const stateStore = new MemoryStateStore();
    const { relay, service } = await setup({ stateStore });
    await service.init();
    const { connection } = await v2Auth(relay);
    connection.send(commandMessage('k-1', { type: 'keep_awake', params: { enabled: true } }));
    await connection.inbox.next((m) => m.type === 'command_result' && m.commandId === 'k-1');
    expect(service.snapshot().keepAwake).toBe(true);
    expect(stateStore.current.keepAwake).toBe(true);
    const heartbeat = await connection.inbox.next((m) => m.type === 'heartbeat' && m.keepAwake === true);
    expect(heartbeat.keepAwake).toBe(true);
  });
});

describe('agent service, passcode', () => {
  async function v2Auth(relay: Awaited<ReturnType<typeof startRelay>>, paired = true) {
    const connection = await relay.nextConnection();
    const auth = await connection.inbox.next((m) => m.type === 'auth');
    connection.send({ type: 'auth_ok', deviceId: 'dev-1', name: 'Test PC', paired, heartbeatIntervalMs: 60_000, protocol: 2 });
    return { connection, auth };
  }
  const ORIGIN = { userId: 'user-1', sessionId: 'session-1' };

  async function unlock(connection: RelayConnection, unlockKey: string, pin: string, requestId = 'u-1') {
    const { request, channel } = await sealUnlockRequest(unlockKey, 'dev-1', { pin, ts: Date.now() });
    connection.send({ type: 'unlock', requestId, origin: ORIGIN, request });
    const result = await connection.inbox.next((m) => m.type === 'unlock_result' && m.requestId === requestId);
    const grant = result.sealed ? unlockGrantSchema.parse(await openUnlockReply(channel, result.sealed as { iv: string; ct: string })) : null;
    return { result, grant };
  }

  it('refuses every command without a valid unlock token once a passcode is set', async () => {
    const { relay, service, runner } = await setup();
    await service.init();
    await service.setPasscode('482915');
    const { connection } = await v2Auth(relay);
    connection.send({ ...commandMessage('c-1', { type: 'lock', params: {} }), auth: { ...ORIGIN, token: null } });
    const refused = await connection.inbox.next((m) => m.type === 'command_result' && m.commandId === 'c-1');
    expect(refused).toMatchObject({ success: false, error: UNLOCK_REQUIRED_MESSAGE });
    // A v1 server sends no auth at all: refused too.
    connection.send(commandMessage('c-2', { type: 'lock', params: {} }));
    expect(await connection.inbox.next((m) => m.commandId === 'c-2')).toMatchObject({ success: false });
    await vi.waitFor(() => expect(service.snapshot().activity).toHaveLength(2));
    expect(service.snapshot().activity.every((entry) => !entry.success)).toBe(true);
    // Nothing but read-only probes (battery for the heartbeat) ever reached the process runner.
    expect(vi.mocked(runner.run).mock.calls.map(([file]) => file).filter((file) => !file.endsWith('powershell.exe'))).toEqual([]);
  });

  it('unlocks with the end-to-end encrypted passcode and then runs commands with the token', async () => {
    const { relay, service, ui } = await setup();
    await service.init();
    await service.setPasscode('482915');
    const { connection, auth } = await v2Auth(relay);
    const unlockKey = auth.unlockKey as string;

    const wrong = await unlock(connection, unlockKey, '000000', 'u-wrong');
    expect(wrong.result).toMatchObject({ outcome: 'wrong', attemptsLeft: 4 });
    expect(ui.notify).toHaveBeenCalledWith('Wrong passcode', expect.stringContaining('4 attempts left'));

    const right = await unlock(connection, unlockKey, '482915', 'u-right');
    expect(right.result.outcome).toBe('ok');
    const token = right.grant?.token ?? null;
    connection.send({ ...commandMessage('c-1', { type: 'volume_set', params: { level: 20 } }), auth: { ...ORIGIN, token } });
    expect(await connection.inbox.next((m) => m.commandId === 'c-1')).toMatchObject({ success: true });
    // The same token from another phone session is refused.
    connection.send({ ...commandMessage('c-2', { type: 'lock', params: {} }), auth: { ...ORIGIN, sessionId: 'session-2', token } });
    expect(await connection.inbox.next((m) => m.commandId === 'c-2')).toMatchObject({ success: false, error: UNLOCK_REQUIRED_MESSAGE });
  });

  it('reports the passcode state (never the passcode) and requires one after a new pairing', async () => {
    const { relay, service } = await setup();
    await service.init();
    const { connection, auth } = await v2Auth(relay, false);
    expect(auth.passcode).toEqual({ set: false, required: false, lockedUntil: null });
    connection.send({ type: 'paired', name: 'Test PC' });
    await vi.waitFor(() => expect(service.snapshot().passcode.required).toBe(true));
    const heartbeat = await connection.inbox.next((m) => m.type === 'heartbeat' && (m.passcode as { required?: boolean } | undefined)?.required === true);
    expect(heartbeat.passcode).toEqual({ set: false, required: true, lockedUntil: null });
    await service.setPasscode('2468');
    const after = await connection.inbox.next((m) => m.type === 'heartbeat' && (m.passcode as { set?: boolean } | undefined)?.set === true);
    expect(JSON.stringify(after)).not.toContain('2468');
  });

  it("goes by the server's clock, however wrong this PC's own clock is", async () => {
    const warnings: string[] = [];
    const logger: Logger = { ...silentLogger, warn: (message) => warnings.push(message) };
    const { relay, service } = await setup({ logger });
    await service.init();
    await service.setPasscode('482915');
    // The server is 13 h 30 min ahead of this PC (a PC set to the wrong time zone).
    const SKEW = (13 * 60 + 30) * 60_000;
    const serverNow = () => Date.now() + SKEW;
    const connection = await relay.nextConnection();
    const auth = await connection.inbox.next((m) => m.type === 'auth');
    connection.send({ type: 'auth_ok', deviceId: 'dev-1', name: 'Test PC', paired: true, heartbeatIntervalMs: 60_000, protocol: 2, serverTime: serverNow() });
    await vi.waitFor(() => expect(warnings.some((w) => w.startsWith("This PC's clock is 13 h 30 min behind the server's"))).toBe(true));

    const attempt = async (pin: string, requestId: string, age = 0) => {
      const { request, channel } = await sealUnlockRequest(auth.unlockKey as string, 'dev-1', { pin, ts: serverNow() - age });
      connection.send({ type: 'unlock', requestId, origin: ORIGIN, request, serverTime: serverNow() });
      const result = await connection.inbox.next((m) => m.type === 'unlock_result' && m.requestId === requestId);
      const grant = result.sealed ? unlockGrantSchema.parse(await openUnlockReply(channel, result.sealed as { iv: string; ct: string })) : null;
      return { ...result, token: grant?.token ?? null };
    };
    // Time-stamped by the server's clock, as phones do: accepted although this PC's clock is far off.
    const unlocked = await attempt('482915', 'u-ok');
    expect(unlocked).toMatchObject({ outcome: 'ok' });
    // Older than 5 minutes by the server's clock: refused, and the phone is told why.
    expect(await attempt('482915', 'u-old', 6 * 60_000)).toMatchObject({ outcome: 'invalid', reason: 'clock' });

    // Commands expire by the server's clock too: on time is run, late is refused (although by this
    // PC's own clock it would still be 13 hours early).
    const auth2 = { ...ORIGIN, token: unlocked.token };
    connection.send({ ...commandMessage('c-1', { type: 'lock', params: {} }), auth: auth2, expiresAt: new Date(serverNow() + 60_000).toISOString() });
    expect(await connection.inbox.next((m) => m.commandId === 'c-1')).toMatchObject({ success: true });
    connection.send({ ...commandMessage('c-2', { type: 'lock', params: {} }), auth: auth2, expiresAt: new Date(serverNow() - 11 * 60_000).toISOString() });
    expect(await connection.inbox.next((m) => m.commandId === 'c-2')).toMatchObject({ success: false, error: expect.stringContaining('arrived too late') as string });

    // A lockout's end is reported in the server's time, so phones show the right countdown.
    let locked: Record<string, unknown> = {};
    for (let i = 0; i < 5; i += 1) locked = await attempt('000000', `u-wrong-${i}`);
    expect(locked.outcome).toBe('locked');
    expect(Math.abs((locked.lockedUntil as number) - (serverNow() + 5 * 60_000))).toBeLessThan(5_000);
    const heartbeat = await connection.inbox.next((m) => m.type === 'heartbeat' && typeof (m.passcode as { lockedUntil?: number | null } | undefined)?.lockedUntil === 'number');
    expect(Math.abs((heartbeat.passcode as { lockedUntil: number }).lockedUntil - (serverNow() + 5 * 60_000))).toBeLessThan(5_000);
    // This PC's own view (its app and its lockout check) stays in its own time.
    expect(Math.abs((service.snapshot().passcode.lockedUntil ?? 0) - (Date.now() + 5 * 60_000))).toBeLessThan(5_000);
  });

  it('does not require a passcode on a PC that was already paired before the update', async () => {
    const { relay, service } = await setup();
    await service.init();
    await v2Auth(relay, true);
    await vi.waitFor(() => expect(service.snapshot().connection).toBe('online'));
    expect(service.snapshot().passcode).toEqual({ set: false, required: false, lockedUntil: null });
  });
});

describe('agent service, browser tabs', () => {
  const ORIGIN = { userId: 'user-1', sessionId: 'session-1' };

  it('can only be switched on with a passcode set, is remembered, and is reported to the server', async () => {
    const stateStore = new MemoryStateStore();
    const { relay, service } = await setup({ stateStore });
    await service.init();
    expect(() => service.setTabsSharing(true)).toThrow('Set a passcode first');
    await service.setPasscode('482915');
    service.setTabsSharing(true);
    expect(stateStore.current.tabsSharing).toBe(true);
    const connection = await relay.nextConnection();
    const auth = await connection.inbox.next((m) => m.type === 'auth');
    expect(auth.tabsSharing).toBe(true);
  });

  it('announces every view on the PC and in the timeline', async () => {
    const { relay, service, ui } = await setup();
    await service.init();
    await service.setPasscode('482915');
    service.setTabsSharing(true);
    const connection = await relay.nextConnection();
    const auth = await connection.inbox.next((m) => m.type === 'auth');
    connection.send({ type: 'auth_ok', deviceId: 'dev-1', name: 'Test PC', paired: true, heartbeatIntervalMs: 60_000, protocol: 2 });
    const { request, channel } = await sealUnlockRequest(auth.unlockKey as string, 'dev-1', { pin: '482915', ts: Date.now() });
    connection.send({ type: 'unlock', requestId: 'u-1', origin: ORIGIN, request });
    const unlocked = await connection.inbox.next((m) => m.type === 'unlock_result');
    const grant = unlockGrantSchema.parse(await openUnlockReply(channel, unlocked.sealed as { iv: string; ct: string }));

    connection.send({ ...commandMessage('t-1', { type: 'list_tabs', params: {} }), auth: { ...ORIGIN, token: grant.token } });
    const result = await connection.inbox.next((m) => m.commandId === 't-1');
    expect(result).toMatchObject({ success: true, result: { kind: 'tabs', count: 4 } });
    expect(ui.notify).toHaveBeenCalledWith('Open tabs were viewed from your phone', expect.any(String));
    const activity = await connection.inbox.next((m) => m.type === 'activity' && JSON.stringify(m.events).includes('tabs_viewed'));
    expect(JSON.stringify(activity.events)).toContain('tabs_enabled');

    // Turned off on the PC: refused, and nothing is announced.
    service.setTabsSharing(false);
    connection.send({ ...commandMessage('t-2', { type: 'list_tabs', params: {} }), auth: { ...ORIGIN, token: grant.token } });
    expect(await connection.inbox.next((m) => m.commandId === 't-2')).toMatchObject({ success: false, error: TABS_OFF_MESSAGE });
  });
});
