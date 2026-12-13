/**
 * /ws/agent - the PC agent's outbound, long-lived connection.
 * First frame: { type: 'auth', token } with the device token. After that the agent sends
 * heartbeats (stats) and command results; the server pushes commands and pairing events.
 */
import {
  type AgentToServerMessage,
  agentToServerMessageSchema,
  type Feature,
  parseMessage,
  type PasscodeState,
  PROTOCOL_VERSION,
  type ScheduledState,
  WS_AUTH_TIMEOUT_MS,
  WS_CLOSE,
} from '@pc-remote/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { WebSocket } from 'ws';
import type { AppContext } from '../context.ts';
import { parseStoredStats } from '../services/dto.ts';
import type { AgentConnection } from './hub.ts';
import { startKeepAlive } from './keepalive.ts';
import { rawDataToText } from './rawData.ts';

interface StateChanges {
  features?: Feature[];
  keepAwake?: boolean;
  scheduled?: ScheduledState | null;
  passcode?: PasscodeState;
  unlockKey?: string | null;
  tabsSharing?: boolean;
}

export function handleAgentSocket(socket: WebSocket, ctx: AppContext, log: FastifyBaseLogger): void {
  const { hub, services, config, clock } = ctx;
  let conn: AgentConnection | null = null;
  let closed = false;
  // Frames are processed strictly in order (auth must finish before anything else).
  let queue: Promise<void> = Promise.resolve();

  const authTimer = setTimeout(() => socket.close(WS_CLOSE.authTimeout, 'Authentication timeout'), WS_AUTH_TIMEOUT_MS);
  const stopKeepAlive = startKeepAlive(socket);

  async function authenticate(message: Extract<AgentToServerMessage, { type: 'auth' }>): Promise<void> {
    const device = await services.devices.authenticateToken(message.token);
    if (closed) return;
    if (!device) {
      socket.close(WS_CLOSE.unauthorized, 'Invalid or revoked device token');
      return;
    }
    clearTimeout(authTimer);
    const protocol = Math.min(message.protocol ?? 1, PROTOCOL_VERSION);
    conn = {
      deviceId: device.id,
      userId: device.userId,
      socket,
      connectedAt: clock.now(),
      agentVersion: message.agentVersion,
      paused: message.paused ?? false,
      dryRun: message.dryRun ?? false,
      stats: parseStoredStats(device.lastStats),
      protocol,
      features: protocol >= 2 ? (message.features ?? []) : [],
      keepAwake: message.keepAwake ?? false,
      scheduled: message.scheduled ?? null,
      nowPlaying: null,
      passcode: protocol >= 2 ? message.passcode : undefined,
      unlockKey: protocol >= 2 ? message.unlockKey : undefined,
      tabsSharing: protocol >= 2 ? message.tabsSharing : undefined,
    };
    const previous = hub.addAgent(conn);
    if (previous && previous.socket !== socket) {
      previous.socket.close(WS_CLOSE.replaced, 'Replaced by a newer connection');
    }
    socket.send(
      JSON.stringify({
        type: 'auth_ok',
        deviceId: device.id,
        name: device.name,
        paired: device.pairedAt !== null,
        heartbeatIntervalMs: config.heartbeatIntervalMs,
        protocol: PROTOCOL_VERSION,
        serverTime: clock.now().getTime(),
      }),
    );
    log.info({ deviceId: device.id, protocol }, 'agent connected');
    await services.devices.markSeen(device.id, { force: true, agentVersion: message.agentVersion });
    if (protocol >= 2) {
      await services.devices.saveAgentState(device.id, {
        features: conn.features,
        keepAwake: conn.keepAwake,
        scheduled: conn.scheduled,
        ...(conn.passcode ? { passcode: conn.passcode } : {}),
        ...(conn.unlockKey !== undefined ? { unlockKey: conn.unlockKey } : {}),
        ...(conn.tabsSharing !== undefined ? { tabsSharing: conn.tabsSharing } : {}),
      });
    }
    await services.devices.publishStatus(device.id, device.userId);
    await services.commands.deliverPending(device.id);
  }

  async function handle(message: AgentToServerMessage): Promise<void> {
    if (!conn) {
      if (message.type !== 'auth') {
        socket.close(WS_CLOSE.unauthorized, 'Authenticate first');
        return;
      }
      await authenticate(message);
      return;
    }
    switch (message.type) {
      case 'auth':
        // Already authenticated; a second auth frame is a protocol violation.
        socket.close(WS_CLOSE.protocolError, 'Already authenticated');
        return;
      case 'heartbeat': {
        conn.stats = message.stats;
        conn.paused = message.paused;
        conn.dryRun = message.dryRun;
        const changed = applyStateChanges(conn, message);
        await services.devices.markSeen(conn.deviceId, { stats: message.stats });
        if (changed) await services.devices.saveAgentState(conn.deviceId, changed);
        await services.devices.publishStatus(conn.deviceId, conn.userId);
        return;
      }
      case 'command_result':
        await services.commands.handleResult(conn.deviceId, message);
        return;
      case 'media':
        if (conn.protocol < 2) return;
        conn.nowPlaying = message.nowPlaying;
        services.devices.publishMedia(conn.deviceId, conn.userId, message.nowPlaying);
        return;
      case 'activity': {
        if (conn.protocol < 2) return;
        const ids = await services.activity.record(conn.deviceId, conn.userId, message.events);
        await hub.sendToAgent(conn.deviceId, { type: 'activity_ack', ids });
        return;
      }
      case 'unlock_result':
        if (conn.protocol < 2) return;
        services.unlock.handleResult(conn.deviceId, message);
        return;
    }
  }

  /** Applies v2 state from a heartbeat; returns what changed (to store), or null. */
  function applyStateChanges(
    current: NonNullable<typeof conn>,
    message: Extract<AgentToServerMessage, { type: 'heartbeat' }>,
  ): StateChanges | null {
    if (current.protocol < 2) return null;
    const changed: StateChanges = {};
    if (message.features && message.features.join(',') !== current.features.join(',')) {
      current.features = message.features;
      changed.features = message.features;
    }
    if (message.keepAwake !== undefined && message.keepAwake !== current.keepAwake) {
      current.keepAwake = message.keepAwake;
      changed.keepAwake = message.keepAwake;
    }
    if (message.scheduled !== undefined && JSON.stringify(message.scheduled) !== JSON.stringify(current.scheduled)) {
      current.scheduled = message.scheduled;
      changed.scheduled = message.scheduled;
    }
    if (message.passcode !== undefined && JSON.stringify(message.passcode) !== JSON.stringify(current.passcode)) {
      current.passcode = message.passcode;
      changed.passcode = message.passcode;
    }
    if (message.unlockKey !== undefined && message.unlockKey !== current.unlockKey) {
      current.unlockKey = message.unlockKey;
      changed.unlockKey = message.unlockKey;
    }
    if (message.tabsSharing !== undefined && message.tabsSharing !== current.tabsSharing) {
      current.tabsSharing = message.tabsSharing;
      changed.tabsSharing = message.tabsSharing;
    }
    return Object.keys(changed).length > 0 ? changed : null;
  }

  socket.on('message', (data, isBinary) => {
    if (isBinary) {
      socket.close(WS_CLOSE.protocolError, 'Binary frames are not supported');
      return;
    }
    const text = rawDataToText(data);
    const message = parseMessage(agentToServerMessageSchema, text);
    if (!message) {
      // Before authentication anything unexpected ends the connection. Afterwards an unknown
      // message (e.g. from a newer PC version) is ignored, so newer PCs keep working.
      if (!conn) socket.close(WS_CLOSE.protocolError, 'Invalid message');
      else log.debug({ deviceId: conn.deviceId }, 'ignored an unrecognised agent message');
      return;
    }
    queue = queue
      .then(() => handle(message))
      .catch((err: unknown) => {
        log.error({ err }, 'agent message handling failed');
        socket.close(1011, 'Internal error');
      });
  });

  socket.on('close', () => {
    closed = true;
    clearTimeout(authTimer);
    stopKeepAlive();
    const current = conn;
    if (current && hub.removeAgent(current)) {
      log.info({ deviceId: current.deviceId }, 'agent disconnected');
      services.unlock.failDevice(current.deviceId);
      if (current.nowPlaying) services.devices.publishMedia(current.deviceId, current.userId, null);
      void services.devices
        .markSeen(current.deviceId, { force: true })
        .then(() => services.devices.publishStatus(current.deviceId, current.userId))
        .catch((err: unknown) => log.error({ err }, 'failed to record agent disconnect'));
    }
  });

  socket.on('error', (err) => log.warn({ err }, 'agent socket error'));
}
