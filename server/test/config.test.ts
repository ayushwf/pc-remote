import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { toPostgresSchema } from '../scripts/schema-sync.ts';
import { ConfigError, DEV_JWT_SECRET, isLoopbackHost, loadConfig } from '../src/config.ts';

const SECRET = 'a'.repeat(48);

describe('loadConfig', () => {
  it('uses safe defaults for development', () => {
    const config = loadConfig({});
    expect(config.env).toBe('development');
    expect(config.jwtSecret).toBe(DEV_JWT_SECRET);
    expect(config.commandTtlSeconds).toBe(60);
    expect(config.pairingCodeTtlSeconds).toBe(300);
    expect(config.cookieSecure).toBe(false);
    expect(config.webOrigins).toEqual(['http://localhost:5173']);
    expect(config.host).toBe('127.0.0.1');
  });

  it('listens on all interfaces in production, and never with the public development secret', () => {
    expect(loadConfig({ NODE_ENV: 'production', JWT_SECRET: SECRET, WEB_ORIGIN: 'https://r.example.com' }).host).toBe('0.0.0.0');
    expect(() => loadConfig({ HOST: '0.0.0.0' })).toThrow(/set JWT_SECRET/);
    expect(() => loadConfig({ HOST: '192.168.1.20' })).toThrow(/set JWT_SECRET/);
    expect(loadConfig({ HOST: '0.0.0.0', JWT_SECRET: SECRET }).host).toBe('0.0.0.0');
    expect(loadConfig({ HOST: 'localhost' }).host).toBe('localhost');
    expect(['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]'].every(isLoopbackHost)).toBe(true);
    expect(['0.0.0.0', '::', '192.168.1.20', 'example.com', '127.0.0.1.example.com'].some(isLoopbackHost)).toBe(false);
  });

  it('requires an https web origin in production, or takes it from Render / Railway', () => {
    const prod = { NODE_ENV: 'production', JWT_SECRET: SECRET } as const;
    expect(() => loadConfig(prod)).toThrow(/WEB_ORIGIN is required/);
    expect(() => loadConfig({ ...prod, WEB_ORIGIN: 'http://remote.example.com' })).toThrow(/must use https/);
    expect(() =>
      loadConfig({ ...prod, WEB_ORIGIN: 'https://remote.example.com', PUBLIC_WEB_URL: 'http://remote.example.com' }),
    ).toThrow(/PUBLIC_WEB_URL .* must use https/);
    // Plain http is fine on this computer (e.g. trying the Docker image locally).
    expect(loadConfig({ ...prod, WEB_ORIGIN: 'http://localhost:8080' }).webOrigins).toEqual(['http://localhost:8080']);

    const render = loadConfig({ ...prod, RENDER_EXTERNAL_URL: 'https://pc-remote.onrender.com' });
    expect(render.webOrigins).toEqual(['https://pc-remote.onrender.com']);
    expect(render.publicWebUrl).toBe('https://pc-remote.onrender.com');
    const railway = loadConfig({ ...prod, RAILWAY_PUBLIC_DOMAIN: 'pc-remote-production.up.railway.app' });
    expect(railway.webOrigins).toEqual(['https://pc-remote-production.up.railway.app']);
    // An explicit WEB_ORIGIN (e.g. a custom domain) wins.
    expect(
      loadConfig({ ...prod, WEB_ORIGIN: 'https://remote.example.com', RENDER_EXTERNAL_URL: 'https://x.onrender.com' })
        .webOrigins,
    ).toEqual(['https://remote.example.com']);
  });

  it('requires a strong JWT secret in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(ConfigError);
    expect(() => loadConfig({ NODE_ENV: 'production', JWT_SECRET: 'short' })).toThrow(/32 characters/);
    expect(() => loadConfig({ NODE_ENV: 'production', JWT_SECRET: DEV_JWT_SECRET })).toThrow(ConfigError);
    const prod = loadConfig({ NODE_ENV: 'production', JWT_SECRET: SECRET, WEB_ORIGIN: 'https://remote.example.com' });
    expect(prod.cookieSecure).toBe(true);
  });

  it('parses origins and the public web URL', () => {
    const config = loadConfig({
      WEB_ORIGIN: 'https://a.example.com/, https://b.example.com',
      PUBLIC_WEB_URL: 'https://a.example.com/app/',
    });
    expect(config.webOrigins).toEqual(['https://a.example.com', 'https://b.example.com']);
    expect(config.publicWebUrl).toBe('https://a.example.com/app');
    expect(() => loadConfig({ WEB_ORIGIN: 'ftp://x.example.com' })).toThrow(ConfigError);
  });

  it('refuses SameSite=None cookies without Secure', () => {
    expect(() => loadConfig({ COOKIE_SAMESITE: 'none' })).toThrow(/COOKIE_SECURE/);
    expect(loadConfig({ COOKIE_SAMESITE: 'none', COOKIE_SECURE: 'true' }).cookieSameSite).toBe('none');
  });

  it('parses TRUST_PROXY', () => {
    expect(loadConfig({ TRUST_PROXY: 'true' }).trustProxy).toBe(true);
    expect(loadConfig({ TRUST_PROXY: '1' }).trustProxy).toBe(1);
    expect(loadConfig({ TRUST_PROXY: '10.0.0.0/8' }).trustProxy).toBe('10.0.0.0/8');
    expect(loadConfig({}).trustProxy).toBe(false);
  });
});

describe('database schemas', () => {
  it('keeps the PostgreSQL schema in sync with the SQLite schema', () => {
    const dir = path.resolve(import.meta.dirname, '..', 'prisma');
    const sqlite = readFileSync(path.join(dir, 'schema.prisma'), 'utf8');
    const postgres = readFileSync(path.join(dir, 'postgres', 'schema.prisma'), 'utf8').replace(/\r\n/g, '\n');
    expect(postgres).toBe(toPostgresSchema(sqlite));
  });
});
