/** Mapping from database rows to the API DTOs defined in @pc-remote/shared. */
import {
  type ActivityDto,
  activityTypeSchema,
  type CommandDto,
  commandResultSchema,
  commandStatusSchema,
  commandTypeSchema,
  type DeviceDto,
  type Feature,
  featureListSchema,
  type PasscodeState,
  passcodeStateSchema,
  platformSchema,
  type ScheduledState,
  scheduledStateSchema,
  type SystemStats,
  systemStatsSchema,
  unlockKeySchema,
  type UserDto,
} from '@pc-remote/shared';
import { z } from 'zod';
import type { ActivityEvent, Command, Device, User } from '../generated/prisma/client.ts';
import type { LiveStatus } from '../ws/hub.ts';

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/** Parses a JSON text column; returns null if it is missing or does not match the schema. */
export function parseJsonColumn<T>(schema: z.ZodType<T>, value: string | null): T | null {
  if (value === null) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function toUserDto(user: User): UserDto {
  return { id: user.id, email: user.email, createdAt: user.createdAt.toISOString() };
}

export function parseStoredStats(value: string | null): SystemStats | null {
  return parseJsonColumn(systemStatsSchema, value);
}

/** v2 state stored per device (last known, so the phone can show it while the PC is offline). */
export const storedStateSchema = z.object({
  keepAwake: z.boolean().default(false),
  scheduled: scheduledStateSchema.nullable().default(null),
  /** Passcode state as reported by the PC: never the passcode or its hash. */
  passcode: passcodeStateSchema.nullable().default(null),
  unlockKey: unlockKeySchema.nullable().default(null),
  tabsSharing: z.boolean().default(false),
});
export type StoredState = z.infer<typeof storedStateSchema>;

export function parseStoredFeatures(value: string | null): Feature[] {
  return parseJsonColumn(featureListSchema, value) ?? [];
}

export function parseStoredState(value: string | null): StoredState {
  return parseJsonColumn(storedStateSchema, value) ?? { keepAwake: false, scheduled: null, passcode: null, unlockKey: null, tabsSharing: false };
}

export function passcodeDto(passcode: PasscodeState | null): DeviceDto['passcode'] {
  return passcode
    ? { set: passcode.set, required: passcode.required, lockedUntil: passcode.lockedUntil === null ? null : new Date(passcode.lockedUntil).toISOString() }
    : null;
}

function scheduledDto(scheduled: ScheduledState | null): DeviceDto['scheduled'] {
  return scheduled ? { action: scheduled.action, at: new Date(scheduled.at).toISOString() } : null;
}

export function toDeviceDto(device: Device, live: LiveStatus, now: Date): DeviceDto {
  const stored = parseStoredState(device.state);
  return {
    id: device.id,
    name: device.name,
    platform: platformSchema.catch('linux').parse(device.platform),
    hostname: device.hostname,
    osVersion: device.osVersion,
    agentVersion: device.agentVersion,
    online: live.online,
    paused: live.paused,
    dryRun: live.dryRun,
    lastSeenAt: live.online ? now.toISOString() : iso(device.lastSeenAt),
    pairedAt: iso(device.pairedAt),
    createdAt: device.createdAt.toISOString(),
    stats: live.stats ?? parseStoredStats(device.lastStats),
    features: live.features ?? parseStoredFeatures(device.features),
    keepAwake: live.keepAwake ?? stored.keepAwake,
    scheduled: scheduledDto(live.scheduled === undefined ? stored.scheduled : live.scheduled),
    nowPlaying: live.nowPlaying,
    passcode: passcodeDto(live.passcode === undefined ? stored.passcode : live.passcode),
    unlockKey: live.unlockKey === undefined ? stored.unlockKey : live.unlockKey,
    tabsSharing: live.tabsSharing ?? stored.tabsSharing,
  };
}

export function toActivityDto(event: ActivityEvent): ActivityDto {
  return { id: event.id, type: activityTypeSchema.parse(event.type), at: event.occurredAt.toISOString() };
}

const paramsSchema = z.record(z.string(), z.unknown());

export function toCommandDto(command: Command): CommandDto {
  return {
    id: command.id,
    deviceId: command.deviceId,
    type: commandTypeSchema.parse(command.type),
    params: parseJsonColumn(paramsSchema, command.params) ?? {},
    status: commandStatusSchema.parse(command.status),
    result: parseJsonColumn(commandResultSchema, command.result),
    error: command.error,
    createdAt: command.createdAt.toISOString(),
    expiresAt: command.expiresAt.toISOString(),
    deliveredAt: iso(command.deliveredAt),
    completedAt: iso(command.completedAt),
  };
}
