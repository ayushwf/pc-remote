/**
 * In-memory registry of live WebSocket connections.
 *
 * NOTE: because this lives in process memory, the server must run as a single
 * instance (see README "Scaling"). Every agent and phone socket of a user must
 * terminate on the same process for relaying to work.
 */
import type {
  Feature,
  NowPlaying,
  PasscodeState,
  ScheduledState,
  ServerToAgentMessage,
  ServerToClientMessage,
  SystemStats,
} from '@pc-remote/shared';
import { WebSocket } from 'ws';

export interface AgentConnection {
  readonly deviceId: string;
  readonly userId: string;
  readonly socket: WebSocket;
  readonly connectedAt: Date;
  agentVersion: string;
  paused: boolean;
  dryRun: boolean;
  stats: SystemStats | null;
  /** Protocol the agent speaks (1 = v1 agent, 2 = v2). */
  protocol: number;
  features: Feature[];
  keepAwake: boolean;
  scheduled: ScheduledState | null;
  nowPlaying: NowPlaying | null;
  /** v2 passcode state and unlock key (undefined: not reported, e.g. a v1 PC). */
  passcode: PasscodeState | null | undefined;
  unlockKey: string | null | undefined;
  /** undefined: not reported (v1 or an older v2 PC). */
  tabsSharing: boolean | undefined;
}

export interface ClientConnection {
  readonly userId: string;
  readonly sessionId: string;
  readonly socket: WebSocket;
}

export interface LiveStatus {
  online: boolean;
  paused: boolean;
  dryRun: boolean;
  stats: SystemStats | null;
  /** v2 state; null when the PC is offline (the stored state is used instead). */
  features: Feature[] | null;
  keepAwake: boolean | null;
  scheduled: ScheduledState | null | undefined;
  nowPlaying: NowPlaying | null;
  /** undefined: use the stored state. */
  passcode: PasscodeState | null | undefined;
  unlockKey: string | null | undefined;
  tabsSharing: boolean | undefined;
}

function sendJson(socket: WebSocket, message: unknown): Promise<boolean> {
  return new Promise((resolve) => {
    if (socket.readyState !== WebSocket.OPEN) {
      resolve(false);
      return;
    }
    socket.send(JSON.stringify(message), (err) => resolve(!err));
  });
}

export class Hub {
  private readonly agents = new Map<string, AgentConnection>();
  private readonly clients = new Map<string, Set<ClientConnection>>();

  // ----- agents -------------------------------------------------------------

  /** Registers an agent connection; returns the connection it replaced, if any. */
  addAgent(conn: AgentConnection): AgentConnection | undefined {
    const previous = this.agents.get(conn.deviceId);
    this.agents.set(conn.deviceId, conn);
    return previous;
  }

  /** Removes the connection only if it is still the current one for its device. */
  removeAgent(conn: AgentConnection): boolean {
    if (this.agents.get(conn.deviceId) !== conn) return false;
    this.agents.delete(conn.deviceId);
    return true;
  }

  getAgent(deviceId: string): AgentConnection | undefined {
    return this.agents.get(deviceId);
  }

  liveStatus(deviceId: string): LiveStatus {
    const conn = this.agents.get(deviceId);
    if (!conn) {
      return {
        online: false,
        paused: false,
        dryRun: false,
        stats: null,
        features: null,
        keepAwake: null,
        scheduled: undefined,
        nowPlaying: null,
        passcode: undefined,
        unlockKey: undefined,
        tabsSharing: undefined,
      };
    }
    return {
      online: true,
      paused: conn.paused,
      dryRun: conn.dryRun,
      stats: conn.stats,
      features: conn.protocol >= 2 ? conn.features : [],
      keepAwake: conn.keepAwake,
      scheduled: conn.scheduled,
      nowPlaying: conn.nowPlaying,
      passcode: conn.passcode,
      unlockKey: conn.unlockKey,
      tabsSharing: conn.tabsSharing,
    };
  }

  sendToAgent(deviceId: string, message: ServerToAgentMessage): Promise<boolean> {
    const conn = this.agents.get(deviceId);
    return conn ? sendJson(conn.socket, message) : Promise.resolve(false);
  }

  closeAgent(deviceId: string, code: number, reason: string): void {
    const conn = this.agents.get(deviceId);
    if (!conn) return;
    this.agents.delete(deviceId);
    conn.socket.close(code, reason);
  }

  // ----- phone clients -------------------------------------------------------

  addClient(conn: ClientConnection): void {
    let set = this.clients.get(conn.userId);
    if (!set) {
      set = new Set();
      this.clients.set(conn.userId, set);
    }
    set.add(conn);
  }

  removeClient(conn: ClientConnection): void {
    const set = this.clients.get(conn.userId);
    if (!set) return;
    set.delete(conn);
    if (set.size === 0) this.clients.delete(conn.userId);
  }

  /** Sends an event to every open phone socket of one user (and nobody else). */
  broadcastToUser(userId: string, message: ServerToClientMessage): void {
    const set = this.clients.get(userId);
    if (!set) return;
    for (const conn of set) void sendJson(conn.socket, message);
  }

  closeClientsOfSession(sessionId: string, code: number, reason: string): void {
    for (const set of this.clients.values()) {
      for (const conn of set) {
        if (conn.sessionId === sessionId) conn.socket.close(code, reason);
      }
    }
  }

  closeClientsOfUser(userId: string, code: number, reason: string): void {
    for (const conn of this.clients.get(userId) ?? []) conn.socket.close(code, reason);
  }

  closeAll(code: number, reason: string): void {
    for (const conn of this.agents.values()) conn.socket.close(code, reason);
    for (const set of this.clients.values()) for (const conn of set) conn.socket.close(code, reason);
    this.agents.clear();
    this.clients.clear();
  }

  stats(): { agents: number; clients: number } {
    let clients = 0;
    for (const set of this.clients.values()) clients += set.size;
    return { agents: this.agents.size, clients };
  }
}
