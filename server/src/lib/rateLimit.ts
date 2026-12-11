import type { RateLimitOptions } from '@fastify/rate-limit';
import type { FastifyRequest } from 'fastify';
import type { RateLimitRule } from '../config.ts';

/**
 * Route-level rate limit that runs in the pre-handler phase, i.e. after the route's
 * authentication pre-handler, so it can be keyed per account or per device instead of per IP.
 * (A route-level limit replaces the global per-IP limit for that route.)
 */
export function limitAfterAuth(
  rule: RateLimitRule,
  key: (request: FastifyRequest) => string | undefined,
): { rateLimit: RateLimitOptions } {
  return {
    rateLimit: {
      max: rule.max,
      timeWindow: rule.windowMs,
      hook: 'preHandler',
      keyGenerator: (request) => key(request) ?? request.ip,
    },
  };
}

/** Route-level per-IP limit (for unauthenticated endpoints such as login/signup). */
export function limitPerIp(rule: RateLimitRule): { rateLimit: RateLimitOptions } {
  return { rateLimit: { max: rule.max, timeWindow: rule.windowMs } };
}
