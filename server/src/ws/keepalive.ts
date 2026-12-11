import type { WebSocket } from 'ws';

export const PING_INTERVAL_MS = 30_000;

/**
 * Pings the peer periodically and terminates the socket if the previous ping got no pong.
 * Detects half-open connections (e.g. a PC that lost power) within ~2 intervals.
 */
export function startKeepAlive(socket: WebSocket, intervalMs = PING_INTERVAL_MS): () => void {
  let alive = true;
  socket.on('pong', () => {
    alive = true;
  });
  const timer = setInterval(() => {
    if (!alive) {
      socket.terminate();
      return;
    }
    alive = false;
    try {
      socket.ping();
    } catch {
      socket.terminate();
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
