/** REST API request/response contracts (JSON). Dates are ISO-8601 strings. */
import { z } from 'zod';
import {
  commandResultSchema,
  commandStatusSchema,
  commandTypeSchema,
  systemStatsSchema,
} from './commands.ts';
import { PASSWORD_MAX_LENGTH } from './constants.ts';
import { activityTypeSchema, featureListSchema, nowPlayingSchema, scheduleActionSchema } from './features.ts';
import { sealedSchema } from './passcode.ts';
import {
  deviceNameSchema,
  emailSchema,
  pairingCodeSchema,
  passwordSchema,
  platformSchema,
} from './validation.ts';

// ----- Auth ---------------------------------------------------------------

export const signupRequestSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
});
export type SignupRequest = z.input<typeof signupRequestSchema>;

export const loginRequestSchema = z.object({
  email: emailSchema,
  // Do not enforce the signup policy on login (it could change); only bound the size.
  password: z.string().min(1, 'Password is required').max(PASSWORD_MAX_LENGTH),
});
export type LoginRequest = z.input<typeof loginRequestSchema>;

export const userDtoSchema = z.object({
  id: z.string(),
  email: z.string(),
  createdAt: z.string(),
});
export type UserDto = z.infer<typeof userDtoSchema>;

/** Returned by signup, login and refresh. The refresh token travels in an HttpOnly cookie. */
export const authResponseSchema = z.object({
  user: userDtoSchema,
  accessToken: z.string(),
  accessTokenExpiresAt: z.string(),
});
export type AuthResponse = z.infer<typeof authResponseSchema>;

// ----- Devices ------------------------------------------------------------

/** The passcode state of a PC as the phone sees it (lockedUntil as an ISO time). */
export const devicePasscodeSchema = z.object({
  set: z.boolean(),
  required: z.boolean(),
  lockedUntil: z.string().nullable(),
});
export type DevicePasscode = z.infer<typeof devicePasscodeSchema>;

export const deviceDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  platform: platformSchema,
  hostname: z.string(),
  osVersion: z.string().nullable(),
  agentVersion: z.string().nullable(),
  online: z.boolean(),
  paused: z.boolean(),
  dryRun: z.boolean(),
  lastSeenAt: z.string().nullable(),
  pairedAt: z.string().nullable(),
  createdAt: z.string(),
  stats: systemStatsSchema.nullable(),
  // v2 (defaults keep older payloads valid). A PC running v1 reports no features.
  // Lenient: names this version does not know are dropped (a newer server may add features).
  features: featureListSchema.default([]),
  keepAwake: z.boolean().default(false),
  /** A shutdown/restart/sleep scheduled on the PC (kept on the PC, last known state). */
  scheduled: z.object({ action: scheduleActionSchema, at: z.string() }).nullable().default(null),
  /** What is playing on the PC right now (only while it is online). */
  nowPlaying: nowPlayingSchema.nullable().default(null),
  /** Passcode state reported by the PC (null: the PC has not reported one, e.g. v1). */
  passcode: devicePasscodeSchema.nullable().default(null),
  /** The PC's public key for end-to-end encrypted unlock requests. */
  unlockKey: z.string().nullable().default(null),
  /** Viewing open browser tabs is allowed (only ever switched on in the PC app, on the PC). */
  tabsSharing: z.boolean().default(false),
});
export type DeviceDto = z.infer<typeof deviceDtoSchema>;

export const deviceListResponseSchema = z.object({ devices: z.array(deviceDtoSchema) });
export type DeviceListResponse = z.infer<typeof deviceListResponseSchema>;

export const deviceResponseSchema = z.object({ device: deviceDtoSchema });
export type DeviceResponse = z.infer<typeof deviceResponseSchema>;

export const renameDeviceRequestSchema = z.object({ name: deviceNameSchema });
export type RenameDeviceRequest = z.input<typeof renameDeviceRequestSchema>;

// ----- Commands -----------------------------------------------------------

export const commandDtoSchema = z.object({
  id: z.string(),
  deviceId: z.string(),
  type: commandTypeSchema,
  params: z.record(z.string(), z.unknown()),
  status: commandStatusSchema,
  result: commandResultSchema.nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
  deliveredAt: z.string().nullable(),
  completedAt: z.string().nullable(),
});
export type CommandDto = z.infer<typeof commandDtoSchema>;

export const commandResponseSchema = z.object({ command: commandDtoSchema });
export type CommandResponse = z.infer<typeof commandResponseSchema>;

export const commandListResponseSchema = z.object({ commands: z.array(commandDtoSchema) });
export type CommandListResponse = z.infer<typeof commandListResponseSchema>;

// ----- Activity timeline ---------------------------------------------------------

export const activityDtoSchema = z.object({
  id: z.string(),
  type: activityTypeSchema,
  /** ISO time the event happened on the PC. */
  at: z.string(),
});
export type ActivityDto = z.infer<typeof activityDtoSchema>;

/** Lenient: events of a type this version does not know (from a newer server) are skipped. */
export const activityListResponseSchema = z.object({
  events: z
    .array(z.unknown())
    .max(1000)
    .transform((items) =>
      items.flatMap((item) => {
        const parsed = activityDtoSchema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      }),
    ),
});
export type ActivityListResponse = z.infer<typeof activityListResponseSchema>;

// ----- Pairing ------------------------------------------------------------

export const pairingConfirmRequestSchema = z.object({ code: pairingCodeSchema });
export type PairingConfirmRequest = z.input<typeof pairingConfirmRequestSchema>;

export const pairingCodeResponseSchema = z.object({
  code: z.string(),
  expiresAt: z.string(),
  ttlSeconds: z.number().int().positive(),
  /** URL encoded in the QR code; opens the phone app with the code pre-filled. */
  pairUrl: z.string(),
  /** The phone app's address, shown as text next to the QR code. */
  webUrl: z.string(),
});
export type PairingCodeResponse = z.infer<typeof pairingCodeResponseSchema>;

// ----- Agent (PC) ---------------------------------------------------------

export const registerDeviceRequestSchema = z.object({
  name: deviceNameSchema,
  platform: platformSchema,
  hostname: z.string().trim().min(1).max(255),
  osVersion: z.string().trim().max(200).optional(),
  agentVersion: z.string().trim().min(1).max(50),
});
export type RegisterDeviceRequest = z.input<typeof registerDeviceRequestSchema>;

export const registerDeviceResponseSchema = z.object({
  deviceId: z.string(),
  /** Shown exactly once. The server only keeps its SHA-256 hash. */
  deviceToken: z.string(),
  name: z.string(),
});
export type RegisterDeviceResponse = z.infer<typeof registerDeviceResponseSchema>;

export const agentSelfResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  paired: z.boolean(),
  pairedAt: z.string().nullable(),
});
export type AgentSelfResponse = z.infer<typeof agentSelfResponseSchema>;

// ----- Misc ---------------------------------------------------------------

export const publicConfigSchema = z.object({
  webUrl: z.string(),
  serverVersion: z.string(),
  commandTtlSeconds: z.number().int().positive(),
  pairingCodeTtlSeconds: z.number().int().positive(),
});
export type PublicConfig = z.infer<typeof publicConfigSchema>;

export const API_ERROR_CODES = [
  'bad_request',
  'validation_error',
  'unauthorized',
  'token_expired',
  'forbidden',
  'not_found',
  'conflict',
  'invalid_code',
  'rate_limited',
  'payload_too_large',
  'not_supported',
  'internal_error',
  // v2 passcode
  'unlock_required',
  'wrong_passcode',
  'passcode_locked',
  'passcode_not_set',
  'pc_offline',
  'pc_timeout',
  'tabs_off',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    /** v2: extra facts for some errors (e.g. wrong passcode: attempts left). */
    details: z
      .object({
        attemptsLeft: z.number().int().nonnegative().optional(),
        lockedUntil: z.string().optional(),
        /** Why a PC could not read an unlock request (UNLOCK_INVALID_REASONS). */
        reason: z.string().max(40).optional(),
      })
      .optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof apiErrorSchema>;

// ----- Pairing URLs -------------------------------------------------------

/**
 * The pairing code goes in the URL fragment so it never reaches server access logs.
 * Example: https://remote.example.com/pair#code=123456
 */
export function buildPairUrl(webUrl: string, code: string): string {
  return `${webUrl.replace(/\/+$/, '')}/pair#code=${code}`;
}

/** Extracts a 6-digit code from a scanned QR payload or pasted text (bare code or pair URL). */
export function extractPairingCode(text: string): string | null {
  const trimmed = text.trim();
  if (/^\d{6}$/.test(trimmed)) return trimmed;
  const match = /[#?&]code=(\d{6})(?!\d)/.exec(trimmed);
  return match?.[1] ?? null;
}

// ----- Passcode unlock (v2) ---------------------------------------------------------------

/** Body of POST /api/devices/:id/commands: the command, plus the unlock token for a PC with a passcode. */
export const sendCommandBodySchema = z.object({ unlockToken: z.string().max(64).optional() });

/** Answer to POST /api/devices/:id/unlock: the PC's grant, sealed for the phone. */
export const unlockResponseSchema = z.object({ sealed: sealedSchema });
export type UnlockResponse = z.infer<typeof unlockResponseSchema>;
