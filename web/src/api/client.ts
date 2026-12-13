/**
 * REST client. The short-lived access token lives only in memory; the refresh token is an
 * HttpOnly cookie the page cannot read (so XSS cannot steal a long-lived credential).
 */
import {
  type ActivityDto,
  activityListResponseSchema,
  apiErrorSchema,
  type AuthResponse,
  authResponseSchema,
  CLIENT_HEADER,
  type CommandDto,
  commandListResponseSchema,
  type CommandRequest,
  commandResponseSchema,
  type DeviceDto,
  deviceListResponseSchema,
  deviceResponseSchema,
  type PublicConfig,
  publicConfigSchema,
  type Sealed,
  type UnlockRequest,
  unlockResponseSchema,
  type UserDto,
} from '@pc-remote/shared';
import type { z } from 'zod';

export interface ApiErrorDetails {
  attemptsLeft?: number;
  lockedUntil?: string;
  /** Why the PC could not read an unlock request. */
  reason?: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: ApiErrorDetails = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

type RefreshOutcome = 'ok' | 'invalid' | 'network';

interface RequestOptions<T> {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  auth?: boolean;
  schema?: z.ZodType<T>;
}

const NETWORK_ERROR = 'Cannot reach the server. Check your internet connection.';

export class ApiClient {
  private accessToken: string | null = null;
  private accessTokenExpiresAt = 0;
  /** The server's clock minus this phone's (ms), learned from the Date header of its answers. */
  private clockOffset = 0;
  private refreshing: Promise<RefreshOutcome> | null = null;
  private currentUser: UserDto | null = null;
  private readonly listeners = new Set<(user: UserDto | null) => void>();

  constructor(
    readonly baseUrl = '',
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ) {}

  get user(): UserDto | null {
    return this.currentUser;
  }

  /** Called with the new user (or null) whenever the session starts or ends. */
  onAuthChange(listener: (user: UserDto | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setSession(auth: AuthResponse): void {
    this.accessToken = auth.accessToken;
    this.accessTokenExpiresAt = Date.parse(auth.accessTokenExpiresAt);
    const changed = this.currentUser?.id !== auth.user.id;
    this.currentUser = auth.user;
    if (changed) for (const listener of this.listeners) listener(auth.user);
  }

  /** Forgets the session locally (the server side is handled by logout()). */
  clearSession(): void {
    const hadUser = this.currentUser !== null;
    this.accessToken = null;
    this.accessTokenExpiresAt = 0;
    this.currentUser = null;
    if (hadUser) for (const listener of this.listeners) listener(null);
  }

  private async send(path: string, init: RequestInit): Promise<Response> {
    const sentAt = Date.now();
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, { credentials: 'include', ...init });
    } catch {
      throw new ApiError(0, 'network_error', NETWORK_ERROR);
    }
    this.noteServerDate(response, sentAt);
    return response;
  }

  /**
   * The time by the server's clock. A phone's own clock can be off by minutes or hours; the PC
   * checks an unlock request's time stamp against the server's clock, so the phone uses it too.
   */
  serverNow(): number {
    return Date.now() + this.clockOffset;
  }

  /** The server's clock minus this phone's, in ms (0 until the server has answered once). */
  get serverClockOffset(): number {
    return this.clockOffset;
  }

  private noteServerDate(response: Response, sentAt: number): void {
    const header = response.headers.get('date');
    const date = header ? Date.parse(header) : Number.NaN;
    if (!Number.isFinite(date)) return;
    // The header has whole seconds: the server answered within [date, date + 1 s), between
    // sending and receiving here.
    this.clockOffset = date + 500 - (sentAt + Date.now()) / 2;
  }

  private async refreshNow(): Promise<RefreshOutcome> {
    const run = async (): Promise<RefreshOutcome> => {
      let response: Response;
      try {
        response = await this.send('/api/auth/refresh', { method: 'POST', headers: { [CLIENT_HEADER]: 'web' } });
      } catch {
        return 'network';
      }
      if (!response.ok) return response.status >= 500 ? 'network' : 'invalid';
      const parsed = authResponseSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) return 'network';
      this.setSession(parsed.data);
      return 'ok';
    };
    // Refresh tokens rotate: serialise refreshes across tabs so each one uses the newest cookie.
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (locks) return locks.request('pc-remote-refresh', run);
    return run();
  }

  /** Single-flight refresh: concurrent callers share one request. */
  private refresh(): Promise<RefreshOutcome> {
    this.refreshing ??= this.refreshNow().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  /** Forces the next getAccessToken() to refresh (e.g. the live socket said the token is no longer valid). */
  invalidateAccessToken(): void {
    this.accessTokenExpiresAt = 0;
  }

  /** A valid access token, refreshed shortly before it expires. Null when signed out. */
  async getAccessToken(): Promise<string | null> {
    if (this.accessToken && this.accessTokenExpiresAt - Date.now() > 30_000) return this.accessToken;
    if (!this.currentUser && !this.accessToken) return null;
    const outcome = await this.refresh();
    if (outcome === 'invalid') this.clearSession();
    if (outcome === 'network') throw new ApiError(0, 'network_error', NETWORK_ERROR);
    return outcome === 'ok' ? this.accessToken : null;
  }

  /** On app start: turns the refresh cookie (if any) back into a session. */
  async restoreSession(): Promise<UserDto | null> {
    const outcome = await this.refresh();
    if (outcome === 'network') throw new ApiError(0, 'network_error', NETWORK_ERROR);
    return outcome === 'ok' ? this.currentUser : null;
  }

  private async request<T>(path: string, options: RequestOptions<T> = {}): Promise<T> {
    const { method = 'GET', body, auth = true, schema } = options;
    const build = (token: string | null): RequestInit => ({
      method,
      headers: {
        accept: 'application/json',
        [CLIENT_HEADER]: 'web',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    let token: string | null = null;
    if (auth) {
      token = await this.getAccessToken();
      if (!token) throw new ApiError(401, 'unauthorized', 'Please sign in again.');
    }
    let response = await this.send(path, build(token));
    if (auth && response.status === 401) {
      // The token may have been revoked or expired early: refresh once and retry.
      const outcome = await this.refresh();
      if (outcome !== 'ok') {
        if (outcome === 'invalid') this.clearSession();
        throw new ApiError(401, 'unauthorized', 'Your session has ended. Please sign in again.');
      }
      response = await this.send(path, build(this.accessToken));
      if (response.status === 401) {
        this.clearSession();
        throw new ApiError(401, 'unauthorized', 'Your session has ended. Please sign in again.');
      }
    }
    if (!response.ok) {
      const parsed = apiErrorSchema.safeParse(await response.json().catch(() => null));
      if (parsed.success) {
        const { code, message, details } = parsed.data.error;
        throw new ApiError(response.status, code, message, details ?? {});
      }
      throw new ApiError(response.status, 'http_error', `Something went wrong (HTTP ${response.status}).`);
    }
    if (!schema || response.status === 204) return undefined as T;
    const parsed = schema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new ApiError(response.status, 'bad_response', 'Unexpected response from the server.');
    return parsed.data;
  }

  // ----- auth ---------------------------------------------------------------------

  async login(email: string, password: string): Promise<UserDto> {
    const auth = await this.request('/api/auth/login', {
      method: 'POST',
      auth: false,
      body: { email, password },
      schema: authResponseSchema,
    });
    this.setSession(auth);
    return auth.user;
  }

  async signup(email: string, password: string): Promise<UserDto> {
    const auth = await this.request('/api/auth/signup', {
      method: 'POST',
      auth: false,
      body: { email, password },
      schema: authResponseSchema,
    });
    this.setSession(auth);
    return auth.user;
  }

  /** Ends this session on the server (revokes its refresh token) and locally. */
  async logout(): Promise<void> {
    try {
      await this.request('/api/auth/logout', { method: 'POST', auth: false });
    } finally {
      this.clearSession();
    }
  }

  /** Signs out every session of this account, on every device. */
  async logoutAll(): Promise<void> {
    await this.request('/api/auth/logout-all', { method: 'POST' });
    this.clearSession();
  }

  publicConfig(): Promise<PublicConfig> {
    return this.request('/api/config', { auth: false, schema: publicConfigSchema });
  }

  // ----- devices --------------------------------------------------------------------

  async listDevices(): Promise<DeviceDto[]> {
    return (await this.request('/api/devices', { schema: deviceListResponseSchema })).devices;
  }

  async renameDevice(deviceId: string, name: string): Promise<DeviceDto> {
    return (
      await this.request(`/api/devices/${encodeURIComponent(deviceId)}`, {
        method: 'PATCH',
        body: { name },
        schema: deviceResponseSchema,
      })
    ).device;
  }

  async unpairDevice(deviceId: string): Promise<void> {
    await this.request(`/api/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
  }

  async confirmPairing(code: string): Promise<DeviceDto> {
    return (await this.request('/api/pairing/confirm', { method: 'POST', body: { code }, schema: deviceResponseSchema }))
      .device;
  }

  // ----- commands -------------------------------------------------------------------

  /** `unlockToken`: from the PC's passcode unlock, when the PC has a passcode. */
  async sendCommand(deviceId: string, command: CommandRequest, unlockToken?: string): Promise<CommandDto> {
    return (
      await this.request(`/api/devices/${encodeURIComponent(deviceId)}/commands`, {
        method: 'POST',
        body: unlockToken ? { ...command, unlockToken } : command,
        schema: commandResponseSchema,
      })
    ).command;
  }

  /** Sends an end-to-end encrypted unlock request; returns the PC's sealed answer. */
  async unlock(deviceId: string, request: UnlockRequest): Promise<Sealed> {
    return (
      await this.request(`/api/devices/${encodeURIComponent(deviceId)}/unlock`, {
        method: 'POST',
        body: request,
        schema: unlockResponseSchema,
      })
    ).sealed;
  }

  async listCommands(deviceId: string, limit = 20): Promise<CommandDto[]> {
    return (
      await this.request(`/api/devices/${encodeURIComponent(deviceId)}/commands?limit=${limit}`, {
        schema: commandListResponseSchema,
      })
    ).commands;
  }

  /** Screenshot bytes (authenticated, so it cannot be an <img src> URL). */
  /** The PC's security timeline (newest first). */
  async getActivity(deviceId: string, limit = 100): Promise<ActivityDto[]> {
    return (
      await this.request(`/api/devices/${encodeURIComponent(deviceId)}/activity?limit=${limit}`, {
        schema: activityListResponseSchema,
      })
    ).events;
  }

  async getScreenshot(commandId: string): Promise<Blob> {
    const fetchOnce = async () => {
      const token = await this.getAccessToken();
      if (!token) throw new ApiError(401, 'unauthorized', 'Please sign in again.');
      return this.send(`/api/commands/${encodeURIComponent(commandId)}/screenshot`, {
        headers: { authorization: `Bearer ${token}` },
      });
    };
    let response = await fetchOnce();
    if (response.status === 401 && (await this.refresh()) === 'ok') response = await fetchOnce();
    if (!response.ok) throw new ApiError(response.status, 'not_found', 'The screenshot is no longer available.');
    return response.blob();
  }
}
