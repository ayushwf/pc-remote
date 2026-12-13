/**
 * v2 control passcode (PIN) for a PC.
 *
 * - It is set, stored (argon2id hash) and checked ONLY on the PC. The server never stores it,
 *   never logs it and never even sees it: the phone encrypts it end-to-end for the PC (see
 *   unlockCrypto.ts) and the server relays the ciphertext.
 * - A correct passcode gets an unlock token from the PC, valid for 5 minutes and bound to that
 *   PC and that phone session (user + session id, as authenticated by the server). Every command
 *   must carry it; the PC refuses commands without a valid one.
 * - 5 wrong attempts lock passcode entry for 5 minutes, then longer each time (enforced on the PC).
 */
import { z } from 'zod';

export const PASSCODE_MIN_LENGTH = 4;
export const PASSCODE_MAX_LENGTH = 8;

export const passcodeSchema = z
  .string()
  .regex(/^\d+$/, 'Use digits only.')
  .min(PASSCODE_MIN_LENGTH, `Use at least ${PASSCODE_MIN_LENGTH} digits.`)
  .max(PASSCODE_MAX_LENGTH, `Use at most ${PASSCODE_MAX_LENGTH} digits.`);

/** How long an unlock lasts. */
export const UNLOCK_TTL_SECONDS = 5 * 60;
/** Wrong attempts allowed before passcode entry is locked. */
export const PASSCODE_MAX_ATTEMPTS = 5;
/** Lock durations for the 1st, 2nd, 3rd ... lockout in a row; the last one repeats. */
export const PASSCODE_LOCKOUT_MINUTES = [5, 15, 60, 240, 1440] as const;
/** An encrypted unlock request older than this (phone clock vs PC clock) is refused as a replay. */
export const UNLOCK_REQUEST_MAX_AGE_MS = 5 * 60_000;

/** The PC's passcode state, reported by the PC and shown on the phone. */
export const passcodeStateSchema = z.object({
  /** A passcode is set: commands need an unlock token. */
  set: z.boolean(),
  /** Newly paired PCs refuse commands until a passcode is set on the PC. */
  required: z.boolean(),
  /** Epoch ms (PC clock) until which passcode entry is locked, after too many wrong attempts. */
  lockedUntil: z.number().int().nonnegative().nullable(),
});
export type PasscodeState = z.infer<typeof passcodeStateSchema>;

const base64url = z.string().regex(/^[A-Za-z0-9_-]*$/, 'Invalid encoding');

/** The PC's public key for unlock requests: ECDH P-256, uncompressed point (65 bytes), base64url. */
export const unlockKeySchema = base64url.length(87);

/** AES-256-GCM ciphertext (with its tag) and IV, base64url. */
export const sealedSchema = z.strictObject({
  iv: base64url.length(16),
  ct: base64url.min(24).max(2048),
});
export type Sealed = z.infer<typeof sealedSchema>;

/** An unlock request: sealed with a one-time phone key (`epk`) and the PC's public key. */
export const unlockRequestSchema = z.strictObject({
  epk: unlockKeySchema,
  iv: base64url.length(16),
  ct: base64url.min(24).max(2048),
});
export type UnlockRequest = z.infer<typeof unlockRequestSchema>;

/** What the phone encrypts for the PC. */
export const unlockPayloadSchema = z.strictObject({
  pin: passcodeSchema,
  /** Phone clock (epoch ms); old requests are refused. */
  ts: z.number().int().nonnegative(),
});
export type UnlockPayload = z.infer<typeof unlockPayloadSchema>;

/** The unlock token: 32 random bytes, base64url. */
export const unlockTokenSchema = base64url.length(43);

/** What the PC encrypts for the phone after a correct passcode. */
export const unlockGrantSchema = z.strictObject({
  token: unlockTokenSchema,
  /** Validity in ms (relative, because the phone and PC clocks may differ). */
  expiresIn: z.number().int().positive().max(UNLOCK_TTL_SECONDS * 1000),
});
export type UnlockGrant = z.infer<typeof unlockGrantSchema>;

export const UNLOCK_OUTCOMES = ['ok', 'wrong', 'locked', 'not_set', 'invalid'] as const;
export type UnlockOutcome = (typeof UNLOCK_OUTCOMES)[number];

/**
 * Why a PC answered 'invalid' (sent by PC Remote 2.0.2 and newer; older PCs send no reason).
 *   key_mismatch  not encrypted for this PC's current key and id (an outdated key on the phone)
 *   clock         the phone's and the PC's clocks differ by more than 5 minutes
 *   replay        this exact request was already used
 *   bad_request   decrypted, but not a passcode request (the phone app is outdated)
 *   no_key        the PC has no usable key of its own
 *   error         the PC failed while checking it (see its log)
 */
export const UNLOCK_INVALID_REASONS = ['key_mismatch', 'clock', 'replay', 'bad_request', 'no_key', 'error'] as const;
export type UnlockInvalidReason = (typeof UNLOCK_INVALID_REASONS)[number];

/** Refusals by the PC (also matched by the phone to show the keypad again). */
export const UNLOCK_REQUIRED_MESSAGE = 'This PC is locked. Enter its passcode on your phone to control it.';
export const PASSCODE_NOT_SET_MESSAGE = 'Set a passcode in PC Remote on this PC before controlling it from your phone.';
