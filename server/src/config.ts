/**
 * Server configuration. Every value comes from environment variables (see .env.example);
 * secrets are never hard-coded for production.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import {
  COMMAND_RESULT_TIMEOUT_SECONDS,
  COMMAND_TTL_SECONDS,
  HEARTBEAT_INTERVAL_MS,
  PAIRING_CODE_TTL_SECONDS,
} from '@pc-remote/shared';

/** Insecure secret used only when NODE_ENV is development/test and JWT_SECRET is unset. */
export const DEV_JWT_SECRET = 'dev-only-insecure-secret-change-me-0123456789abcdef';

export interface RateLimitRule {
  max: number;
  windowMs: number;
}

export interface AppConfig {
  env: 'development' | 'production' | 'test';
  host: string;
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  /** Origins allowed by CORS and for phone WebSocket connections. */
  webOrigins: string[];
  /** Public URL of the phone app; used for QR codes and links shown by the agent. */
  publicWebUrl: string;
  serveWeb: boolean;
  webDistDir: string;
  trustProxy: boolean | number | string;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  prettyLogs: boolean;
  accessTokenTtlSeconds: number;
  refreshTokenTtlDays: number;
  /** A just-rotated refresh token may be replayed within this window (parallel tabs) without being treated as theft. */
  refreshReuseGraceSeconds: number;
  commandTtlSeconds: number;
  commandResultTimeoutSeconds: number;
  pairingCodeTtlSeconds: number;
  heartbeatIntervalMs: number;
  screenshotRetentionHours: number;
  cookieSecure: boolean;
  cookieSameSite: 'strict' | 'lax' | 'none';
  rateLimits: {
    signup: RateLimitRule;
    login: RateLimitRule;
    refresh: RateLimitRule;
    pairingConfirm: RateLimitRule;
    pairingCode: RateLimitRule;
    register: RateLimitRule;
    commands: RateLimitRule;
    unlock: RateLimitRule;
    wsConnect: RateLimitRule;
    general: RateLimitRule;
  };
}

const booleanish = z
  .enum(['true', 'false', '1', '0', 'yes', 'no', ''])
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

const int = (def: number, min = 0) => z.coerce.number().int().min(min).default(def);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  HOST: z.string().min(1).optional(),
  PORT: int(8080),
  DATABASE_URL: z.string().min(1).default('file:./dev.db'),
  JWT_SECRET: z.string().optional(),
  WEB_ORIGIN: z.string().optional(),
  // Set automatically by Render / Railway; used when WEB_ORIGIN is not set.
  RENDER_EXTERNAL_URL: z.string().optional(),
  RAILWAY_PUBLIC_DOMAIN: z.string().optional(),
  PUBLIC_WEB_URL: z.string().optional(),
  SERVE_WEB: booleanish.optional(),
  WEB_DIST_DIR: z.string().optional(),
  TRUST_PROXY: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  LOG_PRETTY: booleanish.optional(),
  ACCESS_TOKEN_TTL_SECONDS: int(900, 60),
  REFRESH_TOKEN_TTL_DAYS: int(30, 1),
  REFRESH_REUSE_GRACE_SECONDS: int(20),
  COMMAND_TTL_SECONDS: int(COMMAND_TTL_SECONDS, 1),
  COMMAND_RESULT_TIMEOUT_SECONDS: int(COMMAND_RESULT_TIMEOUT_SECONDS, 1),
  PAIRING_CODE_TTL_SECONDS: int(PAIRING_CODE_TTL_SECONDS, 10),
  HEARTBEAT_INTERVAL_MS: int(HEARTBEAT_INTERVAL_MS, 1000),
  SCREENSHOT_RETENTION_HOURS: int(24, 1),
  COOKIE_SECURE: booleanish.optional(),
  COOKIE_SAMESITE: z.enum(['strict', 'lax', 'none']).default('strict'),
  RATE_LIMIT_LOGIN_PER_MINUTE: int(10, 1),
  RATE_LIMIT_SIGNUP_PER_HOUR: int(20, 1),
  RATE_LIMIT_PAIRING_PER_MINUTE: int(5, 1),
  RATE_LIMIT_COMMANDS_PER_MINUTE: int(30, 1),
});

export class ConfigError extends Error {}

function parseTrustProxy(value: string | undefined): boolean | number | string {
  if (value === undefined || value === '' || value === 'false') return false;
  if (value === 'true') return true;
  if (/^\d+$/.test(value)) return Number(value);
  return value; // comma-separated list of trusted addresses/CIDRs
}

function normaliseOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`Invalid origin "${value}": must be http(s)`);
  }
  return url.origin;
}

/** True for addresses that only this computer can reach. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new ConfigError(`Invalid environment configuration: ${details}`);
  }
  const e = parsed.data;
  const isProd = e.NODE_ENV === 'production';

  let jwtSecret = e.JWT_SECRET;
  if (!jwtSecret) {
    if (isProd) throw new ConfigError('JWT_SECRET is required in production (use at least 32 random characters)');
    jwtSecret = DEV_JWT_SECRET;
  }
  if (jwtSecret.length < 32) throw new ConfigError('JWT_SECRET must be at least 32 characters long');
  if (isProd && jwtSecret === DEV_JWT_SECRET) throw new ConfigError('JWT_SECRET must not be the development default');

  // Development listens on this computer only. The built-in development secret is public, so
  // anyone who could reach the server could mint tokens with it: other hosts need a real secret.
  const host = e.HOST ?? (isProd ? '0.0.0.0' : '127.0.0.1');
  if (jwtSecret === DEV_JWT_SECRET && !isLoopbackHost(host)) {
    throw new ConfigError(
      `HOST=${host} makes the server reachable from other devices: set JWT_SECRET (32+ random characters) first`,
    );
  }

  // Render and Railway publish the service's public address, so a deploy works without WEB_ORIGIN.
  const platformUrl =
    e.RENDER_EXTERNAL_URL || (e.RAILWAY_PUBLIC_DOMAIN ? `https://${e.RAILWAY_PUBLIC_DOMAIN}` : undefined);
  const webOriginSetting = e.WEB_ORIGIN || platformUrl || (isProd ? undefined : 'http://localhost:5173');
  if (!webOriginSetting) {
    throw new ConfigError('WEB_ORIGIN is required in production: the https:// address people open on their phone');
  }

  let webOrigins: string[];
  try {
    webOrigins = webOriginSetting.split(',')
      .map((o) => o.trim())
      .filter(Boolean)
      .map(normaliseOrigin);
  } catch (err) {
    throw err instanceof ConfigError ? err : new ConfigError(`Invalid WEB_ORIGIN: ${String(err)}`);
  }
  if (webOrigins.length === 0) throw new ConfigError('WEB_ORIGIN must list at least one origin');

  let publicWebUrl = webOrigins[0] as string;
  if (e.PUBLIC_WEB_URL) {
    try {
      const u = new URL(e.PUBLIC_WEB_URL);
      publicWebUrl = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
    } catch {
      throw new ConfigError('PUBLIC_WEB_URL must be an absolute URL');
    }
  }

  // Production traffic must be encrypted (plain http is only accepted for this computer).
  if (isProd) {
    for (const [name, value] of [...webOrigins.map((o) => ['WEB_ORIGIN', o]), ['PUBLIC_WEB_URL', publicWebUrl]]) {
      const url = new URL(value as string);
      if (url.protocol !== 'https:' && !isLoopbackHost(url.hostname)) {
        throw new ConfigError(`${name} ${value} must use https:// in production`);
      }
    }
  }

  const cookieSameSite = e.COOKIE_SAMESITE;
  const cookieSecure = e.COOKIE_SECURE ?? isProd;
  if (cookieSameSite === 'none' && !cookieSecure) {
    throw new ConfigError('COOKIE_SAMESITE=none requires COOKIE_SECURE=true');
  }

  const minute = 60_000;
  return {
    env: e.NODE_ENV,
    host,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    jwtSecret,
    webOrigins,
    publicWebUrl,
    serveWeb: e.SERVE_WEB ?? false,
    webDistDir: path.resolve(e.WEB_DIST_DIR ?? path.join(process.cwd(), '..', 'web', 'dist')),
    trustProxy: parseTrustProxy(e.TRUST_PROXY),
    logLevel: e.LOG_LEVEL,
    prettyLogs: e.LOG_PRETTY ?? e.NODE_ENV === 'development',
    accessTokenTtlSeconds: e.ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlDays: e.REFRESH_TOKEN_TTL_DAYS,
    refreshReuseGraceSeconds: e.REFRESH_REUSE_GRACE_SECONDS,
    commandTtlSeconds: e.COMMAND_TTL_SECONDS,
    commandResultTimeoutSeconds: e.COMMAND_RESULT_TIMEOUT_SECONDS,
    pairingCodeTtlSeconds: e.PAIRING_CODE_TTL_SECONDS,
    heartbeatIntervalMs: e.HEARTBEAT_INTERVAL_MS,
    screenshotRetentionHours: e.SCREENSHOT_RETENTION_HOURS,
    cookieSecure,
    cookieSameSite,
    rateLimits: {
      signup: { max: e.RATE_LIMIT_SIGNUP_PER_HOUR, windowMs: 60 * minute },
      login: { max: e.RATE_LIMIT_LOGIN_PER_MINUTE, windowMs: minute },
      refresh: { max: 60, windowMs: minute },
      pairingConfirm: { max: e.RATE_LIMIT_PAIRING_PER_MINUTE, windowMs: minute },
      pairingCode: { max: 10, windowMs: minute },
      register: { max: 10, windowMs: minute },
      commands: { max: e.RATE_LIMIT_COMMANDS_PER_MINUTE, windowMs: minute },
      // The PC enforces the real lockout; this only stops a flood of requests.
      unlock: { max: 10, windowMs: minute },
      wsConnect: { max: 30, windowMs: minute },
      general: { max: 300, windowMs: minute },
    },
  };
}

/**
 * Loads KEY=VALUE pairs from the first .env file found (server dir, then repo root).
 * Variables already present in the environment take precedence.
 */
export function loadEnvFile(cwd = process.cwd()): string | null {
  for (const candidate of [path.join(cwd, '.env'), path.join(cwd, '..', '.env')]) {
    if (existsSync(candidate)) {
      const parsed = parseEnv(readFileSync(candidate, 'utf8'));
      for (const [key, value] of Object.entries(parsed)) {
        if (process.env[key] === undefined) process.env[key] = value;
      }
      return candidate;
    }
  }
  return null;
}
