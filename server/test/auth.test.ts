import { CLIENT_HEADER } from '@pc-remote/shared';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bearer,
  createTestServer,
  PASSWORD,
  refreshCookieFrom,
  signup,
  type TestServer,
  uniqueEmail,
} from './helpers.ts';

let server: TestServer;
afterEach(async () => {
  await server?.close();
});

const me = (token: string) => server.app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(token) });
const refresh = (refreshToken?: string, withHeader = true) =>
  server.app.inject({
    method: 'POST',
    url: '/api/auth/refresh',
    headers: withHeader ? { [CLIENT_HEADER]: 'web' } : {},
    cookies: refreshToken ? { pcr_refresh: refreshToken } : {},
  });

describe('signup', () => {
  it('creates an account, returns an access token and sets an HttpOnly refresh cookie', async () => {
    server = await createTestServer();
    const email = uniqueEmail();
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email: `  ${email.toUpperCase()} `, password: PASSWORD },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<{ user: { email: string }; accessToken: string }>();
    expect(body.user.email).toBe(email); // trimmed + lower-cased
    expect(body.accessToken.split('.')).toHaveLength(3);

    const cookie = res.cookies.find((c) => c.name === 'pcr_refresh');
    expect(cookie).toBeDefined();
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.path).toBe('/api/auth');
    expect(cookie?.sameSite).toBe('Strict');
    expect((await me(body.accessToken)).statusCode).toBe(200);
  });

  it('stores passwords as argon2id hashes, never in plain text', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const row = await server.app.ctx.db.user.findUniqueOrThrow({ where: { id: user.userId } });
    expect(row.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(row.passwordHash).not.toContain(PASSWORD);
  });

  it('rejects duplicate emails (case-insensitive)', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email: user.email.toUpperCase(), password: PASSWORD },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'conflict' } });
  });

  it.each([
    [{ email: 'not-an-email', password: PASSWORD }, 'email'],
    [{ email: 'a@example.com', password: 'short77' }, 'at least 8'],
    [{ email: 'a@example.com' }, 'password'],
    [{ password: PASSWORD }, 'email'],
    [{ email: 'a@example.com', password: 'x'.repeat(257) }, 'at most'],
  ])('validates input %#', async (payload, expected) => {
    server = await createTestServer();
    const res = await server.app.inject({ method: 'POST', url: '/api/auth/signup', payload });
    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: { code: string; message: string } }>();
    expect(body.error.code).toBe('validation_error');
    expect(body.error.message).toContain(expected);
  });

  it('rejects malformed JSON and oversized bodies', async () => {
    server = await createTestServer();
    const bad = await server.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { 'content-type': 'application/json' },
      payload: '{"email": ',
    });
    expect(bad.statusCode).toBe(400);
    const big = await server.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email: 'a@example.com', password: 'x'.repeat(100_000) },
    });
    expect(big.statusCode).toBe(413);
  });

  it('is rate limited', async () => {
    server = await createTestServer({ config: { rateLimits: { signup: { max: 2, windowMs: 3_600_000 } } } });
    await signup(server.app);
    await signup(server.app);
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email: uniqueEmail(), password: PASSWORD },
    });
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ error: { code: 'rate_limited' } });
  });
});

describe('login', () => {
  it('logs in with the right password', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: user.email, password: PASSWORD },
    });
    expect(res.statusCode).toBe(200);
    expect(refreshCookieFrom(res)).toBeTruthy();
  });

  it('gives the same error for a wrong password and an unknown email', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const wrong = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: user.email, password: 'wrong password!' },
    });
    const unknown = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: uniqueEmail(), password: PASSWORD },
    });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json()).toEqual(unknown.json());
    const audit = await server.app.ctx.db.auditLog.findMany({ where: { action: 'auth.login_failed' } });
    expect(audit).toHaveLength(2);
  });

  it('is rate limited per IP', async () => {
    server = await createTestServer({ config: { rateLimits: { login: { max: 3, windowMs: 60_000 } } } });
    const user = await signup(server.app);
    for (let i = 0; i < 3; i++) {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: user.email, password: 'wrong password!' },
      });
      expect(res.statusCode).toBe(401);
    }
    const blocked = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: user.email, password: PASSWORD },
    });
    expect(blocked.statusCode).toBe(429);
  });
});

describe('access tokens', () => {
  it('rejects missing, malformed, forged and expired tokens', async () => {
    server = await createTestServer();
    const user = await signup(server.app);

    expect((await server.app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode).toBe(401);
    expect((await me('garbage')).statusCode).toBe(401);

    const forged = await new SignJWT({ sid: 'x' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(user.userId)
      .setIssuer('pc-remote')
      .setAudience('pc-remote:api')
      .setExpirationTime('10m')
      .sign(new TextEncoder().encode('a-completely-different-secret-value-123456'));
    expect((await me(forged)).statusCode).toBe(401);

    expect((await me(user.accessToken)).statusCode).toBe(200);
    server.clock.advance(16 * 60 * 1000);
    const expired = await me(user.accessToken);
    expect(expired.statusCode).toBe(401);
    expect(expired.json()).toMatchObject({ error: { code: 'token_expired' } });
  });

  it('does not accept a device token as a user token', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const reg = await server.app.inject({
      method: 'POST',
      url: '/api/agent/register',
      headers: bearer(user.accessToken),
      payload: { name: 'PC', platform: 'linux', hostname: 'pc', agentVersion: '1.0.0' },
    });
    const { deviceToken } = reg.json<{ deviceToken: string }>();
    expect((await me(deviceToken)).statusCode).toBe(401);
    expect(
      (await server.app.inject({ method: 'GET', url: '/api/agent/me', headers: bearer(user.accessToken) })).statusCode,
    ).toBe(401);
  });
});

describe('refresh tokens', () => {
  it('requires the client header (CSRF protection)', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const res = await refresh(user.refreshToken, false);
    expect(res.statusCode).toBe(403);
  });

  it('rotates the refresh token on every use', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const res = await refresh(user.refreshToken);
    expect(res.statusCode).toBe(200);
    const next = refreshCookieFrom(res);
    expect(next).toBeTruthy();
    expect(next).not.toBe(user.refreshToken);
    const body = res.json<{ accessToken: string }>();
    expect((await me(body.accessToken)).statusCode).toBe(200);

    const stored = await server.app.ctx.db.refreshToken.findMany();
    // Only hashes are stored.
    for (const row of stored) {
      expect(row.tokenHash).not.toBe(user.refreshToken);
      expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('treats reuse of an old refresh token as theft and revokes the whole session', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const first = await refresh(user.refreshToken);
    const rotated = refreshCookieFrom(first) as string;
    const access = first.json<{ accessToken: string }>().accessToken;

    server.clock.advance(60_000); // beyond the 20 s parallel-tab grace window
    const replay = await refresh(user.refreshToken);
    expect(replay.statusCode).toBe(401);

    // Both the legitimately rotated token and the session's access tokens are now dead.
    expect((await refresh(rotated)).statusCode).toBe(401);
    expect((await me(access)).statusCode).toBe(401);
    expect(await server.app.ctx.db.auditLog.count({ where: { action: 'auth.refresh_reuse_detected' } })).toBe(1);
  });

  it('tolerates a parallel refresh within the grace window', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    expect((await refresh(user.refreshToken)).statusCode).toBe(200);
    server.clock.advance(2_000);
    expect((await refresh(user.refreshToken)).statusCode).toBe(200);
  });

  it('rejects expired refresh tokens', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    server.clock.advance(31 * 24 * 3600 * 1000);
    expect((await refresh(user.refreshToken)).statusCode).toBe(401);
  });

  it('rejects unknown refresh tokens and missing cookies', async () => {
    server = await createTestServer();
    expect((await refresh('pcr_rt_doesnotexist')).statusCode).toBe(401);
    expect((await refresh()).statusCode).toBe(401);
  });
});

describe('logout', () => {
  it('revokes the session: refresh and access tokens stop working', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { [CLIENT_HEADER]: 'web' },
      cookies: { pcr_refresh: user.refreshToken },
    });
    expect(res.statusCode).toBe(204);
    expect(res.cookies.find((c) => c.name === 'pcr_refresh')?.value).toBe('');
    expect((await refresh(user.refreshToken)).statusCode).toBe(401);
    expect((await me(user.accessToken)).statusCode).toBe(401);
  });

  it('log out everywhere revokes every session of the user only', async () => {
    server = await createTestServer();
    const user = await signup(server.app);
    const other = await signup(server.app);
    const second = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: user.email, password: PASSWORD },
    });
    const secondAccess = second.json<{ accessToken: string }>().accessToken;
    const secondRefresh = refreshCookieFrom(second) as string;

    const res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout-all',
      headers: bearer(user.accessToken),
    });
    expect(res.statusCode).toBe(204);
    expect((await me(user.accessToken)).statusCode).toBe(401);
    expect((await me(secondAccess)).statusCode).toBe(401);
    expect((await refresh(user.refreshToken)).statusCode).toBe(401);
    expect((await refresh(secondRefresh)).statusCode).toBe(401);
    // Another user is unaffected.
    expect((await me(other.accessToken)).statusCode).toBe(200);
  });
});
