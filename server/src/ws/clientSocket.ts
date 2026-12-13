/**
 * /ws/client - the phone app's live event stream.
 * First frame: { type: 'auth', accessToken }. The socket is closed (4001) when the access
 * token expires or the session is revoked; the app refreshes its token and reconnects.
 */
import {
  clientToServerMessageSchema,
  parseMessage,
  type ServerToClientMessage,
  WS_AUTH_TIMEOUT_MS,
  WS_CLOSE,
} from '@pc-remote/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { WebSocket } from 'ws';
import type { AppContext } from '../context.ts';
import { HttpError } from '../lib/errors.ts';
import type { ClientConnection } from './hub.ts';
import { startKeepAlive } from './keepalive.ts';
import { rawDataToText } from './rawData.ts';

function send(socket: WebSocket, message: ServerToClientMessage): void {
  socket.send(JSON.stringify(message));
}

export function handleClientSocket(socket: WebSocket, ctx: AppContext, log: FastifyBaseLogger): void {
  const { hub, services, clock } = ctx;
  let conn: ClientConnection | null = null;
  let authenticating = false;
  let closed = false;
  let expiryTimer: NodeJS.Timeout | undefined;

  const authTimer = setTimeout(() => socket.close(WS_CLOSE.authTimeout, 'Authentication timeout'), WS_AUTH_TIMEOUT_MS);
  const stopKeepAlive = startKeepAlive(socket);

  async function authenticate(accessToken: string): Promise<void> {
    let claims;
    try {
      claims = await services.auth.authenticate(accessToken);
    } catch (err) {
      if (err instanceof HttpError) {
        socket.close(WS_CLOSE.unauthorized, err.code === 'token_expired' ? 'Token expired' : 'Unauthorized');
        return;
      }
      throw err;
    }
    if (closed) return;
    clearTimeout(authTimer);
    conn = { userId: claims.userId, sessionId: claims.sessionId, socket };
    hub.addClient(conn);
    // Close exactly when the access token expires; the app refreshes and reconnects.
    const msLeft = Math.max(0, claims.expiresAt.getTime() - clock.now().getTime());
    expiryTimer = setTimeout(() => socket.close(WS_CLOSE.unauthorized, 'Token expired'), msLeft);
    expiryTimer.unref();

    send(socket, { type: 'auth_ok', userId: claims.userId });
    // Initial snapshot so the dashboard is correct without waiting for heartbeats.
    for (const device of await services.devices.listForUser(claims.userId)) {
      send(socket, {
        type: 'device_status',
        deviceId: device.id,
        online: device.online,
        paused: device.paused,
        dryRun: device.dryRun,
        lastSeenAt: device.lastSeenAt,
        stats: device.stats,
        features: device.features,
        keepAwake: device.keepAwake,
        scheduled: device.scheduled,
        // The PC's current unlock key too: a phone that reconnects must not keep an old one.
        passcode: device.passcode,
        unlockKey: device.unlockKey,
        tabsSharing: device.tabsSharing,
      });
      if (device.nowPlaying) send(socket, { type: 'device_media', deviceId: device.id, nowPlaying: device.nowPlaying });
    }
  }

  socket.on('message', (data, isBinary) => {
    if (isBinary || conn || authenticating) {
      // Phones only ever send a single auth frame.
      socket.close(WS_CLOSE.protocolError, 'Unexpected message');
      return;
    }
    const text = rawDataToText(data);
    const message = parseMessage(clientToServerMessageSchema, text);
    if (!message) {
      socket.close(WS_CLOSE.protocolError, 'Invalid message');
      return;
    }
    authenticating = true;
    authenticate(message.accessToken)
      .catch((err: unknown) => {
        log.error({ err }, 'client socket authentication failed');
        socket.close(1011, 'Internal error');
      })
      .finally(() => {
        authenticating = false;
      });
  });

  socket.on('close', () => {
    closed = true;
    clearTimeout(authTimer);
    if (expiryTimer) clearTimeout(expiryTimer);
    stopKeepAlive();
    if (conn) hub.removeClient(conn);
  });

  socket.on('error', (err) => log.warn({ err }, 'client socket error'));
}
