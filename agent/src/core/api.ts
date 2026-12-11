/** HTTP client for the server's REST API, as used by the PC agent. */
import {
  type AgentSelfResponse,
  agentSelfResponseSchema,
  apiErrorSchema,
  type AuthResponse,
  authResponseSchema,
  CLIENT_HEADER,
  type PairingCodeResponse,
  pairingCodeResponseSchema,
  type PublicConfig,
  publicConfigSchema,
  REFRESH_COOKIE_NAME,
  type RegisterDeviceRequest,
  type RegisterDeviceResponse,
  registerDeviceResponseSchema,
} from '@pc-remote/shared';
import type { z } from 'zod';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** A user session obtained by the agent only for registering the device. Never persisted. */
export interface UserSession {
  auth: AuthResponse;
  refreshToken: string | null;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

interface RequestOptions<T> {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  bearer?: string;
  headers?: Record<string, string>;
  schema?: z.ZodType<T>;
}

/** Reads the refresh token from the response's Set-Cookie header. */
export function readRefreshCookie(response: Response): string | null {
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  for (const cookie of cookies) {
    const match = new RegExp(`^${REFRESH_COOKIE_NAME}=([^;]*)`).exec(cookie);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }
  return null;
}

export class AgentApi {
  constructor(
    readonly baseUrl: string,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
    private readonly timeoutMs = 15_000,
    private readonly userAgent = 'PCRemoteAgent',
  ) {}

  private async request<T>(path: string, options: RequestOptions<T> = {}): Promise<{ data: T; response: Response }> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': this.userAgent,
      ...options.headers,
    };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (options.bearer) headers.authorization = `Bearer ${options.bearer}`;

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'manual',
      });
    } catch {
      throw new ApiError(
        0,
        'network_error',
        `Cannot reach the server at ${this.baseUrl}. Check the server address and your internet connection.`,
      );
    }
    if (response.status >= 300 && response.status < 400) {
      throw new ApiError(
        response.status,
        'redirect',
        `The server redirected the request${response.headers.get('location') ? ` to ${response.headers.get('location')}` : ''}. Use that exact server address in Settings.`,
      );
    }
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      const parsed = apiErrorSchema.safeParse(body);
      throw new ApiError(
        response.status,
        parsed.success ? parsed.data.error.code : 'http_error',
        parsed.success ? parsed.data.error.message : `The server returned HTTP ${response.status}.`,
      );
    }
    if (!options.schema || response.status === 204) return { data: undefined as T, response };
    const json: unknown = await response.json().catch(() => null);
    const parsed = options.schema.safeParse(json);
    if (!parsed.success) {
      throw new ApiError(response.status, 'bad_response', 'Unexpected response from the server. Is the server address correct?');
    }
    return { data: parsed.data, response };
  }

  private cookieHeaders(refreshToken: string): Record<string, string> {
    return { [CLIENT_HEADER]: 'agent', cookie: `${REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshToken)}` };
  }

  async publicConfig(): Promise<PublicConfig> {
    return (await this.request('/api/config', { schema: publicConfigSchema })).data;
  }

  async login(email: string, password: string): Promise<UserSession> {
    const { data, response } = await this.request('/api/auth/login', {
      method: 'POST',
      body: { email, password },
      schema: authResponseSchema,
    });
    return { auth: data, refreshToken: readRefreshCookie(response) };
  }

  async signup(email: string, password: string): Promise<UserSession> {
    const { data, response } = await this.request('/api/auth/signup', {
      method: 'POST',
      body: { email, password },
      schema: authResponseSchema,
    });
    return { auth: data, refreshToken: readRefreshCookie(response) };
  }

  async refresh(refreshToken: string): Promise<UserSession> {
    const { data, response } = await this.request('/api/auth/refresh', {
      method: 'POST',
      headers: this.cookieHeaders(refreshToken),
      schema: authResponseSchema,
    });
    return { auth: data, refreshToken: readRefreshCookie(response) };
  }

  /** Ends the temporary user session (the device keeps its own token). */
  async logout(refreshToken: string): Promise<void> {
    await this.request('/api/auth/logout', { method: 'POST', headers: this.cookieHeaders(refreshToken) });
  }

  async registerDevice(accessToken: string, body: RegisterDeviceRequest): Promise<RegisterDeviceResponse> {
    return (
      await this.request('/api/agent/register', {
        method: 'POST',
        bearer: accessToken,
        body,
        schema: registerDeviceResponseSchema,
      })
    ).data;
  }

  async self(deviceToken: string): Promise<AgentSelfResponse> {
    return (await this.request('/api/agent/me', { bearer: deviceToken, schema: agentSelfResponseSchema })).data;
  }

  async rename(deviceToken: string, name: string): Promise<AgentSelfResponse> {
    return (
      await this.request('/api/agent/me', {
        method: 'PATCH',
        bearer: deviceToken,
        body: { name },
        schema: agentSelfResponseSchema,
      })
    ).data;
  }

  /** Unregisters this PC: the server revokes the device token and removes it from the phone. */
  async revoke(deviceToken: string): Promise<void> {
    await this.request('/api/agent/me', { method: 'DELETE', bearer: deviceToken });
  }

  async createPairingCode(deviceToken: string): Promise<PairingCodeResponse> {
    return (
      await this.request('/api/agent/pairing-code', {
        method: 'POST',
        bearer: deviceToken,
        schema: pairingCodeResponseSchema,
      })
    ).data;
  }
}
