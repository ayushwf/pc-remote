import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db.ts';
import type { Clock } from '../lib/clock.ts';

export type AuditAction =
  | 'auth.signup'
  | 'auth.login'
  | 'auth.login_failed'
  | 'auth.logout'
  | 'auth.logout_all'
  | 'auth.refresh_reuse_detected'
  | 'device.registered'
  | 'device.paired'
  | 'device.renamed'
  | 'device.revoked'
  | 'device.pairing_code_created'
  | 'device.unlocked'
  | 'device.unlock_failed'
  | 'pairing.failed'
  | 'command.sent'
  | 'command.delivered'
  | 'command.succeeded'
  | 'command.failed'
  | 'command.expired';

export interface AuditEntry {
  action: AuditAction;
  userId?: string | null;
  deviceId?: string | null;
  commandId?: string | null;
  ip?: string | null;
  detail?: Record<string, unknown>;
}

/** Append-only audit trail: who did what to which device, when, and with what result. */
export class AuditService {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly log: FastifyBaseLogger,
  ) {}

  async record(entry: AuditEntry): Promise<void> {
    try {
      await this.db.auditLog.create({
        data: {
          action: entry.action,
          userId: entry.userId ?? null,
          deviceId: entry.deviceId ?? null,
          commandId: entry.commandId ?? null,
          ip: entry.ip ?? null,
          detail: entry.detail ? JSON.stringify(entry.detail) : null,
          createdAt: this.clock.now(),
        },
      });
    } catch (err) {
      // Never fail the user's request because the audit insert failed, but make it loud.
      this.log.error({ err, action: entry.action }, 'failed to write audit log entry');
    }
  }
}
