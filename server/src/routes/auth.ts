import {
  type AuthResponse,
  CLIENT_HEADER,
  loginRequestSchema,
  REFRESH_COOKIE_NAME,
  signupRequestSchema,
} from '@pc-remote/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getUser, requestMeta, requireUser } from '../auth/guards.ts';
import { HttpError, parseOrThrow } from '../lib/errors.ts';
import { limitPerIp } from '../lib/rateLimit.ts';
import type { IssuedSession } from '../services/auth.ts';

export const REFRESH_COOKIE = REFRESH_COOKIE_NAME;
const REFRESH_COOKIE_PATH = '/api/auth';

function toAuthResponse(session: IssuedSession): AuthResponse {
  return {
    user: session.user,
    accessToken: session.accessToken,
    accessTokenExpiresAt: session.accessTokenExpiresAt.toISOString(),
  };
}

/**
 * Cookie-authenticated endpoints must carry a custom header. Cross-site requests cannot add
 * custom headers without a CORS preflight (which only the configured web origin passes),
 * so this blocks CSRF in addition to SameSite cookies.
 */
function requireClientHeader(request: FastifyRequest): void {
  if (!request.headers[CLIENT_HEADER]) {
    throw new HttpError(403, 'forbidden', `Missing ${CLIENT_HEADER} header`);
  }
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const { config, services } = app.ctx;
  const limits = config.rateLimits;

  const setRefreshCookie = (reply: FastifyReply, session: IssuedSession) => {
    reply.setCookie(REFRESH_COOKIE, session.refreshToken, {
      httpOnly: true,
      secure: config.cookieSecure,
      sameSite: config.cookieSameSite,
      path: REFRESH_COOKIE_PATH,
      expires: session.refreshTokenExpiresAt,
    });
  };
  const clearRefreshCookie = (reply: FastifyReply) => {
    reply.clearCookie(REFRESH_COOKIE, {
      httpOnly: true,
      secure: config.cookieSecure,
      sameSite: config.cookieSameSite,
      path: REFRESH_COOKIE_PATH,
    });
  };

  app.post(
    '/api/auth/signup',
    { config: limitPerIp(limits.signup) },
    async (request, reply) => {
      const body = parseOrThrow(signupRequestSchema, request.body);
      const session = await services.auth.signup(body, requestMeta(request));
      setRefreshCookie(reply, session);
      return reply.code(201).send(toAuthResponse(session));
    },
  );

  app.post(
    '/api/auth/login',
    { config: limitPerIp(limits.login) },
    async (request, reply) => {
      const body = parseOrThrow(loginRequestSchema, request.body);
      const session = await services.auth.login(body, requestMeta(request));
      setRefreshCookie(reply, session);
      return reply.send(toAuthResponse(session));
    },
  );

  app.post(
    '/api/auth/refresh',
    { config: limitPerIp(limits.refresh) },
    async (request, reply) => {
      requireClientHeader(request);
      try {
        const session = await services.auth.refresh(request.cookies[REFRESH_COOKIE], requestMeta(request));
        setRefreshCookie(reply, session);
        return reply.send(toAuthResponse(session));
      } catch (err) {
        clearRefreshCookie(reply);
        throw err;
      }
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    requireClientHeader(request);
    await services.auth.logout(request.cookies[REFRESH_COOKIE], requestMeta(request));
    clearRefreshCookie(reply);
    return reply.code(204).send();
  });

  app.post('/api/auth/logout-all', { preHandler: requireUser }, async (request, reply) => {
    await services.auth.logoutAll(getUser(request).userId, requestMeta(request));
    clearRefreshCookie(reply);
    return reply.code(204).send();
  });

  app.get('/api/auth/me', { preHandler: requireUser }, async (request) => {
    return { user: await services.auth.getUser(getUser(request).userId) };
  });
}
