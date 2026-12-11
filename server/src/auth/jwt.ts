import { errors, jwtVerify, SignJWT } from 'jose';
import type { Clock } from '../lib/clock.ts';
import { deriveKey } from '../lib/crypto.ts';
import { tokenExpired, unauthorized } from '../lib/errors.ts';

const ISSUER = 'pc-remote';
const AUDIENCE = 'pc-remote:api';

export interface AccessTokenClaims {
  userId: string;
  sessionId: string;
  expiresAt: Date;
}

/** Short-lived HS256 access tokens. `sub` = user id, `sid` = session id. */
export class AccessTokenService {
  private readonly key: Uint8Array;

  constructor(
    secret: string,
    private readonly ttlSeconds: number,
    private readonly clock: Clock,
  ) {
    this.key = new Uint8Array(deriveKey(secret, 'access-token'));
  }

  async sign(userId: string, sessionId: string): Promise<{ token: string; expiresAt: Date }> {
    const issuedAt = Math.floor(this.clock.now().getTime() / 1000);
    const exp = issuedAt + this.ttlSeconds;
    const token = await new SignJWT({ sid: sessionId })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt(issuedAt)
      .setExpirationTime(exp)
      .sign(this.key);
    return { token, expiresAt: new Date(exp * 1000) };
  }

  /** Verifies signature, issuer, audience and expiry. Throws 401 HttpErrors. */
  async verify(token: string): Promise<AccessTokenClaims> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ['HS256'],
        issuer: ISSUER,
        audience: AUDIENCE,
        currentDate: this.clock.now(),
      });
      const { sub, sid, exp } = payload;
      if (typeof sub !== 'string' || typeof sid !== 'string' || typeof exp !== 'number') {
        throw unauthorized('Invalid access token');
      }
      return { userId: sub, sessionId: sid, expiresAt: new Date(exp * 1000) };
    } catch (err) {
      if (err instanceof errors.JWTExpired) throw tokenExpired();
      if (err instanceof errors.JOSEError) throw unauthorized('Invalid access token');
      throw err;
    }
  }
}
