import type { AccessTokenService } from './auth/jwt.ts';
import type { AppConfig } from './config.ts';
import type { Db } from './db.ts';
import type { Device } from './generated/prisma/client.ts';
import type { Clock } from './lib/clock.ts';
import type { ActivityService } from './services/activity.ts';
import type { AuditService } from './services/audit.ts';
import type { AuthService } from './services/auth.ts';
import type { CommandService } from './services/commands.ts';
import type { DeviceService } from './services/devices.ts';
import type { PairingService } from './services/pairing.ts';
import type { UnlockService } from './services/unlock.ts';
import type { Hub } from './ws/hub.ts';

export interface AppServices {
  audit: AuditService;
  auth: AuthService;
  devices: DeviceService;
  pairing: PairingService;
  commands: CommandService;
  activity: ActivityService;
  unlock: UnlockService;
}

/** Everything a route or socket handler needs; attached to the Fastify instance as `app.ctx`. */
export interface AppContext {
  config: AppConfig;
  clock: Clock;
  db: Db;
  hub: Hub;
  tokens: AccessTokenService;
  services: AppServices;
}

export interface UserAuth {
  userId: string;
  sessionId: string;
}

declare module 'fastify' {
  interface FastifyInstance {
    ctx: AppContext;
  }
  interface FastifyRequest {
    /** Set by the requireUser pre-handler. */
    userAuth: UserAuth | null;
    /** Set by the requireDevice pre-handler. */
    agentDevice: Device | null;
  }
}
