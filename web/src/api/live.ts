/** Live updates over /ws/client: device online/offline/stats and command status changes. */
import { parseMessage, type ServerToClientMessage, serverToClientMessageSchema, WS_CLOSE, WS_PATHS } from '@pc-remote/shared';
import type { ApiClient } from './client.ts';

export interface LiveHandlers {
  onMessage(message: ServerToClientMessage): void;
  onConnectionChange(connected: boolean): void;
}

export interface LiveConnection {
  start(): void;
  stop(): void;
}

export type LiveFactory = (handlers: LiveHandlers) => LiveConnection;

export function defaultSocketUrl(apiBaseUrl: string): string {
  if (apiBaseUrl) return `${apiBaseUrl.replace(/^http/i, 'ws').replace(/\/+$/, '')}${WS_PATHS.client}`;
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}${WS_PATHS.client}`;
}

export class LiveClient implements LiveConnection {
  private socket: WebSocket | null = null;
  private stopped = true;
  private attempt = 0;
  private retryTimer: number | undefined;

  constructor(
    private readonly api: ApiClient,
    private readonly handlers: LiveHandlers,
    private readonly url = defaultSocketUrl(api.baseUrl),
  ) {}

  private readonly onVisible = () => {
    // Mobile browsers suspend sockets in the background; reconnect right away when shown again.
    if (document.visibilityState === 'visible' && !this.socket && !this.stopped) {
      window.clearTimeout(this.retryTimer);
      this.attempt = 0;
      void this.connect();
    }
  };

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    document.addEventListener('visibilitychange', this.onVisible);
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    document.removeEventListener('visibilitychange', this.onVisible);
    window.clearTimeout(this.retryTimer);
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onclose = null;
      socket.close(WS_CLOSE.normal);
    }
    this.handlers.onConnectionChange(false);
  }

  private scheduleRetry(fast = false): void {
    if (this.stopped) return;
    const delay = fast ? 250 : Math.min(30_000, 1000 * 2 ** this.attempt) * (0.8 + Math.random() * 0.4);
    this.attempt += 1;
    window.clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => void this.connect(), delay);
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.socket) return;
    let token: string | null;
    try {
      token = await this.api.getAccessToken();
    } catch {
      this.scheduleRetry();
      return;
    }
    if (!token || this.stopped || this.socket) return; // signed out: the app stops this client
    const socket = new WebSocket(this.url);
    this.socket = socket;
    socket.onopen = () => socket.send(JSON.stringify({ type: 'auth', accessToken: token }));
    socket.onmessage = (event: MessageEvent<unknown>) => {
      const message = parseMessage(serverToClientMessageSchema, event.data);
      if (!message) return;
      if (message.type === 'auth_ok') {
        this.attempt = 0;
        this.handlers.onConnectionChange(true);
      }
      this.handlers.onMessage(message);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.handlers.onConnectionChange(false);
      // 4001: the access token expired (or the session was revoked): refresh before reconnecting.
      const unauthorized = event.code === WS_CLOSE.unauthorized;
      if (unauthorized) this.api.invalidateAccessToken();
      this.scheduleRetry(unauthorized && this.attempt < 3);
    };
  }
}
