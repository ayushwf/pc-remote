/**
 * v2 activity timeline: security events reported by each PC (locked, unlocked, sleep, wake,
 * signed in/out, ...). Owners can read their own PCs' events only; events older than the
 * retention period are deleted by the housekeeping sweep.
 */
import { ACTIVITY_RETENTION_DAYS, type ActivityDto, type ActivityEvent } from '@pc-remote/shared';
import type { Db } from '../db.ts';
import type { Clock } from '../lib/clock.ts';
import { notFound } from '../lib/errors.ts';
import { toActivityDto } from './dto.ts';

const DAY_MS = 86_400_000;
/** Events dated further in the future than this (wrong PC clock) are not kept. */
const MAX_FUTURE_MS = 5 * 60_000;

export class ActivityService {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
  ) {}

  /**
   * Stores events reported by a device and returns the ids the PC can forget: every event it
   * sent, whether newly stored, already known (a re-send) or out of range (not worth keeping).
   */
  async record(deviceId: string, userId: string, events: ActivityEvent[]): Promise<string[]> {
    const now = this.clock.now().getTime();
    const oldest = now - ACTIVITY_RETENTION_DAYS * DAY_MS;
    for (const event of events) {
      if (event.at < oldest || event.at > now + MAX_FUTURE_MS) continue;
      await this.db.activityEvent.upsert({
        where: { deviceId_eventId: { deviceId, eventId: event.id } },
        create: { deviceId, userId, eventId: event.id, type: event.type, occurredAt: new Date(event.at) },
        update: {},
      });
    }
    return events.map((event) => event.id);
  }

  /** Newest first. Only the owner's devices: anything else is "not found". */
  async listForDevice(userId: string, deviceId: string, limit: number): Promise<ActivityDto[]> {
    const device = await this.db.device.findFirst({
      where: { id: deviceId, userId, revoked: false },
      select: { id: true },
    });
    if (!device) throw notFound('Device not found');
    const cutoff = new Date(this.clock.now().getTime() - ACTIVITY_RETENTION_DAYS * DAY_MS);
    const rows = await this.db.activityEvent.findMany({
      where: { deviceId, userId, occurredAt: { gte: cutoff } },
      orderBy: { occurredAt: 'desc' },
      take: limit,
    });
    return rows.map(toActivityDto);
  }

  /** Deletes events past the retention period. */
  async deleteExpired(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - ACTIVITY_RETENTION_DAYS * DAY_MS);
    const res = await this.db.activityEvent.deleteMany({ where: { occurredAt: { lt: cutoff } } });
    return res.count;
  }
}
