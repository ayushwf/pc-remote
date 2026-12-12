/**
 * v2 passcode unlock relay.
 *
 * The phone's request is end-to-end encrypted for the PC (see shared/unlockCrypto.ts): the server
 * cannot read the passcode, and the PC's answer (the unlock token) is sealed for the phone. The
 * server only adds who is asking (user and session, as authenticated here), forwards the request
 * to that user's PC and returns the answer. Nothing of either is stored or logged; the audit log
 * records only the outcome.
 */
import { randomUUID } from 'node:crypto';
import {
  type AgentUnlockResultMessage,
  PASSCODE_NOT_SET_MESSAGE,
  type RequestOrigin,
  type Sealed,
  type UnlockRequest,
} from '@pc-remote/shared';
import type { Db } from '../db.ts';
import { HttpError, notFound, notSupported, pcOffline } from '../lib/errors.ts';
import type { Hub } from '../ws/hub.ts';
import type { AuditService } from './audit.ts';
import type { RequestMeta } from './auth.ts';

/** How long to wait for the PC (it checks an argon2id hash, which takes a moment). */
export const UNLOCK_TIMEOUT_MS = 15_000;

type Answer = AgentUnlockResultMessage | 'offline' | 'timeout';

interface Pending {
  deviceId: string;
  resolve: (answer: Answer) => void;
  timer: NodeJS.Timeout;
}

export class UnlockService {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly db: Db,
    private readonly hub: Hub,
    private readonly audit: AuditService,
    private readonly timeoutMs = UNLOCK_TIMEOUT_MS,
  ) {}

  async unlock(origin: RequestOrigin, deviceId: string, request: UnlockRequest, meta: RequestMeta): Promise<Sealed> {
    const device = await this.db.device.findFirst({
      where: { id: deviceId, userId: origin.userId, revoked: false, pairedAt: { not: null } },
      select: { id: true },
    });
    if (!device) throw notFound('Device not found');
    const conn = this.hub.getAgent(deviceId);
    if (!conn) throw pcOffline();
    if (conn.protocol < 2 || !conn.features.includes('passcode')) {
      throw notSupported('A passcode needs the newest PC Remote on this PC.');
    }

    const requestId = randomUUID();
    const answer = new Promise<Answer>((resolve) => {
      const timer = setTimeout(() => this.settle(requestId, 'timeout'), this.timeoutMs);
      timer.unref();
      this.pending.set(requestId, { deviceId, resolve, timer });
    });
    if (!(await this.hub.sendToAgent(deviceId, { type: 'unlock', requestId, origin, request }))) {
      this.settle(requestId, 'offline');
    }
    const result = await answer;
    if (result === 'offline') throw pcOffline();
    if (result === 'timeout') throw new HttpError(504, 'pc_timeout', 'The PC did not answer in time. Try again.');

    await this.audit.record({
      action: result.outcome === 'ok' ? 'device.unlocked' : 'device.unlock_failed',
      userId: origin.userId,
      deviceId,
      ip: meta.ip,
      detail: { outcome: result.outcome },
    });
    switch (result.outcome) {
      case 'ok':
        if (!result.sealed) throw new HttpError(502, 'internal_error', 'The PC sent an incomplete answer.');
        return result.sealed;
      case 'wrong': {
        const attemptsLeft = result.attemptsLeft ?? 0;
        throw new HttpError(
          403,
          'wrong_passcode',
          `Wrong passcode. ${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} left before it locks.`,
          { attemptsLeft },
        );
      }
      case 'locked':
        throw new HttpError(423, 'passcode_locked', 'Too many wrong passcodes. Passcode entry is locked for a while.', {
          ...(result.lockedUntil !== undefined ? { lockedUntil: new Date(result.lockedUntil).toISOString() } : {}),
        });
      case 'not_set':
        throw new HttpError(409, 'passcode_not_set', PASSCODE_NOT_SET_MESSAGE);
      case 'invalid':
        throw new HttpError(400, 'bad_request', 'The PC could not read the request. Reload the page and try again.');
    }
  }

  /** An answer from a PC; only the PC the request was sent to can answer it. */
  handleResult(deviceId: string, message: AgentUnlockResultMessage): void {
    const entry = this.pending.get(message.requestId);
    if (!entry || entry.deviceId !== deviceId) return;
    this.settle(message.requestId, message);
  }

  /** The PC disconnected: its open requests fail right away. */
  failDevice(deviceId: string): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.deviceId === deviceId) this.settle(requestId, 'offline');
    }
  }

  stop(): void {
    for (const requestId of [...this.pending.keys()]) this.settle(requestId, 'offline');
  }

  private settle(requestId: string, answer: Answer): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(answer);
  }
}
