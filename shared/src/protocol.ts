/**
 * WebSocket protocol between the server and its two kinds of clients:
 *   /ws/agent  - the PC agent (device token auth)
 *   /ws/client - the phone app (access token auth)
 * Every frame is a JSON object with a `type` discriminator. The first frame a client
 * sends must be `auth`.
 */
import { z } from 'zod';
import { commandDtoSchema, deviceDtoSchema } from './api.ts';
import { agentCommandResultSchema, commandTypeSchema, systemStatsSchema } from './commands.ts';
import { ERROR_MESSAGE_MAX_LENGTH } from './constants.ts';
import { activityEventSchema, featureListSchema, nowPlayingSchema, scheduledStateSchema } from './features.ts';

/**
 * Protocol version. 1 = the original release; 2 adds PC features, live media, the activity
 * timeline and scheduled actions. Each side only uses v2 messages after the other confirmed v2
 * (the PC in its auth frame, the server in auth_ok), so v1 and v2 PCs and servers interoperate.
 */
export const PROTOCOL_VERSION = 2;

/** v2 state a PC reports with its auth frame and heartbeats. */
const agentStateFields = {
  features: featureListSchema.optional(),
  keepAwake: z.boolean().optional(),
  scheduled: scheduledStateSchema.nullable().optional(),
};

// ----- Agent -> Server ------------------------------------------------------

export const agentAuthMessageSchema = z.object({
  type: z.literal('auth'),
  token: z.string().min(16).max(256),
  agentVersion: z.string().min(1).max(50),
  /** Current state, so the phone sees it as soon as the PC is online (heartbeats follow). */
  paused: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  protocol: z.number().int().positive().optional(),
  ...agentStateFields,
});

export const agentHeartbeatMessageSchema = z.object({
  type: z.literal('heartbeat'),
  stats: systemStatsSchema,
  paused: z.boolean(),
  dryRun: z.boolean(),
  ...agentStateFields,
});

/** v2: what is playing on the PC changed (sent on change only). */
export const agentMediaMessageSchema = z.object({
  type: z.literal('media'),
  nowPlaying: nowPlayingSchema.nullable(),
});

/** v2: security timeline events recorded on the PC (acknowledged with activity_ack). */
export const agentActivityMessageSchema = z.object({
  type: z.literal('activity'),
  events: z.array(activityEventSchema).min(1).max(50),
});

export const agentCommandResultMessageSchema = z.object({
  type: z.literal('command_result'),
  commandId: z.string().min(1).max(64),
  success: z.boolean(),
  result: agentCommandResultSchema.optional(),
  error: z.string().max(ERROR_MESSAGE_MAX_LENGTH).optional(),
});

export const agentToServerMessageSchema = z.discriminatedUnion('type', [
  agentAuthMessageSchema,
  agentHeartbeatMessageSchema,
  agentCommandResultMessageSchema,
  agentMediaMessageSchema,
  agentActivityMessageSchema,
]);
export type AgentToServerMessage = z.infer<typeof agentToServerMessageSchema>;
export type AgentHeartbeatMessage = z.infer<typeof agentHeartbeatMessageSchema>;
export type AgentCommandResultMessage = z.infer<typeof agentCommandResultMessageSchema>;

// ----- Server -> Agent ------------------------------------------------------

export const serverToAgentMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('auth_ok'),
    deviceId: z.string(),
    name: z.string(),
    paired: z.boolean(),
    heartbeatIntervalMs: z.number().int().positive(),
    /** v2 servers say which protocol they speak; v1 servers leave it out. */
    protocol: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('command'),
    commandId: z.string(),
    // Params are re-validated by the agent with parseCommandRequest().
    command: z.object({ type: commandTypeSchema, params: z.unknown() }),
    expiresAt: z.string(),
  }),
  z.object({ type: z.literal('paired'), name: z.string() }),
  z.object({ type: z.literal('renamed'), name: z.string() }),
  z.object({ type: z.literal('error'), message: z.string() }),
  z.object({ type: z.literal('activity_ack'), ids: z.array(z.string()).max(50) }),
]);
export type ServerToAgentMessage = z.infer<typeof serverToAgentMessageSchema>;

// ----- Phone -> Server ------------------------------------------------------

export const clientToServerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auth'), accessToken: z.string().min(1).max(4096) }),
]);
export type ClientToServerMessage = z.infer<typeof clientToServerMessageSchema>;

// ----- Server -> Phone ------------------------------------------------------

export const deviceStatusEventSchema = z.object({
  type: z.literal('device_status'),
  deviceId: z.string(),
  online: z.boolean(),
  paused: z.boolean(),
  dryRun: z.boolean(),
  lastSeenAt: z.string().nullable(),
  stats: systemStatsSchema.nullable(),
  // v2 (optional so older events stay valid)
  features: z.array(z.string()).optional(),
  keepAwake: z.boolean().optional(),
  scheduled: z.object({ action: z.enum(['shutdown', 'restart', 'sleep']), at: z.string() }).nullable().optional(),
});
export type DeviceStatusEvent = z.infer<typeof deviceStatusEventSchema>;

export const deviceMediaEventSchema = z.object({
  type: z.literal('device_media'),
  deviceId: z.string(),
  nowPlaying: nowPlayingSchema.nullable(),
});
export type DeviceMediaEvent = z.infer<typeof deviceMediaEventSchema>;

export const serverToClientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auth_ok'), userId: z.string() }),
  deviceStatusEventSchema,
  deviceMediaEventSchema,
  z.object({ type: z.literal('device_updated'), device: deviceDtoSchema }),
  z.object({ type: z.literal('device_removed'), deviceId: z.string() }),
  z.object({ type: z.literal('command_update'), command: commandDtoSchema }),
]);
export type ServerToClientMessage = z.infer<typeof serverToClientMessageSchema>;

/** Parses a raw frame; returns null for invalid JSON or schema violations. */
export function parseMessage<T>(schema: z.ZodType<T>, raw: unknown): T | null {
  let data: unknown;
  try {
    data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  const parsed = schema.safeParse(data);
  return parsed.success ? parsed.data : null;
}
