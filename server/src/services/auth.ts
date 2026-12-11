import { type UserDto, WS_CLOSE } from '@pc-remote/shared';
import type { AccessTokenClaims, AccessTokenService } from '../auth/jwt.ts';
import { hashPassword, verifyAgainstDummy, verifyPassword } from '../auth/passwords.ts';
import type { AppConfig } from '../config.ts';
import type { Db } from '../db.ts';
import { Prisma, type User } from '../generated/prisma/client.ts';
import type { Clock } from '../lib/clock.ts';
import { randomToken, sha256 } from '../lib/crypto.ts';
import { conflict, HttpError, unauthorized } from '../lib/errors.ts';
import type { Hub } from '../ws/hub.ts';
import type { AuditService } from './audit.ts';
import { toUserDto } from './dto.ts';

export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
}

export interface IssuedSession {
  user: UserDto;
  sessionId: string;
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * Accounts and sessions.
 *
 * Access tokens: short-lived JWTs carrying the session id; every authenticated request also
 * checks that the session is not revoked, so logout takes effect immediately.
 * Refresh tokens: opaque random strings stored as SHA-256, rotated on every use. Presenting
 * an already-used token (outside a short grace window for parallel tabs) revokes the session.
 */
export class AuthService {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly tokens: AccessTokenService,
    private readonly hub: Hub,
    private readonly audit: AuditService,
    private readonly config: AppConfig,
  ) {}

  async signup(input: { email: string; password: string }, meta: RequestMeta): Promise<IssuedSession> {
    const existing = await this.db.user.findUnique({ where: { email: input.email }, select: { id: true } });
    if (existing) throw conflict('An account with this email already exists');

    const now = this.clock.now();
    const passwordHash = await hashPassword(input.password);
    let user: User;
    try {
      user = await this.db.user.create({
        data: { email: input.email, passwordHash, createdAt: now, updatedAt: now },
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('An account with this email already exists');
      throw err;
    }
    await this.audit.record({ action: 'auth.signup', userId: user.id, ip: meta.ip });
    return this.startSession(user, meta);
  }

  async login(input: { email: string; password: string }, meta: RequestMeta): Promise<IssuedSession> {
    const user = await this.db.user.findUnique({ where: { email: input.email } });
    const valid = user
      ? await verifyPassword(user.passwordHash, input.password)
      : await verifyAgainstDummy(input.password);
    if (!user || !valid) {
      await this.audit.record({
        action: 'auth.login_failed',
        userId: user?.id ?? null,
        ip: meta.ip,
        detail: { reason: user ? 'wrong_password' : 'unknown_email' },
      });
      throw new HttpError(401, 'unauthorized', 'Invalid email or password');
    }
    await this.audit.record({ action: 'auth.login', userId: user.id, ip: meta.ip });
    return this.startSession(user, meta);
  }

  async refresh(rawToken: string | undefined, meta: RequestMeta): Promise<IssuedSession> {
    if (!rawToken) throw unauthorized('Not logged in');
    const now = this.clock.now();
    const record = await this.db.refreshToken.findUnique({
      where: { tokenHash: sha256(rawToken) },
      include: { session: { include: { user: true } } },
    });
    if (!record) throw unauthorized('Invalid refresh token');
    const { session } = record;
    if (session.revokedAt) throw unauthorized('Session has been revoked');
    if (record.expiresAt.getTime() <= now.getTime()) throw unauthorized('Session expired, please log in again');

    if (record.usedAt) {
      const sinceUseMs = now.getTime() - record.usedAt.getTime();
      if (sinceUseMs > this.config.refreshReuseGraceSeconds * 1000) {
        // An old refresh token was replayed: assume it was stolen and kill the session.
        await this.revokeSession(session.id, now);
        await this.audit.record({
          action: 'auth.refresh_reuse_detected',
          userId: session.userId,
          ip: meta.ip,
          detail: { sessionId: session.id },
        });
        throw unauthorized('Refresh token reuse detected, please log in again');
      }
      // Within the grace window: a parallel refresh (e.g. second tab). Issue a fresh pair.
    } else {
      // Mark used atomically; losing this race also means a parallel refresh (handled as above).
      await this.db.refreshToken.updateMany({
        where: { id: record.id, usedAt: null },
        data: { usedAt: now },
      });
    }

    const refresh = await this.issueRefreshToken(session.id, now);
    await this.db.session.update({ where: { id: session.id }, data: { lastUsedAt: now } });
    const access = await this.tokens.sign(session.userId, session.id);
    return {
      user: toUserDto(session.user),
      sessionId: session.id,
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refreshToken: refresh.token,
      refreshTokenExpiresAt: refresh.expiresAt,
    };
  }

  /** Revokes the session that owns `rawToken`. Idempotent. */
  async logout(rawToken: string | undefined, meta: RequestMeta): Promise<void> {
    if (!rawToken) return;
    const record = await this.db.refreshToken.findUnique({
      where: { tokenHash: sha256(rawToken) },
      select: { sessionId: true, session: { select: { userId: true } } },
    });
    if (!record) return;
    await this.revokeSession(record.sessionId, this.clock.now());
    await this.audit.record({ action: 'auth.logout', userId: record.session.userId, ip: meta.ip });
  }

  /** Revokes every session of the user and disconnects their live phone sockets. */
  async logoutAll(userId: string, meta: RequestMeta): Promise<void> {
    const now = this.clock.now();
    await this.db.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
    this.hub.closeClientsOfUser(userId, WS_CLOSE.unauthorized, 'Logged out');
    await this.audit.record({ action: 'auth.logout_all', userId, ip: meta.ip });
  }

  /** Verifies an access token and that its session is still active. */
  async authenticate(accessToken: string): Promise<AccessTokenClaims> {
    const claims = await this.tokens.verify(accessToken);
    const session = await this.db.session.findUnique({
      where: { id: claims.sessionId },
      select: { userId: true, revokedAt: true },
    });
    if (!session || session.revokedAt || session.userId !== claims.userId) {
      throw unauthorized('Session is no longer valid');
    }
    return claims;
  }

  async getUser(userId: string): Promise<UserDto> {
    const user = await this.db.user.findUnique({ where: { id: userId } });
    if (!user) throw unauthorized('Account not found');
    return toUserDto(user);
  }

  private async startSession(user: User, meta: RequestMeta): Promise<IssuedSession> {
    const now = this.clock.now();
    const session = await this.db.session.create({
      data: {
        userId: user.id,
        userAgent: meta.userAgent?.slice(0, 255) ?? null,
        createdAt: now,
        lastUsedAt: now,
      },
    });
    const refresh = await this.issueRefreshToken(session.id, now);
    const access = await this.tokens.sign(user.id, session.id);
    return {
      user: toUserDto(user),
      sessionId: session.id,
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refreshToken: refresh.token,
      refreshTokenExpiresAt: refresh.expiresAt,
    };
  }

  private async issueRefreshToken(sessionId: string, now: Date): Promise<{ token: string; expiresAt: Date }> {
    const token = randomToken('pcr_rt');
    const expiresAt = new Date(now.getTime() + this.config.refreshTokenTtlDays * DAY_MS);
    await this.db.refreshToken.create({
      data: { sessionId, tokenHash: sha256(token), expiresAt, createdAt: now },
    });
    return { token, expiresAt };
  }

  private async revokeSession(sessionId: string, now: Date): Promise<void> {
    await this.db.session.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: now } });
    this.hub.closeClientsOfSession(sessionId, WS_CLOSE.unauthorized, 'Session revoked');
  }
}
