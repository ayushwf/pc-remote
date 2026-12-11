/**
 * /ws/agent - the PC agent's outbound, long-lived connection.
 * First frame: { type: 'auth', token } with the device token. After that the agent sends
 * heartbeats (stats) and command results; the server pushes commands and pairing events.
 */
import {
  type AgentToServerMessage,
  agentToServerMessageSchema,
  parseMessage,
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
    conn = {
      deviceId: device.id,
      userId: device.userId,
      socket,
      connectedAt: clock.now(),
      agentVersion: message.agentVersion,
      paused: message.paused ?? false,
      dryRun: message.dryRun ?? false,
      stats: parseStoredStats(device.lastStats),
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
      }),
    );
    log.info({ deviceId: device.id }, 'agent connected');
    await services.devices.markSeen(device.id, { force: true, agentVersion: message.agentVersion });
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
      case 'heartbeat':
        conn.stats = message.stats;
        conn.paused = message.paused;
        conn.dryRun = message.dryRun;
        await services.devices.markSeen(conn.deviceId, { stats: message.stats });
        await services.devices.publishStatus(conn.deviceId, conn.userId);
        return;
      case 'command_result':
        await services.commands.handleResult(conn.deviceId, message);
        return;
    }
  }

  socket.on('message', (data, isBinary) => {
    if (isBinary) {
      socket.close(WS_CLOSE.protocolError, 'Binary frames are not supported');
      return;
    }
    const text = rawDataToText(data);
    const message = parseMessage(agentToServerMessageSchema, text);
    if (!message) {
      socket.close(WS_CLOSE.protocolError, 'Invalid message');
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
      void services.devices
        .markSeen(current.deviceId, { force: true })
        .then(() => services.devices.publishStatus(current.deviceId, current.userId))
        .catch((err: unknown) => log.error({ err }, 'failed to record agent disconnect'));
    }
  });

  socket.on('error', (err) => log.warn({ err }, 'agent socket error'));
}
