/**
 * Test harness: renders the real app (routes, pages, ApiClient, Store) against an in-memory
 * fake of the server's REST API, plus a controllable stand-in for the live socket.
 */
import type {
  ActivityDto,
  CommandDto,
  CommandResult,
  CommandStatus,
  DeviceDto,
  ServerToClientMessage,
  SystemStats,
  UserDto,
} from '@pc-remote/shared';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router';
import { ApiClient } from '../src/api/client.ts';
import type { LiveConnection, LiveHandlers } from '../src/api/live.ts';
import { AppRoutes } from '../src/App.tsx';
import { AppProviders, type Services } from '../src/state/app.tsx';
import { Store } from '../src/state/store.ts';

export const TEST_USER: UserDto = { id: 'user-1', email: 'alice@example.com', createdAt: '2026-01-01T00:00:00.000Z' };
export const TEST_PASSWORD = 'correct horse battery';

export const STATS: SystemStats = {
  cpuPercent: 23,
  memoryPercent: 61,
  memoryUsedBytes: 10 * 1024 ** 3,
  memoryTotalBytes: 16 * 1024 ** 3,
  uptimeSeconds: 3 * 3600 + 25 * 60,
  battery: { percent: 80, charging: true },
};

export function makeDevice(overrides: Partial<DeviceDto> = {}): DeviceDto {
  const now = new Date().toISOString();
  return {
    id: 'dev-1',
    name: 'Office PC',
    platform: 'win32',
    hostname: 'OFFICE-PC',
    osVersion: 'Windows 11 Pro',
    agentVersion: '1.0.0',
    online: true,
    paused: false,
    dryRun: false,
    lastSeenAt: now,
    pairedAt: now,
    createdAt: now,
    stats: STATS,
    features: [],
    keepAwake: false,
    scheduled: null,
    nowPlaying: null,
    passcode: null,
    unlockKey: null,
    tabsSharing: false,
    ...overrides,
  };
}

export function makeCommand(overrides: Partial<CommandDto> & Pick<CommandDto, 'type'>): CommandDto {
  const created = new Date();
  return {
    id: `cmd-${Math.random().toString(36).slice(2, 10)}`,
    deviceId: 'dev-1',
    params: {},
    status: 'pending',
    result: null,
    error: null,
    createdAt: created.toISOString(),
    expiresAt: new Date(created.getTime() + 60_000).toISOString(),
    deliveredAt: null,
    completedAt: null,
    ...overrides,
  };
}

export interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

type Handler = (call: RecordedCall) => Response | Promise<Response>;

export function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

export function apiError(status: number, code: string, message: string): Response {
  return json(status, { error: { code, message } });
}

/** In-memory stand-in for the PC Remote server's REST API. */
export class FakeBackend {
  readonly calls: RecordedCall[] = [];
  /** Overrides by "METHOD /path" (exact pathname). */
  readonly overrides = new Map<string, Handler>();
  readonly users = new Map<string, { user: UserDto; password: string }>([
    [TEST_USER.email, { user: TEST_USER, password: TEST_PASSWORD }],
  ]);
  /** Devices paired to the signed-in user. */
  devices: DeviceDto[] = [];
  commands: CommandDto[] = [];
  /** Activity timeline events (newest first), for every device. */
  activity: Array<ActivityDto & { deviceId: string }> = [];
  /** Pairing codes shown by (not yet paired) PCs. */
  readonly pairingCodes = new Map<string, DeviceDto>();
  /** The user whose refresh cookie the browser holds (null: no cookie). */
  sessionUser: UserDto | null = null;
  private readonly validTokens = new Set<string>();
  private tokenSeq = 0;
  private commandSeq = 0;

  /** Starts the test with a valid refresh cookie for TEST_USER. */
  signedIn(): this {
    this.sessionUser = TEST_USER;
    return this;
  }

  withDevices(...devices: DeviceDto[]): this {
    this.devices.push(...devices);
    return this;
  }

  callsTo(method: string, pathname: string): RecordedCall[] {
    return this.calls.filter((c) => c.method === method && c.path.split('?')[0] === pathname);
  }

  /** Makes every access token issued so far invalid (as if expired or revoked). */
  expireAccessTokens(): void {
    this.validTokens.clear();
  }

  readonly fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input, 'http://localhost');
    const method = init.method ?? 'GET';
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const call: RecordedCall = { method, path: `${url.pathname}${url.search}`, body, headers };
    this.calls.push(call);
    await Promise.resolve();
    const override = this.overrides.get(`${method} ${url.pathname}`);
    if (override) return override(call);
    return this.route(method, url, call);
  };

  private issue(user: UserDto, status = 200): Response {
    this.tokenSeq += 1;
    const accessToken = `access-${this.tokenSeq}`;
    this.validTokens.add(accessToken);
    this.sessionUser = user;
    return json(status, {
      user,
      accessToken,
      accessTokenExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
  }

  private authorized(call: RecordedCall): boolean {
    const token = call.headers.authorization?.replace(/^Bearer /, '');
    return token !== undefined && this.validTokens.has(token);
  }

  private route(method: string, url: URL, call: RecordedCall): Response {
    const path = url.pathname;
    const body = (call.body ?? {}) as Record<string, unknown>;

    if (path.startsWith('/api/auth/')) {
      if (method === 'POST' && path === '/api/auth/refresh') {
        if (!call.headers['x-pc-remote-client']) return apiError(403, 'forbidden', 'Missing header');
        return this.sessionUser ? this.issue(this.sessionUser) : apiError(401, 'unauthorized', 'Not signed in');
      }
      if (method === 'POST' && path === '/api/auth/login') {
        const account = this.users.get(String(body.email));
        if (!account || account.password !== body.password) {
          return apiError(401, 'unauthorized', 'Invalid email or password.');
        }
        return this.issue(account.user);
      }
      if (method === 'POST' && path === '/api/auth/signup') {
        const email = String(body.email);
        if (this.users.has(email)) return apiError(409, 'conflict', 'An account with this email already exists.');
        const user: UserDto = { id: `user-${this.users.size + 1}`, email, createdAt: new Date().toISOString() };
        this.users.set(email, { user, password: String(body.password) });
        return this.issue(user, 201);
      }
      if (method === 'POST' && path === '/api/auth/logout') {
        this.sessionUser = null;
        return new Response(null, { status: 204 });
      }
      if (method === 'POST' && path === '/api/auth/logout-all') {
        if (!this.authorized(call)) return apiError(401, 'unauthorized', 'Unauthorized');
        this.sessionUser = null;
        this.validTokens.clear();
        return new Response(null, { status: 204 });
      }
    }

    if (!this.authorized(call)) return apiError(401, 'unauthorized', 'Unauthorized');

    if (method === 'GET' && path === '/api/devices') return json(200, { devices: this.devices });

    if (method === 'POST' && path === '/api/pairing/confirm') {
      const device = this.pairingCodes.get(String(body.code));
      if (!device) return apiError(400, 'invalid_code', 'Invalid or expired pairing code');
      this.pairingCodes.delete(String(body.code));
      this.devices.push(device);
      return json(200, { device });
    }

    const activityMatch = /^\/api\/devices\/([^/]+)\/activity$/.exec(path);
    if (method === 'GET' && activityMatch) {
      const deviceId = decodeURIComponent(activityMatch[1] ?? '');
      if (!this.devices.some((d) => d.id === deviceId)) return apiError(404, 'not_found', 'Device not found');
      return json(200, {
        events: this.activity.filter((e) => e.deviceId === deviceId).map(({ deviceId: _device, ...event }) => event),
      });
    }

    const deviceMatch = /^\/api\/devices\/([^/]+)(\/commands)?$/.exec(path);
    if (deviceMatch) {
      const deviceId = decodeURIComponent(deviceMatch[1] ?? '');
      const device = this.devices.find((d) => d.id === deviceId);
      if (!device) return apiError(404, 'not_found', 'Device not found');
      if (deviceMatch[2]) {
        if (method === 'POST') {
          this.commandSeq += 1;
          const command = makeCommand({
            id: `cmd-${this.commandSeq}`,
            deviceId,
            type: body.type as CommandDto['type'],
            params: (body.params ?? {}) as Record<string, unknown>,
          });
          this.commands.unshift(command);
          return json(202, { command });
        }
        return json(200, { commands: this.commands.filter((c) => c.deviceId === deviceId) });
      }
      if (method === 'PATCH') {
        const updated = { ...device, name: String(body.name).trim() };
        this.devices = this.devices.map((d) => (d.id === deviceId ? updated : d));
        return json(200, { device: updated });
      }
      if (method === 'DELETE') {
        this.devices = this.devices.filter((d) => d.id !== deviceId);
        return new Response(null, { status: 204 });
      }
    }

    const shotMatch = /^\/api\/commands\/([^/]+)\/screenshot$/.exec(path);
    if (method === 'GET' && shotMatch) {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'content-type': 'image/png' } });
    }

    return apiError(404, 'not_found', `No fake route for ${method} ${path}`);
  }
}

/** Stand-in for the live WebSocket: tests push server messages with emit(). */
export class FakeLive {
  private handlers: LiveHandlers | null = null;
  starts = 0;

  readonly factory = (handlers: LiveHandlers): LiveConnection => ({
    start: () => {
      this.handlers = handlers;
      this.starts += 1;
    },
    stop: () => {
      if (this.handlers === handlers) this.handlers = null;
    },
  });

  get active(): boolean {
    return this.handlers !== null;
  }

  connect(userId = TEST_USER.id): void {
    act(() => {
      this.handlers?.onConnectionChange(true);
      this.handlers?.onMessage({ type: 'auth_ok', userId });
    });
  }

  emit(message: ServerToClientMessage): void {
    act(() => this.handlers?.onMessage(message));
  }

  /** Emits a command_update moving `command` to a new status. */
  update(command: CommandDto, status: CommandStatus, extra: { result?: CommandResult; error?: string } = {}): CommandDto {
    const next: CommandDto = {
      ...command,
      status,
      result: extra.result ?? null,
      error: extra.error ?? null,
      deliveredAt: status === 'pending' ? null : new Date().toISOString(),
      completedAt: status === 'pending' || status === 'delivered' ? null : new Date().toISOString(),
    };
    this.emit({ type: 'command_update', command: next });
    return next;
  }
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.hash}`}</output>;
}

export function renderApp(path: string, backend: FakeBackend = new FakeBackend(), live: FakeLive = new FakeLive()) {
  const services: Services = {
    api: new ApiClient('', backend.fetch),
    store: new Store(),
    createLive: live.factory,
  };
  const user = userEvent.setup();
  const view = render(
    <AppProviders services={services}>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
        <LocationProbe />
      </MemoryRouter>
    </AppProviders>,
  );
  return { ...view, user, backend, live, services };
}
