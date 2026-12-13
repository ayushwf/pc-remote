/**
 * The agent's single outbound WebSocket to the server (works behind NAT/firewalls: the PC
 * never listens on a port). Reconnects with exponential backoff, sends heartbeats and
 * detects dead connections.
 */
import {
  type AgentCommandResultMessage,
  type AgentHeartbeatMessage,
  parseMessage,
  type ServerToAgentMessage,
  serverToAgentMessageSchema,
  WS_CLOSE,
} from '@pc-remote/shared';
import WebSocket from 'ws';
import { type BackoffOptions, backoffDelay, DEFAULT_BACKOFF } from './backoff.ts';
import type { ConnectionState } from '../contract.ts';
import type { Logger } from './types.ts';

export type { ConnectionState } from '../contract.ts';

export type CommandMessage = Extract<ServerToAgentMessage, { type: 'command' }>;
export type UnlockMessage = Extract<ServerToAgentMessage, { type: 'unlock' }>;

/** Decodes a text frame (RawData may be a Buffer, an ArrayBuffer or a list of fragments). */
export function rawDataToText(data: WebSocket.RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

export interface AgentConnectionOptions {
  /** ws:// or wss:// URL of /ws/agent. */
  url: string;
  token: string;
  agentVersion: string;
  logger: Logger;
  heartbeat: () => Promise<Omit<AgentHeartbeatMessage, 'type'>>;
  /** State sent with the auth frame (pause, dry-run and v2 state), before the first heartbeat. */
  initialState?: () => Record<string, unknown>;
  onCommand: (message: CommandMessage) => void;
  /** The server rejected the device token (revoked/unpaired or unknown): stop and sign out. */
  onCredentialsRejected: (reason: 'revoked' | 'unauthorized') => void;
  onStateChange?: (state: ConnectionState, detail: string | null) => void;
  onAuthenticated?: (info: { deviceId: string; name: string; paired: boolean; protocol: number; serverTime?: number }) => void;
  /** v2: the server stored these activity events. */
  onActivityAck?: (ids: string[]) => void;
  /** v2: an end-to-end encrypted unlock request from a phone. */
  onUnlock?: (message: UnlockMessage) => void;
  onPaired?: (name: string) => void;
  onRenamed?: (name: string) => void;
  backoff?: BackoffOptions;
  /** Reconnect if nothing (not even a ping) arrives for this long. */
  livenessTimeoutMs?: number;
  /** Minimum wait after the server says another connection replaced this one. */
  replacedDelayMs?: number;
}

const MAX_OUTBOX = 50;

export class AgentConnection {
  private socket: WebSocket | null = null;
  private stateValue: ConnectionState = 'stopped';
  private attempt = 0;
  private stopped = true;
  private authenticated = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private livenessTimer: ReturnType<typeof setTimeout> | null = null;
  /** Results that could not be sent because the connection dropped; flushed after reconnecting. */
  private outbox: string[] = [];

  constructor(private readonly options: AgentConnectionOptions) {}

  get state(): ConnectionState {
    return this.stateValue;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    this.authenticated = false;
    if (socket) {
      socket.removeAllListeners();
      socket.on('error', () => undefined);
      if (socket.readyState === WebSocket.OPEN) socket.close(WS_CLOSE.normal, 'Agent stopped');
      else socket.terminate();
    }
    this.setState('stopped', null);
  }

  /** Drops the current connection (if any) and reconnects immediately, e.g. after waking from sleep. */
  reconnectNow(): void {
    if (this.stopped) return;
    this.attempt = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.connect();
      return;
    }
    this.socket?.terminate();
  }

  /** Sends a heartbeat now (e.g. after pausing) instead of waiting for the next interval. */
  sendHeartbeatNow(): void {
    void this.sendHeartbeat();
  }

  async sendResult(message: Omit<AgentCommandResultMessage, 'type'>): Promise<void> {
    const text = JSON.stringify({ type: 'command_result', ...message });
    const socket = this.socket;
    if (socket && this.authenticated && socket.readyState === WebSocket.OPEN) {
      const sent = await new Promise<boolean>((resolve) => socket.send(text, (err) => resolve(!err)));
      if (sent) return;
    }
    this.outbox.push(text);
    if (this.outbox.length > MAX_OUTBOX) this.outbox.shift();
  }

  private setState(state: ConnectionState, detail: string | null): void {
    if (state === this.stateValue && state !== 'offline') return;
    this.stateValue = state;
    this.options.onStateChange?.(state, detail);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.livenessTimer = null;
  }

  private armLiveness(socket: WebSocket): void {
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.livenessTimer = setTimeout(() => {
      this.options.logger.warn('No traffic from the server; reconnecting');
      socket.terminate();
    }, this.options.livenessTimeoutMs ?? 75_000);
  }

  private connect(): void {
    this.reconnectTimer = null;
    if (this.stopped) return;
    this.setState('connecting', null);
    const socket = new WebSocket(this.options.url, {
      handshakeTimeout: 15_000,
      maxPayload: 1024 * 1024,
      headers: { 'user-agent': `PCRemoteAgent/${this.options.agentVersion}` },
    });
    this.socket = socket;

    socket.on('open', () => {
      this.armLiveness(socket);
      socket.send(
        JSON.stringify({
          type: 'auth',
          token: this.options.token,
          agentVersion: this.options.agentVersion,
          ...this.options.initialState?.(),
        }),
      );
    });
    socket.on('ping', () => this.armLiveness(socket));
    socket.on('message', (data, isBinary) => {
      this.armLiveness(socket);
      if (isBinary) return;
      this.handleMessage(rawDataToText(data));
    });
    socket.on('close', (code, reason) => this.handleClose(socket, code, reason.toString()));
    socket.on('error', (err) => this.options.logger.warn(`Connection error: ${err.message}`));
  }

  private handleMessage(text: string): void {
    const message = parseMessage(serverToAgentMessageSchema, text);
    if (!message) {
      this.options.logger.warn('Ignoring an invalid message from the server');
      return;
    }
    switch (message.type) {
      case 'auth_ok':
        this.authenticated = true;
        this.attempt = 0;
        this.setState('online', null);
        this.options.onAuthenticated?.({
          deviceId: message.deviceId,
          name: message.name,
          paired: message.paired,
          protocol: message.protocol ?? 1,
          ...(message.serverTime !== undefined ? { serverTime: message.serverTime } : {}),
        });
        this.startHeartbeats(message.heartbeatIntervalMs);
        this.flushOutbox();
        return;
      case 'command':
        this.options.onCommand(message);
        return;
      case 'paired':
        this.options.onPaired?.(message.name);
        return;
      case 'renamed':
        this.options.onRenamed?.(message.name);
        return;
      case 'error':
        this.options.logger.warn(`Server error: ${message.message}`);
        return;
      case 'activity_ack':
        this.options.onActivityAck?.(message.ids);
        return;
      case 'unlock':
        this.options.onUnlock?.(message);
        return;
    }
  }

  /** Sends a v2 message (media, activity) if connected; returns false when it could not be sent. */
  send(message: Record<string, unknown> & { type: string }): boolean {
    const socket = this.socket;
    if (!socket || !this.authenticated || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }

  get isAuthenticated(): boolean {
    return this.authenticated;
  }

  private startHeartbeats(intervalMs: number): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    void this.sendHeartbeat();
    this.heartbeatTimer = setInterval(() => void this.sendHeartbeat(), Math.max(5_000, intervalMs));
  }

  private async sendHeartbeat(): Promise<void> {
    const socket = this.socket;
    if (!socket || !this.authenticated) return;
    try {
      const payload = await this.options.heartbeat();
      if (socket === this.socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'heartbeat', ...payload }));
      }
    } catch (err) {
      this.options.logger.warn(`Heartbeat failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private flushOutbox(): void {
    const socket = this.socket;
    if (!socket) return;
    const pending = this.outbox;
    this.outbox = [];
    for (const text of pending) socket.send(text);
  }

  private handleClose(socket: WebSocket, code: number, reason: string): void {
    if (socket !== this.socket) return;
    this.socket = null;
    this.authenticated = false;
    this.clearTimers();
    if (this.stopped) return;

    if (code === WS_CLOSE.unauthorized || code === WS_CLOSE.revoked) {
      this.options.logger.warn(`The server rejected this PC's credentials (${code} ${reason})`);
      this.stopped = true;
      this.setState('stopped', reason || null);
      this.options.onCredentialsRejected(code === WS_CLOSE.revoked ? 'revoked' : 'unauthorized');
      return;
    }

    let delay = backoffDelay(this.attempt, this.options.backoff ?? DEFAULT_BACKOFF);
    this.attempt += 1;
    if (code === WS_CLOSE.replaced) {
      // Another agent using the same credentials connected; do not fight over the slot.
      delay = Math.max(delay, this.options.replacedDelayMs ?? 30_000);
    }
    const detail = reason || (code === 1006 ? 'Connection lost' : `Closed (${code})`);
    this.options.logger.info(`Disconnected (${code}${reason ? ` ${reason}` : ''}); retrying in ${Math.round(delay / 1000)} s`);
    this.setState('offline', detail);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }
}
