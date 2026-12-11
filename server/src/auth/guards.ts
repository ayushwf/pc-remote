import type { FastifyReply, FastifyRequest } from 'fastify';
import type { UserAuth } from '../context.ts';
import type { Device } from '../generated/prisma/client.ts';
import { unauthorized } from '../lib/errors.ts';
import type { RequestMeta } from '../services/auth.ts';

function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1] ?? null;
}

/** Pre-handler: requires a valid user access token whose session is still active. */
export async function requireUser(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const token = bearerToken(request);
  if (!token) throw unauthorized();
  const claims = await request.server.ctx.services.auth.authenticate(token);
  request.userAuth = { userId: claims.userId, sessionId: claims.sessionId };
}

/** Pre-handler: requires a valid device token of a non-revoked device. */
export async function requireDevice(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const token = bearerToken(request);
  if (!token) throw unauthorized('Device token required');
  const device = await request.server.ctx.services.devices.authenticateToken(token);
  if (!device) throw unauthorized('Invalid or revoked device token');
  request.agentDevice = device;
}

export function getUser(request: FastifyRequest): UserAuth {
  if (!request.userAuth) throw unauthorized();
  return request.userAuth;
}

export function getDevice(request: FastifyRequest): Device {
  if (!request.agentDevice) throw unauthorized('Device token required');
  return request.agentDevice;
}

export function requestMeta(request: FastifyRequest): RequestMeta {
  const ua = request.headers['user-agent'];
  return { ip: request.ip ?? null, userAgent: typeof ua === 'string' ? ua : null };
}
