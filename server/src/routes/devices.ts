import {
  idSchema,
  parseCommandRequest,
  renameDeviceRequestSchema,
  sendCommandBodySchema,
  unlockRequestSchema,
  unlockTokenSchema,
} from '@pc-remote/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getUser, requestMeta, requireUser } from '../auth/guards.ts';
import { notFound, parseOrThrow, validationError } from '../lib/errors.ts';
import { limitAfterAuth } from '../lib/rateLimit.ts';

const idParams = z.object({ id: z.string() });
const historyQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) });
const activityQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(100) });

/** Ids that are not UUIDs cannot exist; answer 404 exactly like an unknown/foreign id. */
function parseId(params: unknown, what: string): string {
  const { id } = parseOrThrow(idParams, params);
  if (!idSchema.safeParse(id).success) throw notFound(`${what} not found`);
  return id;
}

/** Phone-facing device and command endpoints. Every query is scoped to the caller's user id. */
export async function deviceRoutes(app: FastifyInstance): Promise<void> {
  const { services, config } = app.ctx;
  const commandLimit = limitAfterAuth(config.rateLimits.commands, (request) => request.userAuth?.userId);
  const unlockLimit = limitAfterAuth(config.rateLimits.unlock, (request) => request.userAuth?.userId);

  app.get('/api/devices', { preHandler: requireUser }, async (request) => {
    return { devices: await services.devices.listForUser(getUser(request).userId) };
  });

  app.get('/api/devices/:id', { preHandler: requireUser }, async (request) => {
    const device = await services.devices.getOwned(getUser(request).userId, parseId(request.params, 'Device'));
    return { device: services.devices.toDto(device) };
  });

  app.patch('/api/devices/:id', { preHandler: requireUser }, async (request) => {
    const { name } = parseOrThrow(renameDeviceRequestSchema, request.body);
    const device = await services.devices.getOwned(getUser(request).userId, parseId(request.params, 'Device'));
    return { device: await services.devices.rename(device, name, { ...requestMeta(request), actor: 'user' }) };
  });

  app.delete('/api/devices/:id', { preHandler: requireUser }, async (request, reply) => {
    const device = await services.devices.getOwned(getUser(request).userId, parseId(request.params, 'Device'));
    await services.devices.revoke(device, { ...requestMeta(request), actor: 'user' });
    return reply.code(204).send();
  });

  app.post('/api/devices/:id/commands', { preHandler: requireUser, config: commandLimit }, async (request, reply) => {
    const deviceId = parseId(request.params, 'Device');
    const parsed = parseCommandRequest(request.body);
    if (!parsed.ok) throw validationError(parsed.error);
    // The unlock token is passed to the PC (which checks it) and never stored.
    const { unlockToken } = parseOrThrow(sendCommandBodySchema, request.body);
    if (unlockToken !== undefined && !unlockTokenSchema.safeParse(unlockToken).success) throw validationError('Invalid unlock token');
    const user = getUser(request);
    const command = await services.commands.create(user.userId, deviceId, parsed.value, requestMeta(request), {
      sessionId: user.sessionId,
      token: unlockToken ?? null,
    });
    return reply.code(202).send({ command });
  });

  // v2: end-to-end encrypted passcode check, answered by the PC itself.
  app.post('/api/devices/:id/unlock', { preHandler: requireUser, config: unlockLimit }, async (request) => {
    const deviceId = parseId(request.params, 'Device');
    const body = parseOrThrow(unlockRequestSchema, request.body);
    const user = getUser(request);
    const sealed = await services.unlock.unlock({ userId: user.userId, sessionId: user.sessionId }, deviceId, body, requestMeta(request));
    return { sealed };
  });

  app.get('/api/devices/:id/commands', { preHandler: requireUser }, async (request) => {
    const deviceId = parseId(request.params, 'Device');
    const { limit } = parseOrThrow(historyQuery, request.query);
    return { commands: await services.commands.listForDevice(getUser(request).userId, deviceId, limit) };
  });

  app.get('/api/devices/:id/activity', { preHandler: requireUser }, async (request) => {
    const deviceId = parseId(request.params, 'Device');
    const { limit } = parseOrThrow(activityQuery, request.query);
    return { events: await services.activity.listForDevice(getUser(request).userId, deviceId, limit) };
  });

  app.get('/api/commands/:id', { preHandler: requireUser }, async (request) => {
    const commandId = parseId(request.params, 'Command');
    return { command: await services.commands.getForUser(getUser(request).userId, commandId) };
  });

  app.get('/api/commands/:id/screenshot', { preHandler: requireUser }, async (request, reply) => {
    const commandId = parseId(request.params, 'Screenshot');
    const shot = await services.commands.getScreenshot(getUser(request).userId, commandId);
    return reply
      .header('content-type', shot.mime)
      .header('cache-control', 'private, no-store')
      .header('content-disposition', 'inline')
      .send(shot.data);
  });
}
