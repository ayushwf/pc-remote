/**
 * The agent's brain, independent of Electron: sign-in and device registration, the server
 * connection, command execution and local state. The Electron app and the simulated agent
 * used by the end-to-end test both drive this class.
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import {
  type ActivityEvent,
  type ActivityType,
  type AgentCommandResult,
  COMMAND_META,
  deviceNameSchema,
  emailSchema,
  type Feature,
  firstIssueMessage,
  type NowPlaying,
  type PairingCodeResponse,
  parseCommandRequest,
  type PasscodeState,
  passwordSchema,
  type Platform,
  PROTOCOL_VERSION,
  UNLOCK_REQUEST_MAX_AGE_MS,
  unlockKeyFingerprint,
} from '@pc-remote/shared';
import type { ActivityEntry, AgentPhase, AgentSnapshot } from '../contract.ts';
import { AgentApi, ApiError, type FetchLike, type UserSession } from './api.ts';
import { agentSocketUrl, normaliseServerUrl } from './buildInfo.ts';
import {
  AgentConnection,
  type AgentConnectionOptions,
  type CommandMessage,
  type ConnectionState,
  type UnlockMessage,
} from './connection.ts';
import type { CredentialStore, StoredCredentials } from './credentials.ts';
import { CommandExecutor, describeError, DRY_RUN_TRACK, type ExecutionOutcome } from './executor.ts';
import { createDriver, type DriverOptions, type PlatformDriver } from './platform/index.ts';
import { createExec } from './runner.ts';
import { formatDuration, MemoryPasscodeStore, PasscodeManager, type PasscodeStore, type UnlockAnswer } from './passcode.ts';
import type { Argon2Params, PasscodeHasher } from './passcodeHash.ts';
import { type AgentStateStore, MemoryStateStore } from './stateStore.ts';
import { SystemInfo } from './systemInfo.ts';
import type { AgentUi, Logger, ProcessRunner } from './types.ts';

export type { ActivityEntry, AgentPhase, AgentSnapshot } from '../contract.ts';

export interface AgentServiceOptions {
  platform: Platform;
  agentVersion: string;
  dryRun: boolean;
  dryRunNote?: string | null;
  serverUrl: string;
  credentials: CredentialStore;
  ui: AgentUi;
  logger: Logger;
  runner: ProcessRunner;
  paused?: boolean;
  hostname?: string;
  osVersion?: string;
  fetchImpl?: FetchLike;
  driverOptions?: DriverOptions;
  noticeSeconds?: number;
  onPausedChange?: (paused: boolean) => void;
  onPaired?: (name: string) => void;
  connectionOptions?: Partial<Pick<AgentConnectionOptions, 'backoff' | 'livenessTimeoutMs' | 'replacedDelayMs'>>;
  /** Where the schedule, keep-awake and unsent activity survive restarts (default: memory). */
  stateStore?: AgentStateStore;
  /** Where the passcode hash, lockout and unlock key live (default: memory). */
  passcodeStore?: PasscodeStore;
  /** argon2id cost (tests use a cheap one). */
  argon2?: Argon2Params;
  /** Where argon2id runs; the PC app passes a worker-thread hasher. Default: in-process. */
  passcodeHasher?: PasscodeHasher;
}

export interface AuthInput {
  mode: 'login' | 'signup';
  email: string;
  password: string;
  confirmPassword?: string;
}

/** Commands must not run if they arrive this long after their expiry (allows for clock skew). */
const LATE_TOLERANCE_MS = 10 * 60_000;
const ACTIVITY_LIMIT = 50;
/** Unsent timeline events kept while offline (oldest dropped first). */
const ACTIVITY_QUEUE_LIMIT = 500;
/** Driver features a dry-run PC simulates. */
const SIMULATED_DRIVER_FEATURES: Feature[] = ['media', 'now_playing', 'apps', 'brightness', 'browser_tabs'];

export function isInsecureServerUrl(serverUrl: string): boolean {
  try {
    const url = new URL(serverUrl);
    if (url.protocol !== 'http:') return false;
    return !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !url.hostname.endsWith('.localhost');
  } catch {
    return false;
  }
}

export function suggestedDeviceName(hostname: string): string {
  const parsed = deviceNameSchema.safeParse(hostname.slice(0, 64));
  return parsed.success ? parsed.data : 'My PC';
}

function summarize(result: AgentCommandResult | undefined): string {
  if (!result) return 'Done.';
  switch (result.kind) {
    case 'screenshot':
      return `Screenshot sent (${result.width}×${result.height}).`;
    case 'status':
      return 'System status sent.';
    case 'apps':
      return `Listed ${result.apps.length} open app${result.apps.length === 1 ? '' : 's'}.`;
    case 'tabs':
      return `Showed ${result.count} open browser tab${result.count === 1 ? '' : 's'} to your phone.`;
    default:
      return result.message;
  }
}

export class AgentService {
  private phase: AgentPhase = 'loading';
  private serverUrl: string;
  private webUrl: string | null = null;
  private pending: { session: UserSession; email: string } | null = null;
  private credentials: StoredCredentials | null = null;
  private deviceName: string | null = null;
  private paired = false;
  private paused: boolean;
  private connection: AgentConnection | null = null;
  private connectionState: ConnectionState = 'stopped';
  private connectionDetail: string | null = null;
  private notice: string | null = null;
  private activity: ActivityEntry[] = [];
  private activityId = 0;
  // v2 state
  private features: Feature[] = [];
  private keepAwake = false;
  private tabsSharing = false;
  private nowPlaying: NowPlaying | null = null;
  private activityQueue: ActivityEvent[] = [];
  private serverProtocol = 1;
  private stopMedia: (() => void) | null = null;
  private readonly stateStore: AgentStateStore;
  /** v2 passcode; `awaitingPairing`: the server said "not paired yet", so the next pairing is new. */
  readonly passcode: PasscodeManager;
  private awaitingPairing = false;
  private securityCode: string | null = null;
  /**
   * The server's clock minus this PC's (ms), from the server's messages (2.0.2+ servers). Times
   * shared with the server are converted with it, so a wrong clock on this PC does no harm.
   */
  private serverClockOffset = 0;
  private clockWarning: string | null = null;
  private readonly listeners = new Set<(snapshot: AgentSnapshot) => void>();
  private readonly hostname: string;
  readonly driver: PlatformDriver;
  readonly systemInfo: SystemInfo;
  readonly executor: CommandExecutor;

  constructor(private readonly options: AgentServiceOptions) {
    this.serverUrl = options.serverUrl;
    this.paused = options.paused ?? false;
    this.stateStore = options.stateStore ?? new MemoryStateStore();
    this.hostname = options.hostname ?? os.hostname();
    this.passcode = new PasscodeManager({
      store: options.passcodeStore ?? new MemoryPasscodeStore(),
      ...(options.argon2 ? { argon2: options.argon2 } : {}),
      ...(options.passcodeHasher ? { hasher: options.passcodeHasher } : {}),
      events: {
        onFailedAttempt: (attemptsLeft) => {
          this.recordActivity('passcode_failed');
          options.ui.notify(
            'Wrong passcode',
            `Someone entered a wrong passcode for this PC from a phone. ${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} left before passcode entry locks.`,
          );
        },
        onLocked: (lockedUntil) => {
          this.recordActivity('passcode_locked');
          options.ui.notify(
            'Passcode entry locked',
            `Too many wrong passcodes were entered from a phone. Locked until ${new Date(lockedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`,
          );
        },
        onChanged: (kind) => this.recordActivity(kind === 'reset' ? 'passcode_reset' : 'passcode_changed'),
        onStateChange: () => {
          this.connection?.sendHeartbeatNow();
          this.emit();
        },
        onRefused: (detail) => options.logger.warn(`Refused an unlock request: ${detail}`),
        onSaveFailed: (err) => options.logger.warn(`Could not save the passcode state (the unlock attempt still counts): ${describeError(err)}`),
      },
    });
    const exec = createExec({ runner: options.runner, dryRun: options.dryRun, logger: options.logger });
    this.driver = createDriver(options.platform, exec, options.driverOptions);
    this.systemInfo = new SystemInfo({
      platform: options.platform,
      agentVersion: options.agentVersion,
      dryRun: options.dryRun,
      battery: () => this.driver.battery(),
    });
    this.executor = new CommandExecutor({
      driver: this.driver,
      ui: options.ui,
      logger: options.logger,
      dryRun: options.dryRun,
      isPaused: () => this.paused,
      systemStatus: () => this.systemInfo.status(),
      ...(options.noticeSeconds !== undefined ? { noticeSeconds: options.noticeSeconds } : {}),
      onScheduleChange: () => {
        void this.persist();
        this.connection?.sendHeartbeatNow();
        this.emit();
      },
      onScheduleSkipped: () => this.recordActivity('schedule_skipped'),
      features: () => this.features,
      keepAwake: { get: () => this.keepAwake, set: (enabled) => this.setKeepAwake(enabled) },
      media: { get: () => this.nowPlaying, set: (nowPlaying) => this.updateNowPlaying(nowPlaying) },
      tabs: {
        enabled: () => this.tabsSharing,
        passcodeSet: () => this.passcode.state.set,
        onViewed: () => {
          this.recordActivity('tabs_viewed');
          options.ui.notify(
            'Open tabs were viewed from your phone',
            'Someone looked at the browser tabs open on this PC from your phone. You can turn this off in PC Remote.',
          );
        },
      },
    });
  }

  // ----- state ---------------------------------------------------------------

  subscribe(listener: (snapshot: AgentSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  snapshot(): AgentSnapshot {
    return {
      phase: this.phase,
      serverUrl: this.serverUrl,
      insecureServer: isInsecureServerUrl(this.serverUrl),
      webUrl: this.webUrl,
      email: this.credentials?.email ?? this.pending?.email ?? null,
      deviceId: this.credentials?.deviceId ?? null,
      deviceName: this.deviceName,
      suggestedName: suggestedDeviceName(this.hostname),
      paired: this.paired,
      connection: this.connectionState,
      connectionDetail: this.connectionDetail,
      paused: this.paused,
      dryRun: this.options.dryRun,
      dryRunNote: this.options.dryRunNote ?? null,
      scheduled: this.scheduledState(),
      keepAwake: this.keepAwake,
      features: [...this.features],
      passcode: this.passcode.state,
      securityCode: this.securityCode,
      tabsSharing: this.tabsSharing,
      pendingNotice: this.executor.pendingNotice,
      credentialsPersisted: this.options.credentials.persistent,
      notice: this.notice,
      activity: [...this.activity],
      version: this.options.agentVersion,
      platform: this.options.platform,
    };
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  private api(serverUrl = this.serverUrl): AgentApi {
    return new AgentApi(serverUrl, this.options.fetchImpl, 15_000, `PCRemoteAgent/${this.options.agentVersion}`);
  }

  // ----- lifecycle -----------------------------------------------------------

  async init(): Promise<void> {
    await this.restoreState();
    await this.passcode.init();
    this.securityCode = this.passcode.publicKey ? await unlockKeyFingerprint(this.passcode.publicKey) : null;
    this.features = await this.computeFeatures();
    let stored: StoredCredentials | null = null;
    try {
      stored = await this.options.credentials.load();
    } catch (err) {
      this.options.logger.warn(`Could not read saved credentials: ${describeError(err)}`);
    }
    if (stored) {
      this.credentials = stored;
      this.serverUrl = stored.serverUrl;
      this.phase = 'ready';
      this.startConnection();
      void this.loadWebUrl();
    } else {
      this.phase = 'signed_out';
    }
    this.emit();
  }

  async dispose(): Promise<void> {
    this.stopConnection();
    this.executor.dispose();
    this.passcode.dispose();
    await this.persist();
    await this.discardPending();
    this.listeners.clear();
  }

  // ----- sign in & registration ---------------------------------------------

  async authenticate(input: AuthInput): Promise<void> {
    if (this.phase === 'ready') throw new Error('This PC is already signed in.');
    const email = emailSchema.safeParse(input.email);
    if (!email.success) throw new Error(firstIssueMessage(email.error));
    if (input.mode === 'signup') {
      const password = passwordSchema.safeParse(input.password);
      if (!password.success) throw new Error(firstIssueMessage(password.error));
      if (input.password !== input.confirmPassword) throw new Error('The passwords do not match.');
    } else if (!input.password) {
      throw new Error('Enter your password.');
    }
    const api = this.api();
    const session =
      input.mode === 'signup' ? await api.signup(email.data, input.password) : await api.login(email.data, input.password);
    await this.discardPending();
    this.pending = { session, email: email.data };
    this.phase = 'naming';
    this.notice = null;
    this.emit();
  }

  /** Leaves the "name this PC" step and ends the temporary user session. */
  async cancelAuthentication(): Promise<void> {
    await this.discardPending();
    if (this.phase === 'naming') this.phase = 'signed_out';
    this.emit();
  }

  async register(nameInput: string): Promise<void> {
    const pending = this.pending;
    if (this.phase !== 'naming' || !pending) throw new Error('Sign in first.');
    const name = deviceNameSchema.safeParse(nameInput);
    if (!name.success) throw new Error(firstIssueMessage(name.error));
    const api = this.api();
    const body = {
      name: name.data,
      platform: this.options.platform,
      hostname: this.hostname.slice(0, 255) || 'unknown',
      osVersion: (this.options.osVersion ?? os.release()).slice(0, 200),
      agentVersion: this.options.agentVersion,
    };
    let result;
    try {
      result = await api.registerDevice(pending.session.auth.accessToken, body);
    } catch (err) {
      // The access token is short-lived; refresh it once if the user took a while to choose a name.
      if (!(err instanceof ApiError && err.status === 401 && pending.session.refreshToken)) throw err;
      const refreshed = await api.refresh(pending.session.refreshToken);
      pending.session = { auth: refreshed.auth, refreshToken: refreshed.refreshToken ?? pending.session.refreshToken };
      result = await api.registerDevice(pending.session.auth.accessToken, body);
    }
    const credentials: StoredCredentials = {
      version: 1,
      serverUrl: this.serverUrl,
      deviceId: result.deviceId,
      deviceToken: result.deviceToken,
      email: pending.email,
    };
    await this.options.credentials.save(credentials);
    this.credentials = credentials;
    this.deviceName = result.name;
    this.paired = false;
    // The agent only needed the user session to register; from now on it uses its device token.
    await this.discardPending();
    this.phase = 'ready';
    this.options.logger.info('This PC is registered with the server', { deviceId: result.deviceId });
    this.startConnection();
    void this.loadWebUrl();
    this.emit();
  }

  async createPairingCode(): Promise<PairingCodeResponse> {
    const credentials = this.requireCredentials();
    try {
      const code = await this.api().createPairingCode(credentials.deviceToken);
      if (this.webUrl !== code.webUrl) {
        this.webUrl = code.webUrl;
        this.emit();
      }
      return code;
    } catch (err) {
      await this.checkRejected(err);
      throw err;
    }
  }

  async rename(nameInput: string): Promise<void> {
    const credentials = this.requireCredentials();
    const name = deviceNameSchema.safeParse(nameInput);
    if (!name.success) throw new Error(firstIssueMessage(name.error));
    try {
      const self = await this.api().rename(credentials.deviceToken, name.data);
      this.deviceName = self.name;
      this.emit();
    } catch (err) {
      await this.checkRejected(err);
      throw err;
    }
  }

  /** Removes this PC from the account (server revokes the token) and forgets the credentials. */
  async signOut(): Promise<{ warning: string | null }> {
    const credentials = this.credentials;
    let warning: string | null = null;
    this.stopConnection();
    this.executor.cancelPending('This PC was signed out of PC Remote.');
    if (credentials) {
      try {
        await this.api(credentials.serverUrl).revoke(credentials.deviceToken);
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 401)) {
          warning =
            'The server could not be reached, so this PC may still be listed on your phone. You can remove it there under Settings → Unpair.';
        }
      }
    }
    await this.options.credentials.clear();
    this.passcode.revokeAll();
    this.resetToSignedOut(null);
    return { warning };
  }

  /**
   * Browser tabs: only switched on here, from the PC app on the PC itself (the phone has no way
   * to do it), and never without a passcode.
   */
  setTabsSharing(enabled: boolean): void {
    if (enabled && !this.passcode.state.set) throw new Error('Set a passcode first: viewing browser tabs needs one.');
    if (this.tabsSharing === enabled) return;
    this.tabsSharing = enabled;
    this.recordActivity(enabled ? 'tabs_enabled' : 'tabs_disabled');
    void this.persist();
    this.connection?.sendHeartbeatNow();
    this.emit();
  }

  // ----- v2: passcode (set and reset only from the PC app) ------------------------------

  async setPasscode(passcode: string, current?: string): Promise<void> {
    await this.passcode.set(passcode, current);
  }

  async resetPasscode(passcode: string): Promise<void> {
    await this.passcode.reset(passcode);
    this.options.ui.notify('Passcode reset', 'The passcode for controlling this PC from a phone was reset on this PC.');
  }

  setServerUrl(value: string): string {
    if (this.phase === 'ready') throw new Error('Sign out before changing the server address.');
    const url = normaliseServerUrl(value);
    if (!url) throw new Error('Enter a valid server address starting with http:// or https://');
    this.serverUrl = url;
    this.webUrl = null;
    void this.discardPending();
    this.phase = 'signed_out';
    this.emit();
    return url;
  }

  // ----- local controls -----------------------------------------------------

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused && this.executor.cancelPending('Remote control was paused on the PC.')) {
      this.options.logger.info('Cancelled a pending power action because remote control was paused');
    }
    this.options.logger.info(paused ? 'Remote control paused' : 'Remote control resumed');
    this.options.onPausedChange?.(paused);
    this.connection?.sendHeartbeatNow();
    this.emit();
  }

  /** Tray/window "Cancel scheduled shutdown". */
  async cancelScheduledShutdown(): Promise<boolean> {
    const cancelled = this.executor.cancelPending('Cancelled on the PC.');
    try {
      await this.driver.abortOsShutdown();
    } catch {
      // best effort
    }
    if (cancelled) this.addActivity('Cancel shutdown', true, 'Cancelled on the PC.');
    this.emit();
    return cancelled;
  }

  reconnectNow(): void {
    this.connection?.reconnectNow();
  }

  // ----- v2: features, keep-awake, activity timeline, media -------------------------------

  /** Records a security timeline event (lock, unlock, sleep, ...) and sends it when possible. */
  recordActivity(type: ActivityType, at = Date.now(), options: { sync?: boolean } = {}): void {
    this.activityQueue.push({ id: randomUUID(), type, at: Math.max(0, Math.round(at)) });
    if (this.activityQueue.length > ACTIVITY_QUEUE_LIMIT) this.activityQueue.splice(0, this.activityQueue.length - ACTIVITY_QUEUE_LIMIT);
    if (options.sync && this.stateStore.saveSync) this.stateStore.saveSync(this.persistedState());
    else void this.persist();
    this.flushActivity();
  }

  /** Called by the host (tray, window) as well as by the keep_awake command. */
  setKeepAwake(enabled: boolean): void {
    if (this.keepAwake === enabled) return;
    this.keepAwake = enabled;
    if (!this.options.dryRun) this.options.ui.setKeepAwake?.(enabled);
    else this.options.logger.info(`[DRY RUN] would ${enabled ? 'stop' : 'allow'} the PC from sleeping`);
    void this.persist();
    this.connection?.sendHeartbeatNow();
    this.emit();
  }

  private scheduledState(): { action: 'shutdown' | 'restart' | 'sleep'; at: number } | null {
    const scheduled = this.executor.scheduledShutdown;
    return scheduled ? { action: scheduled.action, at: scheduled.executeAt } : null;
  }

  private persistedState() {
    return {
      scheduled: this.scheduledState(),
      keepAwake: this.keepAwake,
      activity: [...this.activityQueue],
      tabsSharing: this.tabsSharing,
    };
  }

  private async persist(): Promise<void> {
    try {
      await this.stateStore.save(this.persistedState());
    } catch (err) {
      this.options.logger.warn(`Could not save the PC state: ${describeError(err)}`);
    }
  }

  private async restoreState(): Promise<void> {
    let state;
    try {
      state = await this.stateStore.load();
    } catch (err) {
      this.options.logger.warn(`Could not read the saved PC state: ${describeError(err)}`);
      return;
    }
    this.activityQueue = state.activity;
    this.tabsSharing = state.tabsSharing;
    if (state.keepAwake) {
      this.keepAwake = true;
      if (!this.options.dryRun) this.options.ui.setKeepAwake?.(true);
    }
    if (state.scheduled) this.executor.restoreSchedule({ action: state.scheduled.action, executeAt: state.scheduled.at });
  }

  private async computeFeatures(): Promise<Feature[]> {
    const ui = this.options.ui;
    const features: Feature[] = ['schedule', 'activity', 'passcode'];
    if (ui.findPc) features.push('find_pc');
    if (ui.writeClipboard) features.push('clipboard');
    if (ui.setKeepAwake) features.push('keep_awake');
    if (this.options.dryRun) {
      features.push(...SIMULATED_DRIVER_FEATURES);
    } else {
      try {
        features.push(...(await this.driver.probeFeatures()));
      } catch (err) {
        this.options.logger.warn(`Could not detect PC features: ${describeError(err)}`);
      }
    }
    return [...new Set(features)];
  }

  private flushActivity(): void {
    if (this.serverProtocol < 2 || this.activityQueue.length === 0) return;
    const batch = this.activityQueue.slice(0, 50);
    this.connection?.send({ type: 'activity', events: batch });
  }

  private onActivityAck(ids: string[]): void {
    const acked = new Set(ids);
    const before = this.activityQueue.length;
    this.activityQueue = this.activityQueue.filter((event) => !acked.has(event.id));
    if (this.activityQueue.length !== before) {
      void this.persist();
      this.flushActivity(); // next batch, if any
    }
  }

  private updateNowPlaying(nowPlaying: NowPlaying | null): void {
    if (JSON.stringify(nowPlaying) === JSON.stringify(this.nowPlaying)) return;
    this.nowPlaying = nowPlaying;
    if (this.serverProtocol >= 2) this.connection?.send({ type: 'media', nowPlaying });
  }

  private startMediaWatch(): void {
    this.stopMediaWatch();
    if (!this.features.includes('now_playing')) return;
    if (this.options.dryRun) {
      this.updateNowPlaying(this.nowPlaying ?? DRY_RUN_TRACK);
      if (this.serverProtocol >= 2) this.connection?.send({ type: 'media', nowPlaying: this.nowPlaying });
      return;
    }
    const runner = this.options.runner;
    const spawn = runner.spawnLines ? runner.spawnLines.bind(runner) : undefined;
    this.stopMedia = this.driver.watchMedia(spawn, (nowPlaying) => this.updateNowPlaying(nowPlaying));
    if (this.nowPlaying && this.serverProtocol >= 2) this.connection?.send({ type: 'media', nowPlaying: this.nowPlaying });
  }

  private stopMediaWatch(): void {
    this.stopMedia?.();
    this.stopMedia = null;
  }

  clearNotice(): void {
    this.notice = null;
    this.emit();
  }

  // ----- internals ------------------------------------------------------------

  private requireCredentials(): StoredCredentials {
    if (!this.credentials || this.phase !== 'ready') throw new Error('This PC is not signed in.');
    return this.credentials;
  }

  private async loadWebUrl(): Promise<void> {
    try {
      const config = await this.api().publicConfig();
      this.webUrl = config.webUrl;
      this.emit();
    } catch {
      // shown once the server is reachable (pairing code responses also carry it)
    }
  }

  private async discardPending(): Promise<void> {
    const pending = this.pending;
    this.pending = null;
    if (!pending?.session.refreshToken) return;
    try {
      await this.api().logout(pending.session.refreshToken);
    } catch (err) {
      this.options.logger.debug(`Could not end the temporary session: ${describeError(err)}`);
    }
  }

  private resetToSignedOut(notice: string | null): void {
    this.credentials = null;
    this.deviceName = null;
    this.paired = false;
    this.phase = 'signed_out';
    this.notice = notice;
    this.connectionState = 'stopped';
    this.connectionDetail = null;
    this.emit();
  }

  private async checkRejected(err: unknown): Promise<void> {
    if (err instanceof ApiError && err.status === 401 && this.phase === 'ready') {
      await this.handleCredentialsRejected('unauthorized');
    }
  }

  private async handleCredentialsRejected(reason: 'revoked' | 'unauthorized'): Promise<void> {
    this.stopConnection();
    this.executor.cancelPending('This PC was unpaired.');
    await this.options.credentials.clear();
    const message =
      reason === 'revoked'
        ? 'This PC was removed from your account. Sign in again to reconnect it.'
        : 'This PC is no longer registered with the server. Sign in again to reconnect it.';
    this.options.logger.warn(message);
    this.options.ui.notify('PC Remote', message);
    this.resetToSignedOut(message);
  }

  private startConnection(): void {
    const credentials = this.credentials;
    if (!credentials) return;
    this.stopConnection();
    const connection = new AgentConnection({
      url: agentSocketUrl(credentials.serverUrl),
      token: credentials.deviceToken,
      agentVersion: this.options.agentVersion,
      logger: this.options.logger,
      heartbeat: async () => ({
        stats: await this.systemInfo.stats(),
        paused: this.paused,
        dryRun: this.options.dryRun,
        features: this.features,
        keepAwake: this.keepAwake,
        scheduled: this.scheduledState(),
        passcode: this.reportedPasscodeState(),
        unlockKey: this.passcode.publicKey,
        tabsSharing: this.tabsSharing,
      }),
      initialState: () => ({
        paused: this.paused,
        dryRun: this.options.dryRun,
        protocol: PROTOCOL_VERSION,
        features: this.features,
        keepAwake: this.keepAwake,
        scheduled: this.scheduledState(),
        passcode: this.reportedPasscodeState(),
        unlockKey: this.passcode.publicKey,
        tabsSharing: this.tabsSharing,
      }),
      onCommand: (message) => void this.handleCommand(connection, message),
      onCredentialsRejected: (reason) => void this.handleCredentialsRejected(reason),
      onStateChange: (state, detail) => {
        this.connectionState = state;
        this.connectionDetail = detail;
        if (state !== 'online') this.stopMediaWatch();
        this.emit();
      },
      onAuthenticated: ({ name, paired, protocol, serverTime }) => {
        this.deviceName = name;
        this.serverProtocol = protocol;
        this.noteServerTime(serverTime);
        // A PC that is not paired yet will be paired with this version: it then needs a passcode.
        if (!paired) this.awaitingPairing = true;
        else if (this.awaitingPairing) this.onNewPairing();
        this.setPaired(paired);
        if (protocol >= 2) {
          this.flushActivity();
          this.startMediaWatch();
        }
        this.emit();
      },
      onActivityAck: (ids) => this.onActivityAck(ids),
      onUnlock: (message) => void this.handleUnlock(message),
      onPaired: (name) => {
        this.deviceName = name;
        this.onNewPairing();
        this.setPaired(true);
        this.emit();
      },
      onRenamed: (name) => {
        this.deviceName = name;
        this.emit();
      },
      ...this.options.connectionOptions,
    });
    this.connection = connection;
    connection.start();
  }

  private stopConnection(): void {
    this.stopMediaWatch();
    this.connection?.stop();
    this.connection = null;
  }

  private onNewPairing(): void {
    this.awaitingPairing = false;
    void this.passcode.markRequired().catch((err: unknown) => this.options.logger.warn(`Could not save the passcode state: ${describeError(err)}`));
  }

  private async handleUnlock(message: UnlockMessage): Promise<void> {
    const deviceId = this.credentials?.deviceId;
    if (!deviceId) {
      this.options.logger.warn('Ignored an unlock request: this PC is not signed in');
      return;
    }
    this.options.logger.info('A phone sent an unlock request');
    this.noteServerTime(message.serverTime);
    let answer: UnlockAnswer;
    try {
      answer = await this.passcode.unlock(message.request, message.origin, deviceId, message.serverTime);
      // The phone compares a lockout's end with the server's clock, not this PC's.
      if (answer.lockedUntil !== undefined) answer = { ...answer, lockedUntil: this.toServerTime(answer.lockedUntil) };
    } catch (err) {
      this.options.logger.error(`Refused an unlock request: checking it failed on this PC: ${describeError(err)}`);
      answer = { outcome: 'invalid', reason: 'error' };
    }
    const log = this.options.logger;
    switch (answer.outcome) {
      case 'ok':
        log.info('A phone unlocked this PC with the passcode');
        break;
      case 'wrong':
        log.info(`A phone sent a wrong passcode (${answer.attemptsLeft ?? 0} attempts left before passcode entry locks)`);
        break;
      case 'locked':
        log.info('Refused an unlock request: passcode entry is locked after too many wrong passcodes');
        break;
      case 'not_set':
        log.info('Refused an unlock request: no passcode is set on this PC');
        break;
      case 'invalid':
        // Already logged with its precise reason.
        break;
    }
    this.connection?.send({ type: 'unlock_result', requestId: message.requestId, ...answer });
  }

  /** Learns how far this PC's clock is from the server's, and says so in the log if it is far off. */
  private noteServerTime(serverTime: number | undefined): void {
    if (serverTime === undefined) return;
    this.serverClockOffset = serverTime - Date.now();
    const off = Math.abs(this.serverClockOffset);
    if (off <= UNLOCK_REQUEST_MAX_AGE_MS) {
      this.clockWarning = null;
      return;
    }
    const warning = `This PC's clock is ${formatDuration(off)} ${this.serverClockOffset > 0 ? 'behind' : 'ahead of'} the server's.`;
    if (warning === this.clockWarning) return;
    this.clockWarning = warning;
    this.options.logger.warn(
      `${warning} PC Remote corrects for it, but other apps may not: turn on "Set time automatically" and the right time zone in the date and time settings.`,
    );
  }

  private toServerTime(pcTime: number): number {
    return Math.max(0, Math.round(pcTime + this.serverClockOffset));
  }

  /** The passcode state as the server and phones see it: a lockout's end in the server's time. */
  private reportedPasscodeState(): PasscodeState {
    const state = this.passcode.state;
    return state.lockedUntil === null ? state : { ...state, lockedUntil: this.toServerTime(state.lockedUntil) };
  }

  private setPaired(paired: boolean): void {
    const wasPaired = this.paired;
    this.paired = paired;
    if (paired && !wasPaired) {
      this.options.logger.info('Paired with a phone');
      this.options.onPaired?.(this.deviceName ?? '');
    }
  }

  private addActivity(label: string, success: boolean, message: string): void {
    this.activityId += 1;
    this.activity = [{ id: this.activityId, at: Date.now(), label, success, message }, ...this.activity].slice(
      0,
      ACTIVITY_LIMIT,
    );
  }

  private async handleCommand(connection: AgentConnection, message: CommandMessage): Promise<void> {
    const label = COMMAND_META[message.command.type].label;
    const parsed = parseCommandRequest(message.command);
    const expiresAt = Date.parse(message.expiresAt);
    let outcome: ExecutionOutcome;
    // v2 passcode: checked before anything else, so a locked PC runs nothing at all.
    const gate = this.passcode.gate(message.auth);
    if (!gate.ok) {
      outcome = { success: false, error: gate.reason };
    } else if (!parsed.ok) {
      outcome = { success: false, error: `Rejected an invalid command: ${parsed.error}` };
    } else if (Number.isFinite(expiresAt) && Date.now() + this.serverClockOffset > expiresAt + LATE_TOLERANCE_MS) {
      outcome = {
        success: false,
        error: 'The command arrived too late and was not executed. Check that the PC clock is correct.',
      };
    } else {
      this.options.logger.info(`Executing "${parsed.value.type}"${this.options.dryRun ? ' (dry run)' : ''}`, {
        commandId: message.commandId,
      });
      outcome = await this.executor.execute(message.commandId, parsed.value);
    }
    await connection.sendResult({
      commandId: message.commandId,
      success: outcome.success,
      ...(outcome.result ? { result: outcome.result } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    });
    this.addActivity(label, outcome.success, outcome.success ? summarize(outcome.result) : (outcome.error ?? 'Failed.'));
    this.emit();
    if (outcome.afterReport) {
      // Give the result a moment to leave the machine before e.g. going to sleep.
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        await outcome.afterReport();
      } catch (err) {
        const error = describeError(err);
        this.options.logger.error(`${label} failed: ${error}`);
        this.options.ui.notify(`${label} failed`, error);
      }
    }
  }
}
