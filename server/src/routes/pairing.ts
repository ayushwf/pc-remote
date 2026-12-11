import { pairingConfirmRequestSchema } from '@pc-remote/shared';
import type { FastifyInstance } from 'fastify';
import { getUser, requestMeta, requireUser } from '../auth/guards.ts';
import { parseOrThrow } from '../lib/errors.ts';
import { limitAfterAuth } from '../lib/rateLimit.ts';

export async function pairingRoutes(app: FastifyInstance): Promise<void> {
  const { services, config } = app.ctx;
  // Attempts are limited per account (after authentication) to stop code guessing.
  const attemptLimit = limitAfterAuth(config.rateLimits.pairingConfirm, (request) => request.userAuth?.userId);

  app.post('/api/pairing/confirm', { preHandler: requireUser, config: attemptLimit }, async (request) => {
    const { code } = parseOrThrow(pairingConfirmRequestSchema, request.body);
    const device = await services.pairing.confirm(getUser(request).userId, code, requestMeta(request));
    return { device };
  });
}
