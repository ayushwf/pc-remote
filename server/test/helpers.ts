import { randomUUID } from 'node:crypto';
import { copyFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import {
  type AuthResponse,
  type PairingCodeResponse,
  type RegisterDeviceResponse,
  type ServerToAgentMessage,
  type ServerToClientMessage,
  serverToAgentMessageSchema,
  serverToClientMessageSchema,
} from '@pc-remote/shared';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import WebSocket from 'ws';
import { buildApp } from '../src/app.ts';
import { type AppConfig, loadConfig } from '../src/config.ts';
import { ManualClock } from '../src/lib/clock.ts';
import { rawDataToText } from '../src/ws/rawData.ts';

const TMP_DIR = path.resolve(import.meta.dirname, '.tmp');
const TEMPLATE_DB = path.join(TMP_DIR, 'template.db');
export const WEB_ORIGIN = 'http://localhost:5173';
export const PASSWORD = 'correct horse battery staple';

type ConfigOverrides = Partial<Omit<AppConfig, 'rateLimits'>> & { rateLimits?: Partial<AppConfig['rateLimits']> };

export interface TestServer {
  app: FastifyInstance;
  clock: ManualClock;
  config: AppConfig;
  /** ws://127.0.0.1:<port> (only when started with `listen: true`). */
  wsBase: string;
  close(): Promise<void>;
}

/** Builds an app on a fresh copy of the migrated template database. */
export async function createTestServer(
  options: { listen?: boolean; config?: ConfigOverrides } = {},
): Promise<TestServer> {
  const dbFile = path.join(TMP_DIR, `${randomUUID()}.db`);
  copyFileSync(TEMPLATE_DB, dbFile);
  const base = loadConfig({ NODE_ENV: 'test', DATABASE_URL: `file:${dbFile}`, WEB_ORIGIN });
  const config: AppConfig = {
    ...base,
    ...options.config,
    rateLimits: { ...base.rateLimits, ...options.config?.rateLimits },
  };
  const clock = new ManualClock(Date.now());
  const app = await buildApp({ config, clock, logger: false });
  let wsBase = '';
  if (options.listen) {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;
    wsBase = `ws://127.0.0.1:${port}`;
  } else {
    await app.ready();
  }
  return {
    app,
    clock,
    config,
    wsBase,
    async close() {
      await app.close();
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        rmSync(`${dbFile}${suffix}`, { force: true });
      }
    },
  };
}

export const uniqueEmail = () => `user-${randomUUID().slice(0, 8)}@example.com`;
export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export function json<T>(res: LightMyRequestResponse): T {
  return res.json<T>();
}

export interface TestUser {
  email: string;
  password: string;
  userId: string;
  accessToken: string;
  refreshToken: string;
}

export function refreshCookieFrom(res: LightMyRequestResponse): string | undefined {
  return res.cookies.find((c) => c.name === 'pcr_refresh')?.value;
}

export async function signup(app: FastifyInstance, email = uniqueEmail(), password = PASSWORD): Promise<TestUser> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { email, password } });
  if (res.statusCode !== 201) throw new Error(`signup failed: ${res.statusCode} ${res.body}`);
  const body = json<AuthResponse>(res);
  const refreshToken = refreshCookieFrom(res);
  if (!refreshToken) throw new Error('no refresh cookie');
  return { email, password, userId: body.user.id, accessToken: body.accessToken, refreshToken };
}

export async function registerDevice(
  app: FastifyInstance,
  accessToken: string,
  name = 'Test PC',
): Promise<RegisterDeviceResponse> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/agent/register',
    headers: bearer(accessToken),
    payload: { name, platform: 'win32', hostname: 'TEST-PC', osVersion: '10.0', agentVersion: '1.0.0' },
  });
  if (res.statusCode !== 201) throw new Error(`register failed: ${res.statusCode} ${res.body}`);
  return json<RegisterDeviceResponse>(res);
}

export async function createPairingCode(app: FastifyInstance, deviceToken: string): Promise<PairingCodeResponse> {
  const res = await app.inject({ method: 'POST', url: '/api/agent/pairing-code', headers: bearer(deviceToken) });
  if (res.statusCode !== 201) throw new Error(`pairing-code failed: ${res.statusCode} ${res.body}`);
  return json<PairingCodeResponse>(res);
}

export function confirmPairing(app: FastifyInstance, accessToken: string, code: string) {
  return app.inject({
    method: 'POST',
    url: '/api/pairing/confirm',
    headers: bearer(accessToken),
    payload: { code },
  });
}

export interface PairedSetup {
  user: TestUser;
  deviceId: string;
  deviceToken: string;
}

/** Signs up a user, registers a PC and pairs it. */
export async function setupPairedDevice(app: FastifyInstance, name = 'Test PC'): Promise<PairedSetup> {
  const user = await signup(app);
  const device = await registerDevice(app, user.accessToken, name);
  const { code } = await createPairingCode(app, device.deviceToken);
  const res = await confirmPairing(app, user.accessToken, code);
  if (res.statusCode !== 200) throw new Error(`pairing failed: ${res.statusCode} ${res.body}`);
  return { user, deviceId: device.deviceId, deviceToken: device.deviceToken };
}

export function sendCommand(app: FastifyInstance, accessToken: string, deviceId: string, body: unknown) {
  return app.inject({
    method: 'POST',
    url: `/api/devices/${deviceId}/commands`,
    headers: bearer(accessToken),
    payload: body as Record<string, unknown>,
  });
}

// ---------------------------------------------------------------------------
// WebSocket test clients
// ---------------------------------------------------------------------------

class MessageQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: { predicate: (m: T) => boolean; resolve: (m: T) => void }[] = [];

  push(item: T): void {
    const index = this.waiters.findIndex((w) => w.predicate(item));
    if (index >= 0) {
      const [waiter] = this.waiters.splice(index, 1);
      waiter?.resolve(item);
      return;
    }
    this.items.push(item);
  }

  next(predicate: (m: T) => boolean, timeoutMs: number, label: string): Promise<T> {
    const index = this.items.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.items.splice(index, 1)[0] as T);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve: (m: T) => {
          clearTimeout(timer);
          resolve(m);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`timed out waiting for ${label}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  all(): T[] {
    return [...this.items];
  }
}

abstract class TestSocket<T extends { type: string }> {
  readonly queue = new MessageQueue<T>();
  closeCode: number | null = null;
  closeReason = '';
  readonly closed: Promise<number>;

  protected constructor(readonly ws: WebSocket, parse: (raw: string) => T | null) {
    ws.on('message', (data: WebSocket.RawData) => {
      const text = rawDataToText(data);
      const message = parse(text);
      if (message) this.queue.push(message);
    });
    this.closed = new Promise((resolve) => {
      ws.on('close', (code, reason) => {
        this.closeCode = code;
        this.closeReason = reason.toString();
        resolve(code);
      });
    });
  }

  next<K extends T['type']>(type: K, timeoutMs = 3000, where?: (m: Extract<T, { type: K }>) => boolean) {
    return this.queue.next(
      (m) => m.type === type && (!where || where(m as Extract<T, { type: K }>)),
      timeoutMs,
      type,
    ) as Promise<Extract<T, { type: K }>>;
  }

  send(message: unknown): void {
    this.ws.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    this.ws.close();
    await this.closed;
  }
}

function openSocket(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
}

export class TestAgent extends TestSocket<ServerToAgentMessage> {
  private constructor(ws: WebSocket) {
    super(ws, (raw) => {
      const parsed = serverToAgentMessageSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    });
  }

  /** Opens /ws/agent and sends the auth frame (does not wait for auth_ok). */
  /** `state` goes into the auth frame: paused/dryRun, and for a v2 PC protocol/features/keepAwake/scheduled. */
  static async open(wsBase: string, token: string, state: Record<string, unknown> = {}): Promise<TestAgent> {
    const agent = new TestAgent(await openSocket(`${wsBase}/ws/agent`));
    agent.send({ type: 'auth', token, agentVersion: '1.0.0-test', ...state });
    return agent;
  }

  static async connect(wsBase: string, token: string, state: Record<string, unknown> = {}): Promise<TestAgent> {
    const agent = await TestAgent.open(wsBase, token, state);
    await agent.next('auth_ok');
    return agent;
  }

  result(commandId: string, success: boolean, extra: Record<string, unknown> = {}): void {
    this.send({ type: 'command_result', commandId, success, ...extra });
  }

  heartbeat(paused = false): void {
    this.send({
      type: 'heartbeat',
      paused,
      dryRun: true,
      stats: {
        cpuPercent: 12.5,
        memoryPercent: 40,
        memoryUsedBytes: 4e9,
        memoryTotalBytes: 1e10,
        uptimeSeconds: 3600,
        battery: { percent: 80, charging: true },
      },
    });
  }
}

export class TestPhone extends TestSocket<ServerToClientMessage> {
  private constructor(ws: WebSocket) {
    super(ws, (raw) => {
      const parsed = serverToClientMessageSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    });
  }

  static async connect(wsBase: string, accessToken: string, origin = WEB_ORIGIN): Promise<TestPhone> {
    const phone = new TestPhone(await openSocket(`${wsBase}/ws/client`, { origin }));
    phone.send({ type: 'auth', accessToken });
    await phone.next('auth_ok');
    return phone;
  }
}

export { openSocket };
