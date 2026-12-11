import { type AgentSelfResponse, registerDeviceRequestSchema, renameDeviceRequestSchema } from '@pc-remote/shared';
import type { FastifyInstance } from 'fastify';
import { getDevice, getUser, requestMeta, requireDevice, requireUser } from '../auth/guards.ts';
import type { Device } from '../generated/prisma/client.ts';
import { parseOrThrow } from '../lib/errors.ts';
import { limitAfterAuth } from '../lib/rateLimit.ts';

function toSelf(device: Pick<Device, 'id' | 'name' | 'pairedAt'>): AgentSelfResponse {
  return {
    id: device.id,
    name: device.name,
    paired: device.pairedAt !== null,
    pairedAt: device.pairedAt?.toISOString() ?? null,
  };
}

/** Endpoints used by the PC agent. Registration needs the user's token; the rest the device token. */
export async function agentRoutes(app: FastifyInstance): Promise<void> {
  const { services, config } = app.ctx;
  const registerLimit = limitAfterAuth(config.rateLimits.register, (request) => request.userAuth?.userId);
  const pairingCodeLimit = limitAfterAuth(config.rateLimits.pairingCode, (request) => request.agentDevice?.id);

  app.post('/api/agent/register', { preHandler: requireUser, config: registerLimit }, async (request, reply) => {
    const body = parseOrThrow(registerDeviceRequestSchema, request.body);
    const result = await services.devices.register(getUser(request).userId, body, requestMeta(request));
    return reply.code(201).send(result);
  });

  app.get('/api/agent/me', { preHandler: requireDevice }, async (request) => {
    return toSelf(getDevice(request));
  });

  app.patch('/api/agent/me', { preHandler: requireDevice }, async (request) => {
    const { name } = parseOrThrow(renameDeviceRequestSchema, request.body);
    const device = getDevice(request);
    await services.devices.rename(device, name, { ...requestMeta(request), actor: 'agent' });
    return toSelf({ ...device, name });
  });

  /** "Log out" on the PC: the device revokes itself (token invalidated, removed from the phone). */
  app.delete('/api/agent/me', { preHandler: requireDevice }, async (request, reply) => {
    await services.devices.revoke(getDevice(request), { ...requestMeta(request), actor: 'agent' });
    return reply.code(204).send();
  });

  app.post('/api/agent/pairing-code', { preHandler: requireDevice, config: pairingCodeLimit }, async (request, reply) => {
    const code = await services.pairing.createCode(getDevice(request), requestMeta(request));
    return reply.code(201).send(code);
  });
}
