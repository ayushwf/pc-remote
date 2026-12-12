/**
 * Command lifecycle:
 *
 *   pending ──(sent to the agent socket before expiresAt)──► delivered ──► succeeded | failed
 *      │                                                         └─(no result in time)─► failed
 *      └──(not delivered within the TTL, default 60 s)──► expired
 *
 * Every transition is a conditional UPDATE (`WHERE status = <expected>`), so concurrent
 * actors (delivery, the expiry timer, the sweeper, a late result) can never both win.
 * In particular a command is never both delivered and expired, and delivery is
 * at-most-once: an expired shutdown can never fire later.
 */
import {
  type AgentCommandResult,
  type AgentCommandResultMessage,
  COMMAND_FEATURE,
  COMMAND_META,
  type CommandDto,
  type CommandRequest,
  type CommandResult,
  type CommandType,
  SCREENSHOT_MAX_BYTES,
  scheduleTimeError,
  TABS_NEED_PASSCODE_MESSAGE,
  TABS_OFF_MESSAGE,
} from '@pc-remote/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../config.ts';
import type { Db } from '../db.ts';
import type { Command } from '../generated/prisma/client.ts';
import type { Clock } from '../lib/clock.ts';
import { HttpError, notFound, notSupported, passcodeNotSet, unlockRequired, validationError } from '../lib/errors.ts';
import type { Hub } from '../ws/hub.ts';
import type { ActivityService } from './activity.ts';
import type { AuditService } from './audit.ts';
import type { RequestMeta } from './auth.ts';
import { parseStoredFeatures, parseStoredState, toCommandDto } from './dto.ts';

/** Result kinds an agent may report for each command type. */
const ALLOWED_RESULT_KINDS: Record<CommandType, readonly AgentCommandResult['kind'][]> = {
  shutdown: ['message', 'scheduled'],
  cancel_shutdown: ['message'],
  restart: ['message'],
  sleep: ['message'],
  lock: ['message'],
  log_off: ['message'],
  volume_up: ['volume', 'message'],
  volume_down: ['volume', 'message'],
  volume_mute: ['volume', 'message'],
  volume_set: ['volume', 'message'],
  show_message: ['message'],
  screenshot: ['screenshot'],
  open_url: ['message'],
  system_status: ['status'],
  media_play_pause: ['media', 'message'],
  media_next: ['media', 'message'],
  media_previous: ['media', 'message'],
  list_apps: ['apps'],
  close_app: ['message'],
  find_pc: ['message'],
  brightness_up: ['brightness', 'message'],
  brightness_down: ['brightness', 'message'],
  brightness_set: ['brightness', 'message'],
  keep_awake: ['keep_awake', 'message'],
  clipboard_set: ['message'],
  schedule_action: ['scheduled', 'message'],
  list_tabs: ['tabs'],
};

/** Commands whose success is meaningless without a result payload. */
const RESULT_REQUIRED: ReadonlySet<CommandType> = new Set(['screenshot', 'system_status', 'list_apps', 'list_tabs']);

/**
 * Clipboard text can be sensitive (people send passwords to their own PC): it is never written
 * to the audit log, and it is removed from the command row once the command has finished.
 */
function paramsForAudit(request: CommandRequest): Record<string, unknown> {
  return request.type === 'clipboard_set' ? { length: request.params.text.length } : request.params;
}

function scrubbedParams(type: string, params: string): string | null {
  if (type !== 'clipboard_set') return null;
  try {
    const text = (JSON.parse(params) as { text?: unknown }).text;
    return JSON.stringify({ length: typeof text === 'string' ? text.length : 0 });
  } catch {
    return JSON.stringify({});
  }
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

function looksLikeImage(data: Buffer, mime: 'image/png' | 'image/jpeg'): boolean {
  const magic = mime === 'image/png' ? PNG_MAGIC : JPEG_MAGIC;
  return data.length > magic.length && data.subarray(0, magic.length).equals(magic);
}

export const EXPIRED_MESSAGE = 'The PC did not come online within the time limit, so the command was not delivered.';

/** Who sent a command, and their unlock token (kept in memory only, until delivery). */
export interface CommandSender {
  sessionId: string;
  token: string | null;
}
export const RESULT_TIMEOUT_MESSAGE = 'The PC did not report a result in time.';
const SWEEP_INTERVAL_MS = 15_000;

export class CommandService {
  private readonly expiryTimers = new Map<string, NodeJS.Timeout>();
  private readonly resultTimers = new Map<string, NodeJS.Timeout>();
  /**
   * Sender session and unlock token of commands not yet delivered. Deliberately NOT in the
   * database: the token is a short-lived secret, so after a server restart such a command
   * reaches the PC without it and the PC asks to unlock again.
   */
  private readonly senders = new Map<string, { userId: string; sender: CommandSender; expiresAt: number }>();
  private sweepTimer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | undefined;
  private lastHousekeepingMs = 0;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly hub: Hub,
    private readonly audit: AuditService,
    private readonly config: AppConfig,
    private readonly log: FastifyBaseLogger,
    private readonly activity?: ActivityService,
  ) {}

  /** Starts the periodic sweeper (backstop for the per-command timers, e.g. after a restart). */
  start(): void {
    this.sweepTimer = setInterval(() => {
      this.sweep().catch((err: unknown) => this.log.error({ err }, 'command sweep failed'));
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  stop(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const t of this.expiryTimers.values()) clearTimeout(t);
    for (const t of this.resultTimers.values()) clearTimeout(t);
    this.expiryTimers.clear();
    this.resultTimers.clear();
  }

  /** Creates a command for a device owned by `userId` and delivers it if the PC is online. */
  async create(
    userId: string,
    deviceId: string,
    request: CommandRequest,
    meta: RequestMeta,
    sender: CommandSender = { sessionId: '', token: null },
  ): Promise<CommandDto> {
    const device = await this.db.device.findFirst({
      where: { id: deviceId, userId, revoked: false, pairedAt: { not: null } },
      select: { id: true, features: true, state: true },
    });
    if (!device) throw notFound('Device not found');

    // v2 passcode: the PC checks the token itself; this only saves a pointless round trip.
    const live = this.hub.liveStatus(deviceId);
    const passcode = live.passcode === undefined ? parseStoredState(device.state).passcode : live.passcode;
    if (passcode?.set && !sender.token) throw unlockRequired();
    if (passcode && !passcode.set && passcode.required) throw passcodeNotSet();
    if (request.type === 'list_tabs') {
      // Opt-in on the PC only, and never without a passcode (the PC checks this too).
      const stored = parseStoredState(device.state);
      if (!(live.tabsSharing ?? stored.tabsSharing)) throw new HttpError(409, 'tabs_off', TABS_OFF_MESSAGE);
      if (!passcode?.set) throw new HttpError(409, 'passcode_not_set', TABS_NEED_PASSCODE_MESSAGE);
    }

    // v2 commands only go to PCs that support them (a v1 PC would reject them anyway).
    const required = COMMAND_FEATURE[request.type];
    if (required) {
      const features = live.features ?? parseStoredFeatures(device.features);
      if (!features.includes(required)) {
        const label = COMMAND_META[request.type].label;
        throw notSupported(
          features.length === 0
            ? `${label} needs the newest PC Remote on this PC. Update it there, then try again.`
            : `${label} is not supported on this PC.`,
        );
      }
    }
    const now = this.clock.now();
    if (request.type === 'schedule_action') {
      const problem = scheduleTimeError(Date.parse(request.params.at), now.getTime());
      if (problem) throw validationError(problem);
    }

    const command = await this.db.command.create({
      data: {
        deviceId,
        userId,
        type: request.type,
        params: JSON.stringify(request.params),
        status: 'pending',
        createdAt: now,
        expiresAt: new Date(now.getTime() + this.config.commandTtlSeconds * 1000),
      },
    });
    await this.audit.record({
      action: 'command.sent',
      userId,
      deviceId,
      commandId: command.id,
      ip: meta.ip,
      detail: { type: request.type, params: paramsForAudit(request) },
    });
    this.publish(command);
    this.scheduleExpiry(command.id, command.expiresAt);
    if (sender.sessionId) this.senders.set(command.id, { userId, sender, expiresAt: command.expiresAt.getTime() });

    if (this.hub.getAgent(deviceId)) {
      const delivered = await this.deliver(command);
      if (delivered) return toCommandDto(delivered);
    }
    return toCommandDto(command);
  }

  /** Delivers every still-valid pending command of a device, oldest first (agent reconnected). */
  async deliverPending(deviceId: string): Promise<void> {
    const pending = await this.db.command.findMany({
      where: { deviceId, status: 'pending', expiresAt: { gt: this.clock.now() } },
      orderBy: { createdAt: 'asc' },
    });
    for (const command of pending) await this.deliver(command);
  }

  /** pending -> delivered (only while unexpired), then pushes it on the agent socket. */
  private async deliver(command: Command): Promise<Command | null> {
    const now = this.clock.now();
    const claimed = await this.db.command.updateMany({
      where: { id: command.id, status: 'pending', expiresAt: { gt: now } },
      data: { status: 'delivered', deliveredAt: now },
    });
    if (claimed.count !== 1) return null;

    const origin = this.senders.get(command.id);
    const sent = await this.hub.sendToAgent(command.deviceId, {
      type: 'command',
      commandId: command.id,
      command: { type: command.type as CommandType, params: JSON.parse(command.params) as unknown },
      expiresAt: command.expiresAt.toISOString(),
      ...(origin ? { auth: { userId: origin.userId, sessionId: origin.sender.sessionId, token: origin.sender.token } } : {}),
    });
    if (!sent) {
      // The socket closed between the check and the write: put it back so a reconnect can retry.
      await this.db.command.updateMany({
        where: { id: command.id, status: 'delivered' },
        data: { status: 'pending', deliveredAt: null },
      });
      return null;
    }

    this.senders.delete(command.id);
    this.clearTimer(this.expiryTimers, command.id);
    this.scheduleResultTimeout(command.id);
    const row = await this.db.command.findUnique({ where: { id: command.id } });
    if (row) this.publish(row);
    return row;
  }

  /** Records a result reported by the agent that owns the command. */
  async handleResult(deviceId: string, message: AgentCommandResultMessage): Promise<void> {
    // Scoped by deviceId: an agent can only ever complete its own device's commands.
    const command = await this.db.command.findFirst({ where: { id: message.commandId, deviceId } });
    if (!command) {
      this.log.warn({ deviceId, commandId: message.commandId }, 'result for unknown command ignored');
      return;
    }
    if (command.status !== 'delivered') {
      this.log.warn({ commandId: command.id, status: command.status }, 'late or duplicate result ignored');
      return;
    }

    const type = command.type as CommandType;
    let status: 'succeeded' | 'failed' = message.success ? 'succeeded' : 'failed';
    let error: string | null = message.success ? null : (message.error ?? 'The command failed on the PC');
    let stored: CommandResult | null = null;
    /** A result shown live but stored only in part (browser tabs). */
    let live: CommandResult | null = null;
    let screenshot: { mime: string; width: number; height: number; data: Buffer } | null = null;

    if (message.success) {
      const result = message.result;
      if (!result) {
        if (RESULT_REQUIRED.has(type)) {
          status = 'failed';
          error = 'The PC returned no result';
        }
      } else if (!ALLOWED_RESULT_KINDS[type].includes(result.kind)) {
        status = 'failed';
        error = 'The PC returned an invalid result';
      } else if (result.kind === 'screenshot') {
        const data = Buffer.from(result.dataBase64, 'base64');
        if (data.length > SCREENSHOT_MAX_BYTES || !looksLikeImage(data, result.mime)) {
          status = 'failed';
          error = 'The PC returned an invalid screenshot';
        } else {
          screenshot = { mime: result.mime, width: result.width, height: result.height, data };
          stored = {
            kind: 'screenshot',
            mime: result.mime,
            width: result.width,
            height: result.height,
            sizeBytes: data.length,
          };
        }
      } else if (result.kind === 'tabs') {
        // Tab titles are browsing history: they go to the phone live and are never stored.
        live = result;
        stored = { kind: 'tabs', method: result.method, windows: [], count: result.count, redacted: true };
      } else {
        stored = result;
      }
    }

    const now = this.clock.now();
    const completed = await this.db.$transaction(async (tx) => {
      const res = await tx.command.updateMany({
        where: { id: command.id, status: 'delivered' },
        data: {
          status,
          error,
          result: stored ? JSON.stringify(stored) : null,
          completedAt: now,
          ...this.scrub(command),
        },
      });
      if (res.count !== 1) return false;
      if (screenshot) {
        await tx.screenshot.create({
          data: {
            commandId: command.id,
            mime: screenshot.mime,
            width: screenshot.width,
            height: screenshot.height,
            data: new Uint8Array(screenshot.data),
            createdAt: now,
          },
        });
      }
      return true;
    });
    if (!completed) return;

    this.clearTimer(this.resultTimers, command.id);
    const row = await this.db.command.findUnique({ where: { id: command.id } });
    if (row) this.publish(row, live);
    await this.audit.record({
      action: status === 'succeeded' ? 'command.succeeded' : 'command.failed',
      userId: command.userId,
      deviceId,
      commandId: command.id,
      detail: { type, ...(error ? { error } : {}) },
    });
  }

  /** Expires pending commands past their TTL and fails delivered ones that never reported. */
  async sweep(): Promise<void> {
    // Serialise sweeps so a slow database never causes overlapping runs.
    this.sweeping ??= this.runSweep().finally(() => {
      this.sweeping = undefined;
    });
    return this.sweeping;
  }

  private async runSweep(): Promise<void> {
    const now = this.clock.now();
    const expired = await this.db.command.findMany({
      where: { status: 'pending', expiresAt: { lte: now } },
      select: { id: true },
    });
    for (const { id } of expired) await this.expire(id);

    const cutoff = new Date(now.getTime() - this.config.commandResultTimeoutSeconds * 1000);
    const stuck = await this.db.command.findMany({
      where: { status: 'delivered', deliveredAt: { lte: cutoff } },
      select: { id: true },
    });
    for (const { id } of stuck) await this.failTimedOut(id);

    await this.housekeeping(now);
  }

  /** pending -> expired, only if the TTL has really passed. */
  async expire(commandId: string): Promise<void> {
    const now = this.clock.now();
    const res = await this.db.command.updateMany({
      where: { id: commandId, status: 'pending', expiresAt: { lte: now } },
      data: { status: 'expired', error: EXPIRED_MESSAGE, completedAt: now },
    });
    if (res.count !== 1) return;
    this.senders.delete(commandId);
    await this.scrubStored(commandId);
    this.clearTimer(this.expiryTimers, commandId);
    const row = await this.db.command.findUnique({ where: { id: commandId } });
    if (!row) return;
    this.publish(row);
    await this.audit.record({
      action: 'command.expired',
      userId: row.userId,
      deviceId: row.deviceId,
      commandId,
      detail: { type: row.type },
    });
  }

  private async failTimedOut(commandId: string): Promise<void> {
    const now = this.clock.now();
    const cutoff = new Date(now.getTime() - this.config.commandResultTimeoutSeconds * 1000);
    const res = await this.db.command.updateMany({
      where: { id: commandId, status: 'delivered', deliveredAt: { lte: cutoff } },
      data: { status: 'failed', error: RESULT_TIMEOUT_MESSAGE, completedAt: now },
    });
    if (res.count !== 1) return;
    await this.scrubStored(commandId);
    this.clearTimer(this.resultTimers, commandId);
    const row = await this.db.command.findUnique({ where: { id: commandId } });
    if (!row) return;
    this.publish(row);
    await this.audit.record({
      action: 'command.failed',
      userId: row.userId,
      deviceId: row.deviceId,
      commandId,
      detail: { type: row.type, error: RESULT_TIMEOUT_MESSAGE },
    });
  }

  /** Fails every unfinished command of a device (used when the device is unpaired). */
  async failOutstanding(deviceId: string, reason: string): Promise<void> {
    const open = await this.db.command.findMany({
      where: { deviceId, status: { in: ['pending', 'delivered'] } },
      select: { id: true },
    });
    const now = this.clock.now();
    for (const { id } of open) {
      const res = await this.db.command.updateMany({
        where: { id, status: { in: ['pending', 'delivered'] } },
        data: { status: 'failed', error: reason, completedAt: now },
      });
      if (res.count !== 1) continue;
      this.senders.delete(id);
      await this.scrubStored(id);
      this.clearTimer(this.expiryTimers, id);
      this.clearTimer(this.resultTimers, id);
      const row = await this.db.command.findUnique({ where: { id } });
      if (row) this.publish(row);
    }
  }

  async listForDevice(userId: string, deviceId: string, limit: number): Promise<CommandDto[]> {
    const device = await this.db.device.findFirst({
      where: { id: deviceId, userId, revoked: false },
      select: { id: true },
    });
    if (!device) throw notFound('Device not found');
    const rows = await this.db.command.findMany({
      where: { deviceId, userId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map(toCommandDto);
  }

  async getForUser(userId: string, commandId: string): Promise<CommandDto> {
    const row = await this.db.command.findFirst({ where: { id: commandId, userId } });
    if (!row) throw notFound('Command not found');
    return toCommandDto(row);
  }

  async getScreenshot(userId: string, commandId: string): Promise<{ mime: string; data: Buffer }> {
    const shot = await this.db.screenshot.findFirst({
      where: { commandId, command: { userId } },
      select: { mime: true, data: true },
    });
    if (!shot) throw notFound('Screenshot not found');
    return { mime: shot.mime, data: Buffer.from(shot.data) };
  }

  /** Extra update data that removes sensitive parameters from a finished command. */
  private scrub(command: Pick<Command, 'type' | 'params'>): { params?: string } {
    const params = scrubbedParams(command.type, command.params);
    return params === null ? {} : { params };
  }

  private async scrubStored(commandId: string): Promise<void> {
    const row = await this.db.command.findUnique({ where: { id: commandId }, select: { type: true, params: true } });
    if (!row) return;
    const params = scrubbedParams(row.type, row.params);
    if (params !== null) await this.db.command.update({ where: { id: commandId }, data: { params } });
  }

  private publish(command: Command, liveResult: CommandResult | null = null): void {
    const dto = toCommandDto(command);
    this.hub.broadcastToUser(command.userId, { type: 'command_update', command: liveResult ? { ...dto, result: liveResult } : dto });
  }

  private scheduleExpiry(commandId: string, expiresAt: Date): void {
    const delay = Math.max(0, expiresAt.getTime() - this.clock.now().getTime()) + 25;
    this.setTimer(this.expiryTimers, commandId, delay, () => this.expire(commandId));
  }

  private scheduleResultTimeout(commandId: string): void {
    const delay = this.config.commandResultTimeoutSeconds * 1000 + 25;
    this.setTimer(this.resultTimers, commandId, delay, () => this.failTimedOut(commandId));
  }

  private setTimer(map: Map<string, NodeJS.Timeout>, id: string, delay: number, fn: () => Promise<void>): void {
    this.clearTimer(map, id);
    const timer = setTimeout(() => {
      map.delete(id);
      fn().catch((err: unknown) => this.log.error({ err, commandId: id }, 'command timer failed'));
    }, delay);
    timer.unref();
    map.set(id, timer);
  }

  private clearTimer(map: Map<string, NodeJS.Timeout>, id: string): void {
    const timer = map.get(id);
    if (timer) clearTimeout(timer);
    map.delete(id);
  }

  /** Deletes data that is past its retention period (at most every 10 minutes). */
  private async housekeeping(now: Date): Promise<void> {
    // Undelivered commands past their expiry no longer need their sender's token.
    for (const [commandId, entry] of this.senders) {
      if (entry.expiresAt <= now.getTime()) this.senders.delete(commandId);
    }
    if (now.getTime() - this.lastHousekeepingMs < 10 * 60_000) return;
    this.lastHousekeepingMs = now.getTime();
    const screenshotCutoff = new Date(now.getTime() - this.config.screenshotRetentionHours * 3_600_000);
    await this.db.screenshot.deleteMany({ where: { createdAt: { lt: screenshotCutoff } } });
    const dayAgo = new Date(now.getTime() - 86_400_000);
    await this.db.pairingCode.deleteMany({ where: { expiresAt: { lt: dayAgo } } });
    await this.db.refreshToken.deleteMany({ where: { expiresAt: { lt: dayAgo } } });
    await this.activity?.deleteExpired(now);
  }
}
