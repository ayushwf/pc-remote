/**
 * End-to-end test of the whole system.
 *
 *   1. Starts the real server (tsx, fresh SQLite database in a temp folder, short command TTL).
 *   2. Runs a simulated PC: the real agent core (AgentService: login, registration, WebSocket
 *      connection, command executor, platform mapper for this OS) in DRY-RUN mode.
 *   3. Acts as two phones over the real REST API and live WebSocket: signs up, pairs, sends
 *      every command type and checks that the results come back, plus validation, cross-user
 *      isolation, offline expiry, pause, rename, unpair/revoke and the audit log.
 *
 * SAFETY: nothing is ever executed on this machine. The agent runs with dryRun=true (power
 * actions are only logged) AND its process runner refuses to start any process at all.
 *
 * Usage: npm run test:e2e   (exit code 0 = all checks passed)
 *
 * Optional, to test a production-style build (e.g. laid out like the Docker image) and/or PostgreSQL:
 *   E2E_SERVER_DIR=<server folder>   run the server from this folder instead of ./server
 *   E2E_SERVER=bundle                run the built bundle (node dist/index.js) instead of the sources
 *   E2E_DATABASE_URL=postgresql://…  use this (empty) database instead of a temporary SQLite file
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import {
  activityListResponseSchema,
  apiErrorSchema,
  authResponseSchema,
  COMMAND_TYPES,
  type CommandDto,
  commandListResponseSchema,
  commandResponseSchema,
  type CommandType,
  deviceListResponseSchema,
  deviceResponseSchema,
  FEATURES,
  isFinalStatus,
  openUnlockReply,
  parseMessage,
  type Platform,
  REFRESH_COOKIE_NAME,
  sealUnlockRequest,
  type ServerToClientMessage,
  serverToClientMessageSchema,
  UNLOCK_REQUIRED_MESSAGE,
  unlockGrantSchema,
  unlockKeyFingerprint,
  unlockResponseSchema,
} from '@pc-remote/shared';
import WebSocket from 'ws';
import type { z } from 'zod';
import type { PowerAction } from '../agent/src/contract.ts';
import { AgentService, type AgentSnapshot } from '../agent/src/core/agentService.ts';
import { MemoryCredentialStore } from '../agent/src/core/credentials.ts';
import { MemoryPasscodeStore } from '../agent/src/core/passcode.ts';
import { MemoryStateStore } from '../agent/src/core/stateStore.ts';
import { createLogger, type LogEntry } from '../agent/src/core/logger.ts';
import type { AgentUi, ProcessRunner, ScreenCapture } from '../agent/src/core/types.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_DIR = process.env.E2E_SERVER_DIR ? path.resolve(process.env.E2E_SERVER_DIR) : path.join(ROOT, 'server');
const SERVER_ARGS = process.env.E2E_SERVER === 'bundle' ? ['dist/index.js'] : ['--import', 'tsx', 'src/index.ts'];
const WEB_ORIGIN = 'http://localhost:5173';
const COMMAND_TTL_SECONDS = 5;
const PASSWORD = 'e2e password 123';
const PLATFORM: Platform = process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux';
/** Programs that change power/session state. The e2e runner must never be asked to start any of them. */
const POWER_PROGRAMS = /shutdown|LockWorkStation|SetSuspendState|logoff|systemctl|loginctl|pmset|osascript|xdg-open|FileProtocolHandler|dm-tool|screensaver/i;

// ----- tiny check framework -------------------------------------------------------------

interface CheckResult {
  name: string;
  ok: boolean;
  detail?: string;
}
const results: CheckResult[] = [];

function log(line = ''): void {
  process.stdout.write(`${line}\n`);
}

function section(title: string): void {
  log(`\n${title}`);
}

class CheckFailed extends Error {}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CheckFailed(message);
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new CheckFailed(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

/** Runs one check; failures are recorded and the run continues. */
async function check(name: string, fn: () => Promise<string | undefined | void> | string | undefined | void): Promise<boolean> {
  try {
    const detail = (await fn()) ?? undefined;
    results.push({ name, ok: true, ...(detail ? { detail } : {}) });
    log(`  [ok]   ${name}${detail ? `  (${detail})` : ''}`);
    return true;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name, ok: false, detail });
    log(`  [FAIL] ${name}\n         ${detail}`);
    return false;
  }
}

/** A prerequisite: if it fails, the remaining checks cannot run. */
async function must<T>(name: string, fn: () => Promise<T>): Promise<T> {
  try {
    const value = await fn();
    results.push({ name, ok: true });
    log(`  [ok]   ${name}`);
    return value;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name, ok: false, detail });
    log(`  [FAIL] ${name}\n         ${detail}`);
    throw new Error(`Cannot continue: ${name} failed`, { cause: err });
  }
}

// ----- server -----------------------------------------------------------------------------

async function freePort(): Promise<number> {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function migrate(databaseUrl: string): void {
  const require = createRequire(path.join(SERVER_DIR, 'package.json'));
  const prismaCli = path.join(path.dirname(require.resolve('prisma/package.json')), 'build', 'index.js');
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: SERVER_DIR,
    env: { ...process.env, DATABASE_URL: databaseUrl, CHECKPOINT_DISABLE: '1' },
    stdio: 'pipe',
  });
}

type Row = Record<string, unknown>;
interface PgClient {
  connect(): Promise<void>;
  query(sql: string): Promise<{ rows: Row[] }>;
  end(): Promise<void>;
}

/** Read-only queries against the test database: a SQLite file or PostgreSQL. */
async function queryDatabase(databaseUrl: string, queries: string[]): Promise<Row[][]> {
  if (databaseUrl.startsWith('file:')) {
    const db = new DatabaseSync(databaseUrl.slice('file:'.length), { readOnly: true });
    try {
      return queries.map((sql) => db.prepare(sql).all() as Row[]);
    } finally {
      db.close();
    }
  }
  // `pg` is installed with the server's PostgreSQL adapter; it ships no type declarations.
  const moduleName = 'pg';
  const pg = (await import(moduleName)) as { default: { Client: new (options: { connectionString: string }) => PgClient } };
  const client = new pg.default.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const results: Row[][] = [];
    for (const sql of queries) results.push((await client.query(sql)).rows);
    return results;
  } finally {
    await client.end();
  }
}

interface ServerHandle {
  child: ChildProcess;
  output: string[];
}

function startServer(env: Record<string, string>): ServerHandle {
  const output: string[] = [];
  const child = spawn(process.execPath, SERVER_ARGS, {
    cwd: SERVER_DIR,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const collect = (chunk: Buffer) => {
    output.push(...chunk.toString('utf8').split(/\r?\n/).filter(Boolean));
    if (output.length > 50_000) output.splice(0, output.length - 50_000);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  return { child, output };
}

async function waitForHealth(baseUrl: string, server: ServerHandle): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) throw new Error(`The server exited with code ${server.child.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await delay(250);
  }
  throw new Error('The server did not become healthy within 60 s');
}

async function stopServer(server: ServerHandle): Promise<void> {
  if (server.child.exitCode !== null) return;
  const exited = once(server.child, 'exit');
  server.child.kill();
  await Promise.race([exited, delay(5000)]);
}

// ----- phone (REST + live socket) ----------------------------------------------------------

interface ApiResult<T> {
  status: number;
  data: T | undefined;
  errorCode: string | undefined;
  headers: Headers;
}

class Phone {
  accessToken = '';
  /** "name=value" of the refresh cookie, and the full Set-Cookie header it came from. */
  refreshCookie: string | null = null;
  refreshSetCookie = '';

  constructor(
    readonly label: string,
    readonly baseUrl: string,
  ) {}

  async signup(email: string, password: string): Promise<string> {
    const response = await fetch(`${this.baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pc-remote-client': 'web' },
      body: JSON.stringify({ email, password }),
    });
    if (response.status !== 201) throw new Error(`signup returned ${response.status}: ${await response.text()}`);
    const auth = authResponseSchema.parse(await response.json());
    this.accessToken = auth.accessToken;
    this.refreshSetCookie = response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${REFRESH_COOKIE_NAME}=`)) ?? '';
    this.refreshCookie = this.refreshSetCookie.split(';')[0] || null;
    return auth.user.id;
  }

  async call<T = unknown>(method: string, pathname: string, body?: unknown, schema?: z.ZodType<T>): Promise<ApiResult<T>> {
    const response = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers: {
        ...(this.accessToken ? { authorization: `Bearer ${this.accessToken}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    const error = apiErrorSchema.safeParse(json);
    const parsed = response.ok && schema ? schema.safeParse(json) : null;
    if (parsed && !parsed.success) throw new CheckFailed(`${method} ${pathname}: response does not match the contract`);
    return {
      status: response.status,
      data: parsed?.success ? parsed.data : undefined,
      errorCode: error.success ? error.data.error.code : undefined,
      headers: response.headers,
    };
  }

  /** From unlocking a PC with its passcode; sent with every command. */
  unlockToken: string | null = null;

  async send(deviceId: string, type: string, params: Record<string, unknown> = {}): Promise<ApiResult<{ command: CommandDto }>> {
    const body = this.unlockToken ? { type, params, unlockToken: this.unlockToken } : { type, params };
    return this.call('POST', `/api/devices/${deviceId}/commands`, body, commandResponseSchema);
  }
}

function rawDataToText(data: WebSocket.RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

class LiveSocket {
  readonly all: ServerToClientMessage[] = [];
  private readonly backlog: ServerToClientMessage[] = [];
  private readonly waiters: Array<{ match: (m: ServerToClientMessage) => boolean; resolve: (m: ServerToClientMessage) => void }> =
    [];

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (data: WebSocket.RawData) => {
      const message = parseMessage(serverToClientMessageSchema, rawDataToText(data));
      if (!message) return;
      this.all.push(message);
      const index = this.waiters.findIndex((w) => w.match(message));
      if (index >= 0) this.waiters.splice(index, 1)[0]?.resolve(message);
      else this.backlog.push(message);
    });
  }

  static async open(baseUrl: string, accessToken: string): Promise<LiveSocket> {
    const socket = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/ws/client`, { headers: { origin: WEB_ORIGIN } });
    const live = new LiveSocket(socket);
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'auth', accessToken }));
    await live.next((m) => m.type === 'auth_ok', 5000, 'auth_ok');
    return live;
  }

  next(match: (m: ServerToClientMessage) => boolean, timeoutMs: number, what: string): Promise<ServerToClientMessage> {
    const index = this.backlog.findIndex(match);
    if (index >= 0) return Promise.resolve(this.backlog.splice(index, 1)[0] as ServerToClientMessage);
    return new Promise((resolve, reject) => {
      const waiter = {
        match,
        resolve: (m: ServerToClientMessage) => {
          clearTimeout(timer);
          resolve(m);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new CheckFailed(`Timed out after ${timeoutMs} ms waiting for ${what}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  /** Waits for the command to reach a final status (succeeded/failed/expired). */
  async final(commandId: string, timeoutMs = 15_000): Promise<CommandDto> {
    const message = await this.next(
      (m) => m.type === 'command_update' && m.command.id === commandId && isFinalStatus(m.command.status),
      timeoutMs,
      `the result of command ${commandId}`,
    );
    if (message.type !== 'command_update') throw new Error('unreachable');
    return message.command;
  }

  async deviceStatus(deviceId: string, online: boolean, timeoutMs = 10_000): Promise<void> {
    await this.next(
      (m) => m.type === 'device_status' && m.deviceId === deviceId && m.online === online,
      timeoutMs,
      `the PC to be ${online ? 'online' : 'offline'}`,
    );
  }

  close(): void {
    this.socket.terminate();
  }
}

// ----- simulated PC -------------------------------------------------------------------------

class RecordingUi implements AgentUi {
  readonly notices: string[] = [];
  readonly messages: string[] = [];
  readonly notifications: string[] = [];
  screenCaptures = 0;
  /** Simulates the person at the PC pressing Cancel on the next 10-second notice. */
  cancelNextNotice = false;

  confirmPowerAction(action: PowerAction, seconds: number): Promise<boolean> {
    this.notices.push(`${action} (${seconds} s)`);
    const proceed = !this.cancelNextNotice;
    this.cancelNextNotice = false;
    return Promise.resolve(proceed);
  }

  showMessage(text: string): Promise<void> {
    this.messages.push(text);
    return Promise.resolve();
  }

  captureScreen(): Promise<ScreenCapture> {
    this.screenCaptures += 1;
    return Promise.reject(new Error('The e2e agent must not capture the real screen'));
  }

  notify(title: string, body: string): void {
    this.notifications.push(`${title}: ${body}`);
  }

  // v2
  readonly finds: number[] = [];
  readonly clipboardWrites: string[] = [];
  readonly keepAwakeCalls: boolean[] = [];

  findPc(seconds: number): Promise<'found' | 'timeout'> {
    this.finds.push(seconds);
    return Promise.resolve('found');
  }

  writeClipboard(text: string): Promise<void> {
    this.clipboardWrites.push(text);
    return Promise.resolve();
  }

  setKeepAwake(enabled: boolean): void {
    this.keepAwakeCalls.push(enabled);
  }
}

interface SimulatedPc {
  credentials: MemoryCredentialStore;
  /** Kept across restarts of the simulated PC, like the real app's files. */
  passcodeStore: MemoryPasscodeStore;
  stateStore: MemoryStateStore;
  ui: RecordingUi;
  logs: LogEntry[];
  /** Every process the agent asked to start (none is ever started). */
  spawnRequests: string[];
}

function createAgent(pc: SimulatedPc, serverUrl: string): AgentService {
  const runner: ProcessRunner = {
    run(file, args) {
      pc.spawnRequests.push([file, ...args].join(' '));
      return Promise.reject(Object.assign(new Error(`e2e: refusing to start ${file}`), { code: 'ENOENT' }));
    },
  };
  return new AgentService({
    platform: PLATFORM,
    agentVersion: '2.0.0-e2e',
    dryRun: true,
    dryRunNote: 'End-to-end test',
    serverUrl,
    credentials: pc.credentials,
    passcodeStore: pc.passcodeStore,
    stateStore: pc.stateStore,
    ui: pc.ui,
    logger: createLogger([(entry) => pc.logs.push(entry)], 'debug'),
    runner,
    hostname: 'E2E-HOST',
    osVersion: 'e2e',
    connectionOptions: { backoff: { baseMs: 200, maxMs: 1000, jitter: 0 } },
  });
}

function waitForAgent(agent: AgentService, predicate: (s: AgentSnapshot) => boolean, timeoutMs: number, what: string) {
  return new Promise<AgentSnapshot>((resolve, reject) => {
    const current = agent.snapshot();
    if (predicate(current)) {
      resolve(current);
      return;
    }
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new CheckFailed(`Timed out after ${timeoutMs} ms waiting for the agent: ${what}`));
    }, timeoutMs);
    const unsubscribe = agent.subscribe((snapshot) => {
      if (!predicate(snapshot)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(snapshot);
    });
  });
}

function resultMessage(command: CommandDto): string {
  const result = command.result;
  return result && 'message' in result ? result.message : '';
}

// ----- the scenario ----------------------------------------------------------------------------

async function run(): Promise<void> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pc-remote-e2e-'));
  const dbFile = path.join(tmp, 'e2e.db');
  const databaseUrl = process.env.E2E_DATABASE_URL ?? `file:${dbFile}`;
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const webDist = path.join(ROOT, 'web', 'dist');
  const serveWeb = existsSync(path.join(webDist, 'index.html'));
  let server: ServerHandle | null = null;
  const agents: AgentService[] = [];
  const sockets: LiveSocket[] = [];
  const pc: SimulatedPc = {
    credentials: new MemoryCredentialStore(),
    passcodeStore: new MemoryPasscodeStore(),
    stateStore: new MemoryStateStore(),
    ui: new RecordingUi(),
    logs: [],
    spawnRequests: [],
  };
  const startAgent = async () => {
    const agent = createAgent(pc, baseUrl);
    agents.push(agent);
    await agent.init();
    return agent;
  };

  log(`PC Remote end-to-end test (agent platform: ${PLATFORM}, dry run, command TTL ${COMMAND_TTL_SECONDS} s)`);
  try {
    section('Server');
    await must('database migrated', () => Promise.resolve(migrate(databaseUrl)));
    server = startServer({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(port),
      DATABASE_URL: databaseUrl,
      JWT_SECRET: `e2e-${Math.random().toString(36).slice(2)}-${'x'.repeat(40)}`,
      WEB_ORIGIN,
      PUBLIC_WEB_URL: WEB_ORIGIN,
      SERVE_WEB: serveWeb ? 'true' : 'false',
      WEB_DIST_DIR: webDist,
      // Everything the server logs is kept, so the passcode check below can search all of it.
      LOG_LEVEL: 'debug',
      LOG_PRETTY: 'false',
      COMMAND_TTL_SECONDS: String(COMMAND_TTL_SECONDS),
      HEARTBEAT_INTERVAL_MS: '5000',
      RATE_LIMIT_COMMANDS_PER_MINUTE: '200',
      RATE_LIMIT_PAIRING_PER_MINUTE: '5',
    });
    const handle = server;
    await must('server started and healthy', () => waitForHealth(baseUrl, handle));

    if (serveWeb) {
      await check('serves the phone app (SPA fallback, security headers)', async () => {
        const index = await fetch(`${baseUrl}/`);
        assertEqual(index.status, 200, 'GET /');
        assert((index.headers.get('content-type') ?? '').includes('text/html'), 'index is not HTML');
        assert((index.headers.get('content-security-policy') ?? '').includes("default-src 'self'"), 'missing CSP');
        assertEqual(index.headers.get('x-content-type-options'), 'nosniff', 'X-Content-Type-Options');
        const deepLink = await fetch(`${baseUrl}/pair`);
        assert((deepLink.headers.get('content-type') ?? '').includes('text/html'), '/pair did not fall back to index.html');
        const unknownApi = await fetch(`${baseUrl}/api/does-not-exist`);
        assertEqual(unknownApi.status, 404, 'unknown API path');
        return 'GET /, /pair -> index.html; /api/* -> JSON 404';
      });
    } else {
      log('  [skip] web app not built (npm run build -w @pc-remote/web): static serving not checked');
    }

    section('Accounts, PC registration and pairing');
    const alice = new Phone('alice', baseUrl);
    const bob = new Phone('bob', baseUrl);
    await must('two users sign up (alice, bob)', async () => {
      await alice.signup('alice@e2e.test', PASSWORD);
      await bob.signup('bob@e2e.test', PASSWORD);
    });
    await check('the refresh token is an HttpOnly, SameSite=Strict cookie scoped to /api/auth', () => {
      const cookie = alice.refreshSetCookie.toLowerCase();
      assert(alice.refreshCookie, 'no refresh cookie was set');
      for (const attribute of ['httponly', 'path=/api/auth', 'samesite=strict']) {
        assert(cookie.includes(attribute), `missing ${attribute}: ${alice.refreshSetCookie.replace(/=[^;]+/, '=…')}`);
      }
      return undefined;
    });

    let agent = await startAgent();
    await must('PC agent signs in as alice and registers itself', async () => {
      assertEqual(agent.snapshot().phase, 'signed_out', 'initial phase');
      await agent.authenticate({ mode: 'login', email: 'alice@e2e.test', password: PASSWORD });
      assertEqual(agent.snapshot().phase, 'naming', 'phase after login');
      await agent.register('E2E Test PC');
      await waitForAgent(agent, (s) => s.connection === 'online', 10_000, 'connected');
    });
    const deviceId = agent.snapshot().deviceId ?? '';
    const storedOnce = await pc.credentials.load();
    await check('the agent keeps only a device token, not the password or a user session', () => {
      assert(storedOnce, 'no credentials stored');
      assert(storedOnce.deviceToken.startsWith('pcr_dev_'), 'unexpected device token format');
      assert(!JSON.stringify(storedOnce).includes(PASSWORD), 'the password was stored');
      return undefined;
    });

    await check('an unpaired PC is not listed on the phone yet', async () => {
      const list = await alice.call('GET', '/api/devices', undefined, deviceListResponseSchema);
      assertEqual(list.data?.devices.length, 0, 'devices before pairing');
      return undefined;
    });

    const pairing = await must('the PC shows a 6-digit pairing code and QR link', async () => {
      const code = await agent.createPairingCode();
      assert(/^\d{6}$/.test(code.code), `bad code ${code.code}`);
      assert(code.pairUrl.endsWith(`/pair#code=${code.code}`), `bad pair URL ${code.pairUrl}`);
      assertEqual(code.ttlSeconds, 300, 'code lifetime');
      return code;
    });

    const aliceLive = await LiveSocket.open(baseUrl, alice.accessToken);
    const bobLive = await LiveSocket.open(baseUrl, bob.accessToken);
    sockets.push(aliceLive, bobLive);

    await check("another user's phone cannot pair alice's PC with her code", async () => {
      const attempt = await bob.call('POST', '/api/pairing/confirm', { code: pairing.code });
      assertEqual([attempt.status, attempt.errorCode], [400, 'invalid_code'], 'bob confirming alice\'s code');
      return 'rejected like a wrong code, and not consumed';
    });

    await must('alice pairs the PC from her phone', async () => {
      const paired = await alice.call('POST', '/api/pairing/confirm', { code: pairing.code }, deviceResponseSchema);
      assertEqual(paired.status, 200, 'pairing status');
      assertEqual(paired.data?.device.id, deviceId, 'paired device');
      assertEqual(paired.data?.device.name, 'E2E Test PC', 'device name');
    });
    await check('the PC is told it was paired ("Paired ✓")', async () => {
      await waitForAgent(agent, (s) => s.paired, 5000, 'paired');
      return undefined;
    });
    await check('a pairing code is single-use', async () => {
      const again = await alice.call('POST', '/api/pairing/confirm', { code: pairing.code });
      assertEqual([again.status, again.errorCode], [400, 'invalid_code'], 'reusing the code');
      return undefined;
    });
    await check('pairing attempts are rate limited', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 8 && !statuses.includes(429); i += 1) {
        statuses.push((await bob.call('POST', '/api/pairing/confirm', { code: String(100000 + i) })).status);
      }
      assert(statuses.includes(429), `no 429 after ${statuses.length} wrong codes: ${statuses.join(',')}`);
      return `429 after ${statuses.indexOf(429)} wrong attempts`;
    });
    await check('the phone lists the PC as online and in dry-run mode', async () => {
      const list = await alice.call('GET', '/api/devices', undefined, deviceListResponseSchema);
      const device = list.data?.devices[0];
      assert(device, 'no device listed');
      assertEqual([device.online, device.dryRun, device.paused], [true, true, false], 'online/dryRun/paused');
      return `${device.name}, ${device.platform}`;
    });

    section('Passcode (v2): required for a newly paired PC, kept and checked only on the PC');
    // Distinctive digit sequences, so the "never on the server" search cannot match by chance.
    const PIN = '48291573';
    const NEW_PIN = '13579024';
    const WRONG_PIN = '90817263';
    const OTHER_WRONG_PIN = '73625140';
    let unlockKey = '';
    const unlock = async (phone: Phone, pin: string) => {
      const { request, channel } = await sealUnlockRequest(unlockKey, deviceId, { pin, ts: Date.now() });
      const res = await phone.call('POST', `/api/devices/${deviceId}/unlock`, request, unlockResponseSchema);
      const grant = res.data ? unlockGrantSchema.parse(await openUnlockReply(channel, res.data.sealed)) : null;
      return { res, grant };
    };
    const lockWith = async (phone: Phone, token: string) => {
      const sent = await phone.call('POST', `/api/devices/${deviceId}/commands`, { type: 'lock', params: {}, unlockToken: token }, commandResponseSchema);
      return sent;
    };
    await check('a newly paired PC refuses commands until a passcode is set on it', async () => {
      let required = false;
      for (let i = 0; i < 30 && !required; i += 1) {
        const device = (await alice.call('GET', '/api/devices', undefined, deviceListResponseSchema)).data?.devices[0];
        required = device?.passcode?.required === true;
        if (!required) await delay(100);
      }
      assert(required, 'the PC did not report that a passcode is required');
      const refused = await alice.send(deviceId, 'lock');
      assertEqual([refused.status, refused.errorCode], [409, 'passcode_not_set'], 'lock before a passcode is set');
      return undefined;
    });
    await check('the passcode is set on the PC; the phone sees only "set" and the PC key', async () => {
      await agent.setPasscode(PIN);
      for (let i = 0; i < 30 && !unlockKey; i += 1) {
        const device = (await alice.call('GET', '/api/devices', undefined, deviceListResponseSchema)).data?.devices[0];
        if (device?.passcode?.set) unlockKey = device.unlockKey ?? '';
        else await delay(100);
      }
      assert(unlockKey, 'the phone never saw the passcode as set');
      return `security code ${await unlockKeyFingerprint(unlockKey)}`;
    });
    await check('commands are refused until the phone unlocks', async () => {
      const refused = await alice.send(deviceId, 'lock');
      assertEqual([refused.status, refused.errorCode], [403, 'unlock_required'], 'lock without unlocking');
      return undefined;
    });
    await check('a wrong passcode is rejected, and the PC shows a notification', async () => {
      const { res } = await unlock(alice, WRONG_PIN);
      assertEqual([res.status, res.errorCode], [403, 'wrong_passcode'], 'wrong passcode');
      assert(pc.ui.notifications.some((n) => n.startsWith('Wrong passcode')), 'no notification on the PC');
      return undefined;
    });
    await check('the right passcode unlocks for 5 minutes; every command from now on carries the token', async () => {
      const { res, grant } = await unlock(alice, PIN);
      assertEqual(res.status, 200, 'unlock');
      assert(grant, 'no grant');
      assertEqual(grant.expiresIn, 300_000, 'validity');
      alice.unlockToken = grant.token;
      return undefined;
    });

    section('Every command type, phone -> server -> PC -> phone (dry run)');
    const sentTypes = new Set<CommandType>();
    let sentCount = 0;
    let screenshotCommandId = '';
    const runCommand = async (
      name: string,
      type: CommandType,
      params: Record<string, unknown>,
      verify: (command: CommandDto) => string | undefined | Promise<string | undefined>,
    ) =>
      check(name, async () => {
        const sent = await alice.send(deviceId, type, params);
        assertEqual(sent.status, 202, `POST ${type}`);
        const command = sent.data?.command;
        assert(command, 'no command in the response');
        sentTypes.add(type);
        sentCount += 1;
        const final = await aliceLive.final(command.id);
        return verify(final);
      });

    await runCommand('lock', 'lock', {}, (c) => {
      assertEqual(c.status, 'succeeded', 'status');
      assert(resultMessage(c).startsWith('Dry run: the screen would be locked'), resultMessage(c));
      return resultMessage(c);
    });
    await runCommand('sleep', 'sleep', {}, (c) => {
      assertEqual(c.status, 'succeeded', 'status');
      assert(resultMessage(c).startsWith('Dry run'), resultMessage(c));
      return resultMessage(c);
    });
    await runCommand('shut down now (after the 10-second notice on the PC)', 'shutdown', { delaySeconds: 0 }, (c) => {
      assertEqual(c.status, 'succeeded', 'status');
      assert(resultMessage(c).startsWith('Dry run: the PC would shut down now'), resultMessage(c));
      assert(pc.ui.notices.includes('shutdown (10 s)'), `notices: ${pc.ui.notices.join(', ')}`);
      return resultMessage(c);
    });
    await runCommand('restart', 'restart', {}, (c) => {
      assertEqual(c.status, 'succeeded', 'status');
      assert(resultMessage(c).startsWith('Dry run: the PC would restart now'), resultMessage(c));
      return resultMessage(c);
    });
    await runCommand('log off', 'log_off', {}, (c) => {
      assertEqual(c.status, 'succeeded', 'status');
      assert(resultMessage(c).startsWith('Dry run: the user would be logged off'), resultMessage(c));
      return resultMessage(c);
    });
    pc.ui.cancelNextNotice = true;
    await runCommand('restart cancelled by the person at the PC', 'restart', {}, (c) => {
      assertEqual(c.status, 'failed', 'status');
      assert((c.error ?? '').includes('cancelled'), c.error ?? 'no error');
      return c.error ?? undefined;
    });
    await runCommand('shut down in 1 minute (scheduled)', 'shutdown', { delaySeconds: 60 }, (c) => {
      assertEqual(c.status, 'succeeded', 'status');
      assertEqual(c.result?.kind, 'scheduled', 'result kind');
      assertEqual(agent.snapshot().scheduled?.action, 'shutdown', 'scheduled action on the agent');
      return resultMessage(c);
    });
    await runCommand('cancel the scheduled shutdown', 'cancel_shutdown', {}, (c) => {
      assertEqual(resultMessage(c), 'Cancelled the pending shutdown.', 'message');
      assertEqual(agent.snapshot().scheduled, null, 'scheduled action after cancel');
      return resultMessage(c);
    });
    await runCommand('cancel when nothing is scheduled', 'cancel_shutdown', {}, (c) => {
      assertEqual(resultMessage(c), 'There was no pending shutdown to cancel.', 'message');
      return resultMessage(c);
    });
    const volume = (c: CommandDto) => (c.result?.kind === 'volume' ? c.result : null);
    await runCommand('set volume to 30%', 'volume_set', { level: 30 }, (c) => {
      assertEqual(volume(c)?.level, 30, 'level');
      return resultMessage(c);
    });
    await runCommand('volume up', 'volume_up', { step: 10 }, (c) => {
      assertEqual(volume(c)?.level, 40, 'level');
      return resultMessage(c);
    });
    await runCommand('volume down', 'volume_down', { step: 5 }, (c) => {
      assertEqual(volume(c)?.level, 35, 'level');
      return resultMessage(c);
    });
    await runCommand('mute', 'volume_mute', { mode: 'toggle' }, (c) => {
      assertEqual(volume(c)?.muted, true, 'muted');
      return resultMessage(c);
    });
    await runCommand('unmute', 'volume_mute', { mode: 'unmute' }, (c) => {
      assertEqual(volume(c)?.muted, false, 'muted');
      return resultMessage(c);
    });
    await runCommand('show a message on the PC', 'show_message', { text: 'Hello from the end-to-end test' }, (c) => {
      assertEqual(c.status, 'succeeded', 'status');
      assert(pc.ui.messages.includes('Hello from the end-to-end test'), 'the message was not shown');
      return resultMessage(c);
    });
    await runCommand('open a URL', 'open_url', { url: 'https://example.com/path?q=1' }, (c) => {
      assertEqual(c.status, 'succeeded', 'status');
      assert(resultMessage(c).includes('https://example.com/path?q=1'), resultMessage(c));
      return resultMessage(c);
    });
    await runCommand('screenshot -> phone', 'screenshot', {}, async (c) => {
      assertEqual(c.status, 'succeeded', 'status');
      assert(c.result?.kind === 'screenshot', 'not a screenshot result');
      screenshotCommandId = c.id;
      const image = await fetch(`${baseUrl}/api/commands/${c.id}/screenshot`, {
        headers: { authorization: `Bearer ${alice.accessToken}` },
      });
      assertEqual(image.status, 200, 'GET screenshot');
      assertEqual(image.headers.get('content-type'), 'image/png', 'content type');
      const bytes = new Uint8Array(await image.arrayBuffer());
      assertEqual([...bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'PNG signature');
      assertEqual(bytes.length, c.result.sizeBytes, 'size');
      assertEqual(pc.ui.screenCaptures, 0, 'real screen captures in dry run');
      return `${c.result.width}×${c.result.height} PNG, ${bytes.length} bytes (dry-run placeholder)`;
    });
    await runCommand('get system status', 'system_status', {}, (c) => {
      assert(c.result?.kind === 'status', 'not a status result');
      const status = c.result.status;
      assertEqual([status.platform, status.dryRun], [PLATFORM, true], 'platform/dryRun');
      assert(status.memoryTotalBytes > 0 && status.cpuCores > 0, 'no memory/CPU info');
      return `${status.osName}, ${status.cpuCores} cores, ${status.disks.length} disk(s), uptime ${Math.round(status.uptimeSeconds / 60)} min`;
    });
    // ----- v2 commands -----
    const media = (c: CommandDto) => (c.result?.kind === 'media' ? c.result.nowPlaying : null);
    await runCommand('play/pause (simulated media session)', 'media_play_pause', {}, (c) => {
      assertEqual(c.status, 'succeeded', 'status');
      assertEqual(media(c)?.status, 'paused', 'playback status after play/pause');
      return resultMessage(c);
    });
    await runCommand('next track', 'media_next', {}, (c) => {
      assertEqual(media(c)?.title, 'Next Simulated Track', 'title');
      return resultMessage(c);
    });
    await runCommand('previous track', 'media_previous', {}, (c) => {
      assertEqual(media(c)?.title, 'Previous Simulated Track', 'title');
      return resultMessage(c);
    });
    await runCommand('list the open apps', 'list_apps', {}, (c) => {
      assert(c.result?.kind === 'apps', 'not an apps result');
      assertEqual(c.result.apps.map((app) => app.name), ['notepad', 'chrome', 'Spotify'], 'apps');
      return `${c.result.apps.length} apps (simulated list)`;
    });
    await runCommand('close an app from the list (asks it to close, like clicking X)', 'close_app', { pid: 4242, name: 'notepad' }, (c) => {
      assertEqual(c.status, 'succeeded', 'status');
      assertEqual(resultMessage(c), 'Dry run: would ask Notepad to close. Nothing was executed.', 'message');
      return resultMessage(c);
    });
    await runCommand('refuse to close an app that is not in the list', 'close_app', { pid: 4242, name: 'notepad' }, (c) => {
      assertEqual([c.status, c.error], ['failed', 'That app is no longer open on the PC.'], 'status/error');
      return c.error ?? undefined;
    });
    await runCommand('never close a protected system process', 'close_app', { pid: 1234, name: 'explorer' }, (c) => {
      assertEqual(c.status, 'failed', 'status');
      assert((c.error ?? '').includes('cannot be closed remotely'), c.error ?? 'no error');
      return c.error ?? undefined;
    });
    await runCommand('find my PC (alert with a "Found it" button)', 'find_pc', {}, (c) => {
      assertEqual(resultMessage(c), 'Someone pressed "Found it" on the PC.', 'message');
      assertEqual(pc.ui.finds, [10], 'alerts shown');
      return resultMessage(c);
    });
    const brightness = (c: CommandDto) => (c.result?.kind === 'brightness' ? c.result.level : undefined);
    await runCommand('set brightness to 50%', 'brightness_set', { level: 50 }, (c) => {
      assertEqual(brightness(c), 50, 'level');
      return resultMessage(c);
    });
    await runCommand('brightness up', 'brightness_up', { step: 20 }, (c) => {
      assertEqual(brightness(c), 70, 'level');
      return resultMessage(c);
    });
    await runCommand('brightness down', 'brightness_down', { step: 30 }, (c) => {
      assertEqual(brightness(c), 40, 'level');
      return resultMessage(c);
    });
    await runCommand('keep the PC awake', 'keep_awake', { enabled: true }, async (c) => {
      assert(c.result?.kind === 'keep_awake' && c.result.enabled, 'not enabled');
      await aliceLive.next((m) => m.type === 'device_status' && m.deviceId === deviceId && m.keepAwake === true, 5000, 'keepAwake on the phone');
      assertEqual(pc.ui.keepAwakeCalls, [], 'real keep-awake calls in dry run');
      return 'the phone sees "Kept awake"';
    });
    await runCommand('let the PC sleep again', 'keep_awake', { enabled: false }, async (c) => {
      assert(c.result?.kind === 'keep_awake' && !c.result.enabled, 'still enabled');
      await aliceLive.next((m) => m.type === 'device_status' && m.deviceId === deviceId && m.keepAwake === false, 5000, 'keepAwake off');
      return resultMessage(c);
    });
    await runCommand('send text to the clipboard (the server forgets it afterwards)', 'clipboard_set', { text: 'Wi-Fi: secret-e2e' }, (c) => {
      assertEqual(c.status, 'succeeded', 'status');
      assertEqual(c.params, { length: 17 }, 'stored parameters');
      assertEqual(pc.ui.clipboardWrites, [], 'real clipboard writes in dry run');
      return resultMessage(c);
    });
    const restartAt = new Date(Date.now() + 2 * 3_600_000);
    restartAt.setSeconds(0, 0);
    await runCommand('schedule a restart in two hours (kept on the PC)', 'schedule_action', { action: 'restart', at: restartAt.toISOString() }, async (c) => {
      assert(c.result?.kind === 'scheduled', 'not a scheduled result');
      assertEqual(c.result.executeAt, restartAt.getTime(), 'executeAt');
      assertEqual(agent.snapshot().scheduled, { action: 'restart', at: restartAt.getTime() }, 'agent schedule');
      await aliceLive.next(
        (m) => m.type === 'device_status' && m.deviceId === deviceId && m.scheduled?.action === 'restart',
        5000,
        'the schedule on the phone',
      );
      return resultMessage(c);
    });
    await runCommand('cancel the scheduled restart from the phone', 'cancel_shutdown', {}, async (c) => {
      assertEqual(resultMessage(c), 'Cancelled the pending restart.', 'message');
      await aliceLive.next((m) => m.type === 'device_status' && m.deviceId === deviceId && m.scheduled === null, 5000, 'schedule cleared');
      return resultMessage(c);
    });

    // list_tabs is opt-in on the PC: it is covered in the "Browser tabs" section below.
    const optIn: CommandType[] = ['list_tabs'];
    await check(`all ${COMMAND_TYPES.length - optIn.length} always-available command types were exercised`, () => {
      const missing = COMMAND_TYPES.filter((type) => !sentTypes.has(type) && !optIn.includes(type));
      assertEqual(missing, [], 'command types not covered');
      return `${sentTypes.size}/${COMMAND_TYPES.length - optIn.length} (+ list_tabs below)`;
    });
    await check('the phone history lists every command with its final status', async () => {
      const history = await alice.call('GET', `/api/devices/${deviceId}/commands?limit=50`, undefined, commandListResponseSchema);
      const commands = history.data?.commands ?? [];
      assertEqual(commands.length, sentCount, 'commands in the history');
      const open = commands.filter((c) => !isFinalStatus(c.status));
      assertEqual(open.length, 0, 'commands without a final status');
      const failed = commands.filter((c) => c.status === 'failed').length;
      assertEqual(failed, 3, 'failed commands (cancelled restart, closed app, protected process)');
      assert(!JSON.stringify(commands).includes('secret-e2e'), 'the clipboard text is still in the history');
      return `${commands.length} commands: ${commands.length - failed} succeeded, ${failed} refused as expected`;
    });

    section('v2: features, live "now playing" and the activity timeline');
    await check('the PC reports its features; the phone sees them', async () => {
      const list = await alice.call('GET', '/api/devices', undefined, deviceListResponseSchema);
      const features = list.data?.devices[0]?.features ?? [];
      const expected = [...FEATURES];
      assertEqual([...features].sort(), [...expected].sort(), 'features');
      return features.join(', ');
    });
    await check('"now playing" reaches the phone live and in the device list', async () => {
      const list = await alice.call('GET', '/api/devices', undefined, deviceListResponseSchema);
      const track = list.data?.devices[0]?.nowPlaying;
      assert(track, 'no nowPlaying on the device');
      assert(aliceLive.all.some((m) => m.type === 'device_media' && m.deviceId === deviceId), 'no device_media event');
      return `${track.title} (${track.status})`;
    });
    await check('lock/unlock events recorded on the PC appear in the timeline', async () => {
      agent.recordActivity('lock', Date.now() - 1000);
      agent.recordActivity('unlock');
      let types: string[] = [];
      for (let i = 0; i < 25 && !types.includes('unlock'); i += 1) {
        await delay(100);
        const timeline = await alice.call('GET', `/api/devices/${deviceId}/activity`, undefined, activityListResponseSchema);
        types = (timeline.data?.events ?? []).map((e) => e.type);
      }
      const lock = types.indexOf('lock');
      const unlocked = types.indexOf('unlock');
      assert(lock >= 0 && unlocked >= 0 && unlocked < lock, `expected unlock before lock (newest first), got ${types.join(', ')}`);
      assertEqual(agent.snapshot().connection, 'online', 'agent connection');
      return types.join(', ');
    });

    section('Validation: only whitelisted commands with valid parameters');
    const activityBefore = agent.snapshot().activity.length;
    const rejected: Array<[string, string, Record<string, unknown>]> = [
      ['an unknown command (no shell, ever)', 'run_shell', { command: 'calc.exe' }],
      ['volume above 100%', 'volume_set', { level: 150 }],
      ['a javascript: URL', 'open_url', { url: 'javascript:alert(1)' }],
      ['a file: URL', 'open_url', { url: 'file:///C:/Windows/System32/cmd.exe' }],
      ['a shutdown delay that is not offered', 'shutdown', { delaySeconds: 12345 }],
      ['unexpected extra parameters', 'show_message', { text: 'hi', command: 'format c:' }],
      ['control characters in a message', 'show_message', { text: 'bad\u0007bell' }],
      ['closing a process by a made-up id', 'close_app', { pid: -1, name: 'lsass' }],
      ['brightness above 100%', 'brightness_set', { level: 101 }],
      ['clipboard text over 10,000 characters', 'clipboard_set', { text: 'x'.repeat(10_001) }],
      ['a scheduled shutdown in the past', 'schedule_action', { action: 'shutdown', at: new Date(Date.now() - 60_000).toISOString() }],
      ['a scheduled action more than 7 days ahead', 'schedule_action', { action: 'restart', at: new Date(Date.now() + 8 * 86_400_000).toISOString() }],
      ['an action that cannot be scheduled', 'schedule_action', { action: 'format_disk', at: new Date(Date.now() + 3_600_000).toISOString() }],
    ];
    for (const [name, type, params] of rejected) {
      await check(`rejects ${name}`, async () => {
        const response = await alice.send(deviceId, type, params);
        assertEqual([response.status, response.errorCode], [400, 'validation_error'], type);
        return undefined;
      });
    }
    await check('rejected commands never reach the PC', async () => {
      await delay(300);
      assertEqual(agent.snapshot().activity.length, activityBefore, 'agent activity entries');
      return undefined;
    });

    section("Isolation: bob cannot see or control alice's PC");
    const isolationCases: Array<[string, string, string, unknown?]> = [
      ['list devices', 'GET', '/api/devices'],
      ['read the PC', 'GET', `/api/devices/${deviceId}`],
      ['rename the PC', 'PATCH', `/api/devices/${deviceId}`, { name: 'pwned' }],
      ['send a command', 'POST', `/api/devices/${deviceId}/commands`, { type: 'lock', params: {} }],
      ['read the command history', 'GET', `/api/devices/${deviceId}/commands`],
      ['read a command', 'GET', `/api/commands/${screenshotCommandId}`],
      ['download the screenshot', 'GET', `/api/commands/${screenshotCommandId}/screenshot`],
      ["read the PC's activity timeline", 'GET', `/api/devices/${deviceId}/activity`],
      ['close an app on the PC', 'POST', `/api/devices/${deviceId}/commands`, { type: 'close_app', params: { pid: 4242, name: 'notepad' } }],
      ['unpair the PC', 'DELETE', `/api/devices/${deviceId}`],
    ];
    for (const [name, method, pathname, body] of isolationCases) {
      await check(`bob cannot ${name}`, async () => {
        if (pathname === '/api/devices') {
          const list = await bob.call(method, pathname, undefined, deviceListResponseSchema);
          assertEqual(list.data?.devices.length, 0, "bob's device list");
          return 'empty list';
        }
        const response = await bob.call(method, pathname, body);
        assertEqual(response.status, 404, `${method} ${pathname}`);
        return '404';
      });
    }
    await check("bob's live socket never received anything about alice's PC", () => {
      const leaked = bobLive.all.filter((m) => JSON.stringify(m).includes(deviceId));
      assertEqual(leaked.length, 0, 'leaked messages');
      return `${bobLive.all.length} messages, none about alice's PC`;
    });
    await check('requests without a valid token are refused', async () => {
      const anonymous = await fetch(`${baseUrl}/api/devices`);
      const forged = await fetch(`${baseUrl}/api/devices`, { headers: { authorization: 'Bearer forged.token.value' } });
      assertEqual([anonymous.status, forged.status], [401, 401], 'statuses');
      return undefined;
    });
    await check('the device token cannot be used as a user token', async () => {
      const stored = await pc.credentials.load();
      const asUser = await fetch(`${baseUrl}/api/devices`, { headers: { authorization: `Bearer ${stored?.deviceToken ?? ''}` } });
      assertEqual(asUser.status, 401, 'status');
      return undefined;
    });

    section('Pause, offline delivery and 60-second expiry');
    await check('a paused PC refuses commands', async () => {
      agent.setPaused(true);
      await aliceLive.next((m) => m.type === 'device_status' && m.deviceId === deviceId && m.paused, 10_000, 'paused status');
      const sent = await alice.send(deviceId, 'lock');
      const final = await aliceLive.final(sent.data?.command.id ?? '');
      agent.setPaused(false);
      assertEqual(final.status, 'failed', 'status');
      assertEqual(final.error, 'Remote control is paused on this PC.', 'error');
      return final.error ?? undefined;
    });

    await agent.dispose();
    await check('the phone sees the PC go offline', () => aliceLive.deviceStatus(deviceId, false));
    await check('a command sent while offline waits, and runs when the PC reconnects in time', async () => {
      const sent = await alice.send(deviceId, 'lock');
      assertEqual(sent.data?.command.status, 'pending', 'status while offline');
      agent = await startAgent();
      const final = await aliceLive.final(sent.data?.command.id ?? '', 10_000);
      assertEqual(final.status, 'succeeded', 'status after reconnect');
      return 'delivered after reconnecting';
    });
    await check('the phone sees the PC back online', () => aliceLive.deviceStatus(deviceId, true));

    await agent.dispose();
    await aliceLive.deviceStatus(deviceId, false);
    let expiredId = '';
    await check(`a command not delivered within the TTL (${COMMAND_TTL_SECONDS} s here, 60 s by default) expires`, async () => {
      const sent = await alice.send(deviceId, 'shutdown', { delaySeconds: 0 });
      expiredId = sent.data?.command.id ?? '';
      const final = await aliceLive.final(expiredId, (COMMAND_TTL_SECONDS + 20) * 1000);
      assertEqual([final.status, final.deliveredAt], ['expired', null], 'status/deliveredAt');
      return final.error ?? undefined;
    });
    await check('an expired shutdown never fires when the PC comes back', async () => {
      agent = await startAgent();
      await aliceLive.deviceStatus(deviceId, true);
      await delay(1500);
      const executed = pc.logs.some((entry) => entry.message.startsWith('Executing') && entry.meta?.commandId === expiredId);
      assert(!executed, 'the expired command was executed');
      const after = await alice.call('GET', `/api/commands/${expiredId}`, undefined, commandResponseSchema);
      assertEqual(after.data?.command.status, 'expired', 'status');
      return 'still expired, never delivered';
    });

    section('Browser tabs (v2): opt-in on the PC only, read-only, never stored');
    const tabsSharingOnPhone = async () => (await alice.call('GET', '/api/devices', undefined, deviceListResponseSchema)).data?.devices[0]?.tabsSharing;
    await check('viewing tabs is refused while sharing is off (the default)', async () => {
      assertEqual(await tabsSharingOnPhone(), false, 'tabsSharing');
      const refused = await alice.send(deviceId, 'list_tabs');
      assertEqual([refused.status, refused.errorCode], [409, 'tabs_off'], 'list_tabs while off');
      return undefined;
    });
    await check('the phone cannot turn it on (no command, endpoint or field does it)', async () => {
      assertEqual((await alice.send(deviceId, 'enable_tabs', { enabled: true })).status, 400, 'made-up command');
      assertEqual((await alice.call('PATCH', `/api/devices/${deviceId}`, { tabsSharing: true })).status, 400, 'PATCH device');
      assertEqual((await alice.call('POST', `/api/devices/${deviceId}/tabs`, { enabled: true })).status, 404, 'made-up endpoint');
      assertEqual(await tabsSharingOnPhone(), false, 'tabsSharing after the attempts');
      return undefined;
    });
    await check('switched on in the PC app, the phone sees the tabs (dry run) and the PC announces each view', async () => {
      agent.setTabsSharing(true);
      for (let i = 0; i < 30 && !(await tabsSharingOnPhone()); i += 1) await delay(100);
      const sent = await alice.send(deviceId, 'list_tabs');
      assertEqual(sent.status, 202, 'list_tabs');
      const final = await aliceLive.final(sent.data?.command.id ?? '');
      assert(final.result?.kind === 'tabs', `not a tabs result: ${final.error ?? ''}`);
      assertEqual([final.result.count, final.result.windows.length], [4, 2], 'tabs/windows');
      assert(pc.ui.notifications.some((n) => n.startsWith('Open tabs were viewed from your phone')), 'no notification on the PC');
      const stored = await alice.call('GET', `/api/commands/${sent.data?.command.id ?? ''}`, undefined, commandResponseSchema);
      const kept = stored.data?.command.result;
      assert(kept?.kind === 'tabs' && kept.redacted === true && kept.windows.length === 0, 'the server kept the tab titles');
      const [rows = []] = await queryDatabase(databaseUrl, ['SELECT result FROM "Command" WHERE type = \'list_tabs\'']);
      assert(!JSON.stringify(rows).includes('Simple tomato pasta'), 'a tab title is in the database');
      return `${final.result.count} tabs in ${final.result.windows.length} windows; the server kept only the count`;
    });
    await check('switched off again on the PC, viewing is refused', async () => {
      agent.setTabsSharing(false);
      for (let i = 0; i < 30 && (await tabsSharingOnPhone()); i += 1) await delay(100);
      const refused = await alice.send(deviceId, 'list_tabs');
      assertEqual([refused.status, refused.errorCode], [409, 'tabs_off'], 'list_tabs after turning it off');
      return undefined;
    });

    section('Passcode (v2): tokens, lockout, reset, and what the server sees');
    const token = alice.unlockToken ?? '';
    await check('the unlock token still works for this phone session', async () => {
      const sent = await lockWith(alice, token);
      assertEqual(sent.status, 202, 'lock with the token');
      assertEqual((await aliceLive.final(sent.data?.command.id ?? '')).status, 'succeeded', 'result');
      return undefined;
    });
    await check("the token does not work from alice's other session (it is bound to the phone session)", async () => {
      const login = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-pc-remote-client': 'web' },
        body: JSON.stringify({ email: 'alice@e2e.test', password: PASSWORD }),
      });
      const tablet = new Phone('alice-tablet', baseUrl);
      tablet.accessToken = authResponseSchema.parse(await login.json()).accessToken;
      const sent = await lockWith(tablet, token);
      assertEqual(sent.status, 202, 'accepted by the server (it cannot tell)');
      const final = await aliceLive.final(sent.data?.command.id ?? '');
      assertEqual([final.status, final.error], ['failed', UNLOCK_REQUIRED_MESSAGE], 'refused by the PC');
      return 'refused by the PC';
    });
    await check("bob can neither use alice's token nor try her passcode", async () => {
      assertEqual((await lockWith(bob, token)).status, 404, 'bob sending with the token');
      assertEqual((await unlock(bob, PIN)).res.status, 404, 'bob unlocking');
      return undefined;
    });
    await check('5 wrong passcodes lock passcode entry; then even the right one is refused', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 5; i += 1) statuses.push((await unlock(alice, OTHER_WRONG_PIN)).res.status);
      assertEqual(statuses, [403, 403, 403, 403, 423], 'statuses');
      const { res } = await unlock(alice, PIN);
      assertEqual([res.status, res.errorCode], [423, 'passcode_locked'], 'right passcode while locked');
      assert(pc.ui.notifications.some((n) => n.startsWith('Passcode entry locked')), 'no lockout notification');
      return 'locked for 5 minutes';
    });
    await check('"Forgot passcode" on the PC sets a new one, ends the lockout and revokes old tokens', async () => {
      await agent.resetPasscode(NEW_PIN);
      const { res, grant } = await unlock(alice, NEW_PIN);
      assertEqual(res.status, 200, 'unlock with the new passcode');
      assert(grant, 'no grant');
      const old = await lockWith(alice, token);
      assertEqual((await aliceLive.final(old.data?.command.id ?? '')).error, UNLOCK_REQUIRED_MESSAGE, 'old token');
      return undefined;
    });
    await check('the server never saw the passcode: not in its database, logs or traffic', async () => {
      const tables = await queryDatabase(databaseUrl, ['SELECT * FROM "Device"', 'SELECT * FROM "AuditLog"', 'SELECT * FROM "Command"']);
      const everything = `${JSON.stringify(tables)}\n${server?.output.join('\n') ?? ''}`;
      for (const pin of [PIN, NEW_PIN, WRONG_PIN, OTHER_WRONG_PIN]) {
        const at = everything.indexOf(pin);
        assert(at < 0, `found a passcode (${pin}) on the server: ...${everything.slice(Math.max(0, at - 120), at + 40)}...`);
      }
      assert(!everything.includes('$argon2id$'), 'a passcode hash reached the server');
      return `${tables.flat().length} rows and ${server?.output.length ?? 0} log lines checked`;
    });
    await check('the timeline shows the wrong attempts, the lockout and the reset', async () => {
      let types: string[] = [];
      for (let i = 0; i < 30 && !types.includes('passcode_reset'); i += 1) {
        await delay(100);
        const timeline = await alice.call('GET', `/api/devices/${deviceId}/activity`, undefined, activityListResponseSchema);
        types = (timeline.data?.events ?? []).map((e) => e.type);
      }
      for (const type of ['passcode_changed', 'passcode_failed', 'passcode_locked', 'passcode_reset']) assert(types.includes(type), `no ${type}`);
      return `${types.filter((t) => t.startsWith('passcode')).length} passcode events`;
    });

    section('Rename, unpair and sessions');
    await check('renaming on the phone reaches the PC', async () => {
      const renamed = await alice.call('PATCH', `/api/devices/${deviceId}`, { name: 'Study PC' }, deviceResponseSchema);
      assertEqual(renamed.data?.device.name, 'Study PC', 'name');
      await waitForAgent(agent, (s) => s.deviceName === 'Study PC', 5000, 'renamed');
      return undefined;
    });
    await check('unpairing disconnects the PC at once and invalidates its token', async () => {
      const oldToken = (await pc.credentials.load())?.deviceToken ?? '';
      const removed = await alice.call('DELETE', `/api/devices/${deviceId}`);
      assertEqual(removed.status, 204, 'DELETE status');
      await waitForAgent(agent, (s) => s.phase === 'signed_out', 5000, 'signed out after revocation');
      assertEqual(await pc.credentials.load(), null, 'stored credentials after revocation');
      const self = await fetch(`${baseUrl}/api/agent/me`, { headers: { authorization: `Bearer ${oldToken}` } });
      assertEqual(self.status, 401, 'old device token');
      await aliceLive.next((m) => m.type === 'device_removed' && m.deviceId === deviceId, 5000, 'device_removed');
      const list = await alice.call('GET', '/api/devices', undefined, deviceListResponseSchema);
      assertEqual(list.data?.devices.length, 0, 'devices after unpair');
      return 'agent signed out, token rejected, phone updated';
    });
    await check('"log out of all sessions" revokes access tokens immediately', async () => {
      const response = await alice.call('POST', '/api/auth/logout-all');
      assertEqual(response.status, 204, 'logout-all');
      const after = await alice.call('GET', '/api/devices');
      assertEqual(after.status, 401, 'old access token');
      const refresh = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'x-pc-remote-client': 'web', cookie: alice.refreshCookie ?? '' },
      });
      assertEqual(refresh.status, 401, 'old refresh token');
      return undefined;
    });

    section('Audit log and safety');
    await check('the audit log records who sent which command to which PC, and the result', async () => {
      const [rows = [], samples = []] = await queryDatabase(databaseUrl, [
        'SELECT action, COUNT(*) AS n FROM "AuditLog" GROUP BY action ORDER BY action',
        `SELECT "userId", "deviceId", "commandId" FROM "AuditLog" WHERE action = 'command.sent' AND "deviceId" = '${deviceId}' LIMIT 1`,
      ]);
      const counts = Object.fromEntries(rows.map((row) => [String(row.action), Number(row.n)]));
      for (const action of ['command.sent', 'command.succeeded', 'command.failed', 'command.expired', 'device.paired', 'device.revoked']) {
        assert((counts[action] ?? 0) > 0, `no "${action}" entries`);
      }
      const sample = samples[0];
      assert(sample?.userId && sample.deviceId === deviceId && sample.commandId, 'command.sent rows lack user/device/command');
      return `${Object.values(counts).reduce((a, b) => a + b, 0)} entries: ${rows.map((r) => `${String(r.action)}=${Number(r.n)}`).join(', ')}`;
    });
    await check('nothing that changes power or session state was ever started on this machine', () => {
      const dangerous = pc.spawnRequests.filter((request) => POWER_PROGRAMS.test(request));
      assertEqual(dangerous, [], 'power-related process requests');
      const dryRunLines = pc.logs.filter((entry) => entry.message.startsWith('[DRY RUN] would run'));
      assert(dryRunLines.length > 0, 'no [DRY RUN] log lines');
      return `${pc.spawnRequests.length} read-only probe(s) refused, ${dryRunLines.length} actions only logged, e.g. "${dryRunLines[0]?.message ?? ''}"`;
    });
  } catch (err) {
    log(`\nAborted: ${err instanceof Error ? err.message : String(err)}`);
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : null;
    if (cause) log(`  cause: ${cause}`);
  } finally {
    for (const socket of sockets) socket.close();
    for (const agent of agents) await agent.dispose().catch(() => undefined);
    if (server) {
      if (results.some((r) => !r.ok)) {
        log('\nLast server log lines:');
        for (const line of server.output.slice(-25)) log(`  | ${line}`);
      }
      await stopServer(server);
    }
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        rmSync(tmp, { recursive: true, force: true });
        break;
      } catch {
        await delay(300); // Windows may hold the SQLite files for a moment after the server exits
      }
    }
  }

  const failed = results.filter((r) => !r.ok);
  log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `, ${failed.length} FAILED` : ''}.`);
  if (failed.length > 0 || results.length === 0) process.exitCode = 1;
}

await run();
