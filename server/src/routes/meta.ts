import type { PublicConfig } from '@pc-remote/shared';
import type { FastifyInstance } from 'fastify';
import { SERVER_VERSION } from '../version.ts';

export async function metaRoutes(app: FastifyInstance): Promise<void> {
  const { config, db, hub } = app.ctx;

  /** Liveness + database check (used by Docker/Render health checks). */
  app.get('/api/health', async (_request, reply) => {
    try {
      await db.$queryRawUnsafe('SELECT 1');
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
    return { status: 'ok', version: SERVER_VERSION, connections: hub.stats() };
  });

  app.get('/api/config', async (): Promise<PublicConfig> => {
    return {
      webUrl: config.publicWebUrl,
      serverVersion: SERVER_VERSION,
      commandTtlSeconds: config.commandTtlSeconds,
      pairingCodeTtlSeconds: config.pairingCodeTtlSeconds,
    };
  });
}
