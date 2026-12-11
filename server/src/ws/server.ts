import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  AGENT_WS_MAX_PAYLOAD_BYTES,
  CLIENT_WS_MAX_PAYLOAD_BYTES,
  WS_CLOSE,
  WS_PATHS,
} from '@pc-remote/shared';
import type { FastifyInstance } from 'fastify';
import { WebSocketServer } from 'ws';
import type { AppConfig } from '../config.ts';
import { FixedWindowLimiter } from '../lib/limiter.ts';
import { handleAgentSocket } from './agentSocket.ts';
import { handleClientSocket } from './clientSocket.ts';

/** Client address for an upgrade request, honouring X-Forwarded-For only behind a trusted proxy. */
export function upgradeClientIp(req: IncomingMessage, trustProxy: AppConfig['trustProxy']): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function reject(socket: Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/**
 * Attaches the two WebSocket endpoints to Fastify's HTTP server. Separate `ws` servers
 * give each endpoint its own payload limit (screenshots from agents can be several MB;
 * phones only ever send a small auth frame).
 */
export function attachWebSockets(app: FastifyInstance): void {
  const ctx = app.ctx;
  const { config } = ctx;
  const agentWss = new WebSocketServer({ noServer: true, maxPayload: AGENT_WS_MAX_PAYLOAD_BYTES });
  const clientWss = new WebSocketServer({ noServer: true, maxPayload: CLIENT_WS_MAX_PAYLOAD_BYTES });
  const limiter = new FixedWindowLimiter(config.rateLimits.wsConnect);
  const log = app.log.child({ component: 'ws' });

  app.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      reject(socket, 400, 'Bad Request');
      return;
    }
    const ip = upgradeClientIp(req, config.trustProxy);
    if (!limiter.hit(ip)) {
      reject(socket, 429, 'Too Many Requests');
      return;
    }

    if (pathname === WS_PATHS.agent) {
      agentWss.handleUpgrade(req, socket, head, (ws) => handleAgentSocket(ws, ctx, log));
      return;
    }
    if (pathname === WS_PATHS.client) {
      // Browsers always send Origin; refuse cross-site WebSocket hijacking attempts.
      const origin = req.headers.origin;
      if (!origin || !config.webOrigins.includes(origin)) {
        reject(socket, 403, 'Forbidden');
        return;
      }
      clientWss.handleUpgrade(req, socket, head, (ws) => handleClientSocket(ws, ctx, log));
      return;
    }
    reject(socket, 404, 'Not Found');
  });

  app.addHook('onClose', async () => {
    ctx.hub.closeAll(WS_CLOSE.goingAway, 'Server shutting down');
    await Promise.all([
      new Promise<void>((resolve) => agentWss.close(() => resolve())),
      new Promise<void>((resolve) => clientWss.close(() => resolve())),
    ]);
  });
}
