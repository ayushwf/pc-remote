import {
  type DeviceDto,
  type Feature,
  type NowPlaying,
  type PasscodeState,
  type ScheduledState,
  type SystemStats,
  WS_CLOSE,
} from '@pc-remote/shared';
import type { Db } from '../db.ts';
import type { Device } from '../generated/prisma/client.ts';
import type { Clock } from '../lib/clock.ts';
import { randomToken, sha256 } from '../lib/crypto.ts';
import { notFound } from '../lib/errors.ts';
import type { Hub } from '../ws/hub.ts';
import type { AuditService } from './audit.ts';
import type { RequestMeta } from './auth.ts';
import type { CommandService } from './commands.ts';
import { parseStoredFeatures, parseStoredState, passcodeDto, toDeviceDto } from './dto.ts';

const DEVICE_TOKEN_PREFIX = 'pcr_dev';
/** lastSeenAt/lastStats are written at most this often per device (heartbeats are frequent). */
const SEEN_WRITE_INTERVAL_MS = 60_000;

export interface RegisterDeviceInput {
  name: string;
  platform: string;
  hostname: string;
  osVersion?: string | undefined;
  agentVersion: string;
}

export class DeviceService {
  private readonly lastSeenWrite = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly hub: Hub,
    private readonly audit: AuditService,
    private readonly commands: CommandService,
  ) {}

  /** Creates a device for the user and returns its token. Only the token's hash is stored. */
  async register(
    userId: string,
    input: RegisterDeviceInput,
    meta: RequestMeta,
  ): Promise<{ deviceId: string; deviceToken: string; name: string }> {
    const token = randomToken(DEVICE_TOKEN_PREFIX);
    const now = this.clock.now();
    const device = await this.db.device.create({
      data: {
        userId,
        name: input.name,
        platform: input.platform,
        hostname: input.hostname,
        osVersion: input.osVersion ?? null,
        agentVersion: input.agentVersion,
        tokenHash: sha256(token),
        createdAt: now,
        updatedAt: now,
      },
    });
    await this.audit.record({
      action: 'device.registered',
      userId,
      deviceId: device.id,
      ip: meta.ip,
      detail: { name: device.name, platform: device.platform },
    });
    return { deviceId: device.id, deviceToken: token, name: device.name };
  }

  /** Resolves a device token to an active (non-revoked) device, or null. */
  async authenticateToken(token: string): Promise<Device | null> {
    if (!token.startsWith(`${DEVICE_TOKEN_PREFIX}_`)) return null;
    const device = await this.db.device.findUnique({ where: { tokenHash: sha256(token) } });
    if (!device || device.revoked) return null;
    return device;
  }

  /** The user's paired, active devices with live status. */
  async listForUser(userId: string): Promise<DeviceDto[]> {
    const devices = await this.db.device.findMany({
      where: { userId, revoked: false, pairedAt: { not: null } },
      orderBy: { createdAt: 'asc' },
    });
    return devices.map((d) => this.toDto(d));
  }

  /**
   * Returns the device only if it belongs to the user, is paired and is not revoked.
   * Anything else is a 404 so that other users' device ids are indistinguishable
   * from ids that do not exist.
   */
  async getOwned(userId: string, deviceId: string): Promise<Device> {
    const device = await this.db.device.findFirst({
      where: { id: deviceId, userId, revoked: false, pairedAt: { not: null } },
    });
    if (!device) throw notFound('Device not found');
    return device;
  }

  async rename(device: Device, name: string, meta: RequestMeta & { actor: 'user' | 'agent' }): Promise<DeviceDto> {
    const updated = await this.db.device.update({
      where: { id: device.id },
      data: { name, updatedAt: this.clock.now() },
    });
    const dto = this.toDto(updated);
    if (meta.actor === 'user') void this.hub.sendToAgent(device.id, { type: 'renamed', name });
    if (updated.pairedAt) this.hub.broadcastToUser(device.userId, { type: 'device_updated', device: dto });
    await this.audit.record({
      action: 'device.renamed',
      userId: device.userId,
      deviceId: device.id,
      ip: meta.ip,
      detail: { from: device.name, to: name, by: meta.actor },
    });
    return dto;
  }

  /**
   * Unpairs a device: invalidates its token, disconnects its socket immediately, fails its
   * outstanding commands and invalidates its pairing codes.
   */
  async revoke(device: Device, meta: RequestMeta & { actor: 'user' | 'agent' }): Promise<void> {
    const now = this.clock.now();
    await this.db.$transaction([
      this.db.device.update({
        where: { id: device.id },
        data: { revoked: true, revokedAt: now, tokenHash: null, updatedAt: now },
      }),
      this.db.pairingCode.updateMany({
        where: { deviceId: device.id, usedAt: null },
        data: { expiresAt: now },
      }),
    ]);
    this.hub.closeAgent(device.id, WS_CLOSE.revoked, 'This PC was removed from the account');
    this.hub.broadcastToUser(device.userId, { type: 'device_removed', deviceId: device.id });
    await this.commands.failOutstanding(device.id, 'The PC was unpaired');
    await this.audit.record({
      action: 'device.revoked',
      userId: device.userId,
      deviceId: device.id,
      ip: meta.ip,
      detail: { by: meta.actor },
    });
  }

  /** Persists last-seen time (throttled unless `force`) and optionally the latest stats. */
  async markSeen(
    deviceId: string,
    data: { force?: boolean; agentVersion?: string; stats?: SystemStats | null },
  ): Promise<void> {
    const now = this.clock.now();
    const last = this.lastSeenWrite.get(deviceId) ?? 0;
    if (!data.force && now.getTime() - last < SEEN_WRITE_INTERVAL_MS) return;
    this.lastSeenWrite.set(deviceId, now.getTime());
    await this.db.device.updateMany({
      where: { id: deviceId, revoked: false },
      data: {
        lastSeenAt: now,
        ...(data.agentVersion ? { agentVersion: data.agentVersion } : {}),
        ...(data.stats ? { lastStats: JSON.stringify(data.stats) } : {}),
      },
    });
  }

  /** v2: stores the PC's reported features and state (called only when they change). */
  async saveAgentState(
    deviceId: string,
    data: {
      features?: Feature[];
      keepAwake?: boolean;
      scheduled?: ScheduledState | null;
      passcode?: PasscodeState;
      unlockKey?: string | null;
      tabsSharing?: boolean;
    },
  ): Promise<void> {
    const device = await this.db.device.findUnique({ where: { id: deviceId }, select: { state: true } });
    if (!device) return;
    const state = parseStoredState(device.state);
    if (data.keepAwake !== undefined) state.keepAwake = data.keepAwake;
    if (data.scheduled !== undefined) state.scheduled = data.scheduled;
    if (data.passcode !== undefined) state.passcode = data.passcode;
    if (data.unlockKey !== undefined) state.unlockKey = data.unlockKey;
    if (data.tabsSharing !== undefined) state.tabsSharing = data.tabsSharing;
    await this.db.device.updateMany({
      where: { id: deviceId, revoked: false },
      data: {
        state: JSON.stringify(state),
        ...(data.features ? { features: JSON.stringify(data.features) } : {}),
      },
    });
  }

  /** Pushes the current live status of a device to its owner's phone sockets. */
  async publishStatus(deviceId: string, userId: string): Promise<void> {
    const live = this.hub.liveStatus(deviceId);
    let lastSeenAt: string | null = this.clock.now().toISOString();
    let features = live.features;
    let keepAwake = live.keepAwake;
    let scheduled = live.scheduled;
    let passcode = live.passcode;
    let unlockKey = live.unlockKey;
    let tabsSharing = live.tabsSharing;
    if (!live.online || passcode === undefined || tabsSharing === undefined) {
      const device = await this.db.device.findUnique({
        where: { id: deviceId },
        select: { lastSeenAt: true, features: true, state: true },
      });
      const stored = parseStoredState(device?.state ?? null);
      if (!live.online) {
        lastSeenAt = device?.lastSeenAt?.toISOString() ?? null;
        features = parseStoredFeatures(device?.features ?? null);
        keepAwake = stored.keepAwake;
        scheduled = stored.scheduled;
      }
      if (passcode === undefined) passcode = stored.passcode;
      if (unlockKey === undefined) unlockKey = stored.unlockKey;
      if (tabsSharing === undefined) tabsSharing = stored.tabsSharing;
    }
    this.hub.broadcastToUser(userId, {
      type: 'device_status',
      deviceId,
      online: live.online,
      paused: live.paused,
      dryRun: live.dryRun,
      lastSeenAt,
      stats: live.stats,
      features: features ?? [],
      keepAwake: keepAwake ?? false,
      scheduled: scheduled ? { action: scheduled.action, at: new Date(scheduled.at).toISOString() } : null,
      passcode: passcodeDto(passcode ?? null),
      unlockKey: unlockKey ?? null,
      tabsSharing: tabsSharing ?? false,
    });
  }

  /** v2: pushes what is playing on a PC to its owner's phone sockets. */
  publishMedia(deviceId: string, userId: string, nowPlaying: NowPlaying | null): void {
    this.hub.broadcastToUser(userId, { type: 'device_media', deviceId, nowPlaying });
  }

  toDto(device: Device): DeviceDto {
    return toDeviceDto(device, this.hub.liveStatus(device.id), this.clock.now());
  }
}
