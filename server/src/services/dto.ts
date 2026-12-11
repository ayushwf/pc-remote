/** Mapping from database rows to the API DTOs defined in @pc-remote/shared. */
import {
  type CommandDto,
  commandResultSchema,
  commandStatusSchema,
  commandTypeSchema,
  type DeviceDto,
  platformSchema,
  type SystemStats,
  systemStatsSchema,
  type UserDto,
} from '@pc-remote/shared';
import { z } from 'zod';
import type { Command, Device, User } from '../generated/prisma/client.ts';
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

export function toDeviceDto(device: Device, live: LiveStatus, now: Date): DeviceDto {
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
  };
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
