/**
 * The PC passcode. It is set, stored and checked ONLY on this PC:
 *
 * - stored as an argon2id hash (never the passcode), in a file encrypted with the OS key store;
 * - a phone sends it end-to-end encrypted for this PC's key, so the server never sees it;
 * - 5 wrong attempts lock passcode entry for 5 minutes, then 15 min, 1 h, 4 h, 24 h;
 * - a correct passcode gets a random unlock token, valid 5 minutes, bound to the user and phone
 *   session that asked (as authenticated by the server) and usable only on this PC;
 * - once a passcode is set, every command needs a valid token. Changing or resetting the
 *   passcode (which only the PC app can do) revokes all tokens.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  type CommandAuth,
  createUnlockKeyPair,
  openUnlockRequest,
  PASSCODE_LOCKOUT_MINUTES,
  PASSCODE_MAX_ATTEMPTS,
  PASSCODE_NOT_SET_MESSAGE,
  passcodeSchema,
  type PasscodeState,
  firstIssueMessage,
  type RequestOrigin,
  type Sealed,
  sealUnlockReply,
  UNLOCK_REQUEST_MAX_AGE_MS,
  UNLOCK_REQUIRED_MESSAGE,
  UNLOCK_TTL_SECONDS,
  type UnlockOutcome,
  unlockPayloadSchema,
  type UnlockRequest,
} from '@pc-remote/shared';
import { z } from 'zod';
import { type Argon2Params, createInProcessHasher, DEFAULT_ARGON2_PARAMS, isPasscodeHash, type PasscodeHasher } from './passcodeHash.ts';

export const passcodeRecordSchema = z.object({
  /** argon2id PHC string, or null when no passcode is set. */
  hash: z.string().nullable().default(null),
  /** Set when the PC is paired with v2: commands are refused until a passcode exists. */
  required: z.boolean().default(false),
  /** Wrong attempts since the last success or lockout. */
  attempts: z.number().int().nonnegative().default(0),
  /** Lockouts in a row (picks the next lock duration). */
  level: z.number().int().nonnegative().default(0),
  lockedUntil: z.number().int().nonnegative().nullable().default(null),
  /** ECDH P-256 key pair for end-to-end encrypted unlock requests. */
  keys: z.object({ publicKey: z.string(), privateKey: z.string() }).nullable().default(null),
  /**
   * Unlocks still valid, so a restart of PC Remote does not lock phones out mid-session.
   * Only SHA-256 hashes of the tokens are kept: a hash cannot be turned back into a token.
   */
  tokens: z
    .array(z.object({ hash: z.string(), userId: z.string(), sessionId: z.string(), expiresAt: z.number().int() }))
    .max(200)
    .default([]),
});
export type PasscodeRecord = z.infer<typeof passcodeRecordSchema>;

export interface PasscodeStore {
  load(): Promise<PasscodeRecord | null>;
  save(record: PasscodeRecord): Promise<void>;
}

export class MemoryPasscodeStore implements PasscodeStore {
  record: PasscodeRecord | null;

  constructor(initial: Partial<PasscodeRecord> | null = null) {
    this.record = initial ? passcodeRecordSchema.parse(initial) : null;
  }

  load(): Promise<PasscodeRecord | null> {
    return Promise.resolve(this.record ? structuredClone(this.record) : null);
  }

  save(record: PasscodeRecord): Promise<void> {
    this.record = structuredClone(record);
    return Promise.resolve();
  }
}

export interface UnlockAnswer {
  outcome: UnlockOutcome;
  sealed?: Sealed;
  attemptsLeft?: number;
  lockedUntil?: number;
}

export type GateResult = { ok: true } | { ok: false; reason: string };

export interface PasscodeEvents {
  onFailedAttempt?(attemptsLeft: number): void;
  onLocked?(lockedUntil: number): void;
  onChanged?(kind: 'set' | 'changed' | 'reset'): void;
  /** The reported state (set / required / locked) changed. */
  onStateChange?(): void;
  onRefused?(reason: string): void;
}

interface TokenEntry {
  userId: string;
  sessionId: string;
  expiresAt: number;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export class PasscodeManager {
  private record: PasscodeRecord = passcodeRecordSchema.parse({});
  /** sha256(token) -> who may use it, until when. Memory only: a restart locks every phone. */
  private readonly tokens = new Map<string, TokenEntry>();
  private static readonly MAX_TOKENS = 200;
  /** One-time phone keys already used (replay protection). */
  private readonly seenKeys = new Map<string, number>();
  /** Attempts are checked one after another, so parallel guesses cannot race the counter. */
  private queue: Promise<unknown> = Promise.resolve();
  private lockTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly options: {
      store: PasscodeStore;
      now?: () => number;
      argon2?: Argon2Params;
      /** Where argon2id runs (the PC app uses a worker thread). Default: in-process. */
      hasher?: PasscodeHasher;
      events?: PasscodeEvents;
    },
  ) {
    this.hasher = options.hasher ?? createInProcessHasher();
  }

  private readonly hasher: PasscodeHasher;

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  async init(): Promise<void> {
    let loaded: PasscodeRecord | null;
    try {
      loaded = await this.options.store.load();
    } catch {
      loaded = null;
    }
    this.record = loaded ?? passcodeRecordSchema.parse({});
    if (this.record.hash !== null && !isPasscodeHash(this.record.hash)) this.record.hash = null;
    const now = this.now();
    for (const token of this.record.tokens) {
      if (token.expiresAt > now) this.tokens.set(token.hash, { userId: token.userId, sessionId: token.sessionId, expiresAt: token.expiresAt });
    }
    if (!this.record.keys) {
      this.record.keys = await createUnlockKeyPair();
      await this.persist();
    }
    this.armLockTimer();
  }

  dispose(): void {
    if (this.lockTimer) clearTimeout(this.lockTimer);
    this.lockTimer = null;
  }

  get state(): PasscodeState {
    const lockedUntil = this.record.lockedUntil !== null && this.record.lockedUntil > this.now() ? this.record.lockedUntil : null;
    return { set: this.record.hash !== null, required: this.record.required, lockedUntil };
  }

  get publicKey(): string | null {
    return this.record.keys?.publicKey ?? null;
  }

  /** A newly paired PC must have a passcode before it accepts commands. */
  async markRequired(): Promise<void> {
    if (this.record.required) return;
    this.record.required = true;
    await this.persist();
    this.options.events?.onStateChange?.();
  }

  /** Sets the first passcode, or changes it (then the current one is needed). PC app only. */
  async set(passcode: string, current?: string): Promise<void> {
    const parsed = passcodeSchema.safeParse(passcode);
    if (!parsed.success) throw new Error(firstIssueMessage(parsed.error));
    const existing = this.record.hash;
    if (existing !== null && (current === undefined || !(await this.hasher.verify(current, existing)))) {
      throw new Error('The current passcode is not correct.');
    }
    await this.replace(parsed.data, existing === null ? 'set' : 'changed');
  }

  /** "Forgot passcode": a new passcode without the old one. Only offered on the PC itself. */
  async reset(passcode: string): Promise<void> {
    const parsed = passcodeSchema.safeParse(passcode);
    if (!parsed.success) throw new Error(firstIssueMessage(parsed.error));
    await this.replace(parsed.data, 'reset');
  }

  private async replace(passcode: string, kind: 'set' | 'changed' | 'reset'): Promise<void> {
    this.record.hash = await this.hasher.hash(passcode, this.options.argon2 ?? DEFAULT_ARGON2_PARAMS);
    this.record.attempts = 0;
    this.record.level = 0;
    this.record.lockedUntil = null;
    this.tokens.clear();
    await this.persist();
    this.armLockTimer();
    this.options.events?.onChanged?.(kind);
    this.options.events?.onStateChange?.();
  }

  /** Answers an unlock request from a phone (one attempt at a time). */
  unlock(request: UnlockRequest, origin: RequestOrigin, deviceId: string): Promise<UnlockAnswer> {
    const attempt = this.queue.then(() => this.tryUnlock(request, origin, deviceId));
    this.queue = attempt.catch(() => undefined);
    return attempt;
  }

  private async tryUnlock(request: UnlockRequest, origin: RequestOrigin, deviceId: string): Promise<UnlockAnswer> {
    const keys = this.record.keys;
    if (!keys) return { outcome: 'invalid' };
    const now = this.now();
    for (const [key, until] of this.seenKeys) if (until <= now) this.seenKeys.delete(key);
    if (this.seenKeys.has(request.epk)) {
      this.options.events?.onRefused?.('a repeated unlock request');
      return { outcome: 'invalid' };
    }

    let opened: Awaited<ReturnType<typeof openUnlockRequest>>;
    try {
      // Fails unless it was sealed for this PC's key and this PC's id, and not tampered with.
      opened = await openUnlockRequest(keys, deviceId, request);
    } catch {
      this.options.events?.onRefused?.('an unlock request that was not sealed for this PC');
      return { outcome: 'invalid' };
    }
    this.seenKeys.set(request.epk, now + 2 * UNLOCK_REQUEST_MAX_AGE_MS);
    const payload = unlockPayloadSchema.safeParse(opened.payload);
    if (!payload.success) return { outcome: 'invalid' };
    if (Math.abs(now - payload.data.ts) > UNLOCK_REQUEST_MAX_AGE_MS) {
      this.options.events?.onRefused?.('an old unlock request (or the phone and PC clocks differ by more than 5 minutes)');
      return { outcome: 'invalid' };
    }

    const hash = this.record.hash;
    if (hash === null) return { outcome: 'not_set' };
    const locked = this.state.lockedUntil;
    if (locked !== null) return { outcome: 'locked', lockedUntil: locked };

    if (!(await this.hasher.verify(payload.data.pin, hash))) return this.wrongAttempt(now);

    this.record.attempts = 0;
    this.record.level = 0;
    this.record.lockedUntil = null;
    const token = randomBytes(32).toString('base64url');
    const ttl = UNLOCK_TTL_SECONDS * 1000;
    for (const [key, entry] of this.tokens) if (entry.expiresAt <= now) this.tokens.delete(key);
    if (this.tokens.size >= PasscodeManager.MAX_TOKENS) {
      const oldest = this.tokens.keys().next().value;
      if (oldest !== undefined) this.tokens.delete(oldest);
    }
    this.tokens.set(sha256(token), { userId: origin.userId, sessionId: origin.sessionId, expiresAt: now + ttl });
    await this.persist();
    return { outcome: 'ok', sealed: await sealUnlockReply(opened.channel, { token, expiresIn: ttl }) };
  }

  private async wrongAttempt(now: number): Promise<UnlockAnswer> {
    this.record.attempts += 1;
    if (this.record.attempts >= PASSCODE_MAX_ATTEMPTS) {
      const minutes = PASSCODE_LOCKOUT_MINUTES[Math.min(this.record.level, PASSCODE_LOCKOUT_MINUTES.length - 1)] ?? 1440;
      const lockedUntil = now + minutes * 60_000;
      this.record.lockedUntil = lockedUntil;
      this.record.level += 1;
      this.record.attempts = 0;
      this.tokens.clear();
      await this.persist();
      this.armLockTimer();
      this.options.events?.onLocked?.(lockedUntil);
      this.options.events?.onStateChange?.();
      return { outcome: 'locked', lockedUntil };
    }
    await this.persist();
    const attemptsLeft = PASSCODE_MAX_ATTEMPTS - this.record.attempts;
    this.options.events?.onFailedAttempt?.(attemptsLeft);
    return { outcome: 'wrong', attemptsLeft };
  }

  /**
   * May this command run? Without a passcode: yes (unless one is required). With one: only with
   * a token this PC issued, still valid, to the same user and phone session that sent it.
   */
  gate(auth: CommandAuth | undefined): GateResult {
    if (this.record.hash === null) {
      return this.record.required ? { ok: false, reason: PASSCODE_NOT_SET_MESSAGE } : { ok: true };
    }
    const refused: GateResult = { ok: false, reason: UNLOCK_REQUIRED_MESSAGE };
    if (!auth?.token) return refused;
    const key = sha256(auth.token);
    const entry = this.tokens.get(key);
    if (!entry) return refused;
    if (entry.expiresAt <= this.now()) {
      this.tokens.delete(key);
      return refused;
    }
    if (entry.userId !== auth.userId || entry.sessionId !== auth.sessionId) return refused;
    return { ok: true };
  }

  /** Locks every phone again (passcode changed, reset, lockout, sign-out). */
  revokeAll(): void {
    if (this.tokens.size === 0) return;
    this.tokens.clear();
    void this.persist().catch(() => undefined);
  }

  /** Tells listeners when a lockout ends, so the phone stops showing it. */
  private armLockTimer(): void {
    if (this.lockTimer) clearTimeout(this.lockTimer);
    this.lockTimer = null;
    const until = this.state.lockedUntil;
    if (until === null) return;
    this.lockTimer = setTimeout(() => {
      this.lockTimer = null;
      this.options.events?.onStateChange?.();
    }, Math.min(until - this.now() + 50, 2_000_000_000));
    this.lockTimer.unref?.();
  }

  private async persist(): Promise<void> {
    this.record.tokens = [...this.tokens].map(([hash, entry]) => ({ hash, ...entry }));
    await this.options.store.save(structuredClone(this.record));
  }
}
