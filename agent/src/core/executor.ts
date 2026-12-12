/**
 * Maps each validated command to its hard-coded implementation.
 *
 * SECURITY: there is no generic "run this" path. Every command type has a fixed handler that
 * calls a fixed platform driver method; parameters were validated with the shared zod schemas
 * (and URLs are re-checked here). In dry-run mode side effects are logged, never executed
 * (enforced again at the exec layer, see runner.ts).
 */
import {
  type AgentCommandResult,
  type AppInfo,
  COMMAND_FEATURE,
  type CommandRequest,
  ERROR_MESSAGE_MAX_LENGTH,
  type Feature,
  FIND_PC_SECONDS,
  isSafeHttpUrl,
  type NowPlaying,
  POWER_ACTION_NOTICE_SECONDS,
  SCREENSHOT_MAX_BYTES,
  type ScheduleAction,
  scheduleTimeError,
  type SystemStatus,
  TABS_NEED_PASSCODE_MESSAGE,
  TABS_OFF_MESSAGE,
} from '@pc-remote/shared';
import { type AppTarget, type BrowserTabs, clampPercent, isProtectedProcess, type PlatformDriver } from './platform/driver.ts';
import { placeholderScreenshot } from './png.ts';
import type { AgentUi, BrightnessOp, Logger, MediaAction, PowerAction, VolumeOp, VolumeState } from './types.ts';

export interface ExecutionOutcome {
  success: boolean;
  result?: AgentCommandResult;
  error?: string;
  /** Work to run after the result has been reported (sleep blocks until the PC wakes up). */
  afterReport?: () => Promise<void>;
}

export interface ScheduledInfo {
  action: ScheduleAction;
  /** Epoch milliseconds. */
  executeAt: number;
}

/** @deprecated v1 name, kept for readability in older call sites. */
export type ScheduledShutdownInfo = ScheduledInfo;

/** Apps shown in dry-run mode (nothing on the real PC is listed or closed). */
export const DRY_RUN_APPS: readonly AppInfo[] = [
  { pid: 4242, name: 'notepad', label: 'Notepad', title: 'Shopping list.txt - Notepad', icon: null },
  { pid: 5151, name: 'chrome', label: 'Google Chrome', title: 'PC Remote - Google Chrome', icon: null },
  { pid: 6262, name: 'Spotify', label: 'Spotify', title: 'Spotify Premium', icon: null },
];

/** Browser tabs shown in dry-run mode (nothing is read from the real browsers). */
export const DRY_RUN_TABS: BrowserTabs = {
  method: 'uia',
  windows: [
    {
      browser: 'Chrome',
      title: 'PC Remote - Google Chrome',
      tabs: [{ title: 'PC Remote', active: true }, { title: 'Weather this week' }, { title: 'Simple tomato pasta' }],
    },
    { browser: 'Firefox', title: 'Release notes - Mozilla Firefox', tabs: [{ title: 'Release notes', active: true }] },
  ],
  count: 4,
};

/** "Now playing" shown in dry-run mode. */
export const DRY_RUN_TRACK: NowPlaying = {
  title: 'Simulated Track',
  artist: 'Dry Run Band',
  album: 'Nothing Was Executed',
  app: 'Dry run',
  status: 'playing',
  art: null,
};

export interface CommandExecutorOptions {
  driver: PlatformDriver;
  ui: AgentUi;
  logger: Logger;
  dryRun: boolean;
  isPaused: () => boolean;
  systemStatus: () => Promise<SystemStatus>;
  /** Length of the on-screen notice before shutdown/restart/log off. */
  noticeSeconds?: number;
  now?: () => number;
  /** A scheduled shutdown that is this late (the PC slept through it) is skipped, not run. */
  missedShutdownGraceMs?: number;
  onScheduleChange?: (info: ScheduledInfo | null) => void;
  /** A scheduled action was skipped because the PC was asleep or off at that time. */
  onScheduleSkipped?: (info: ScheduledInfo) => void;
  /** v2 features this PC offers; commands needing anything else are refused. */
  features?: () => readonly Feature[];
  /** Keep-awake state (owned by the service, which persists it). */
  keepAwake?: { get: () => boolean; set: (enabled: boolean) => void };
  /** Latest "now playing" (dry-run updates it when simulating media keys). */
  media?: { get: () => NowPlaying | null; set: (nowPlaying: NowPlaying | null) => void };
  /** Browser tabs: opt-in on the PC, needs a passcode, and every view is announced on the PC. */
  tabs?: { enabled: () => boolean; passcodeSet: () => boolean; onViewed: (count: number) => void };
}

export const PAUSED_MESSAGE = 'Remote control is paused on this PC.';
const RECENT_IDS_LIMIT = 500;

const POWER_LABEL: Record<PowerAction, string> = { shutdown: 'Shutdown', restart: 'Restart', log_off: 'Log off' };
const SCHEDULE_LABEL: Record<ScheduleAction, string> = { shutdown: 'Shutdown', restart: 'Restart', sleep: 'Sleep' };
/** Find my PC raises a quieter or muted PC to this volume for the alert, then restores it. */
export const FIND_PC_MIN_VOLUME = 80;
const MEDIA_DONE: Record<MediaAction, string> = { play_pause: 'Play/pause sent.', next: 'Skipped to the next track.', previous: 'Went back a track.' };

export function formatClock(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
const POWER_DONE: Record<PowerAction, [real: string, dryRun: string]> = {
  shutdown: ['Shutting down now.', 'Dry run: the PC would shut down now. Nothing was executed.'],
  restart: ['Restarting now.', 'Dry run: the PC would restart now. Nothing was executed.'],
  log_off: ['Logging off now.', 'Dry run: the user would be logged off now. Nothing was executed.'],
};

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function formatDelay(seconds: number): string {
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  return `${seconds} seconds`;
}

export function formatVolume(state: VolumeState): string {
  return `Volume ${state.level}%${state.muted ? ' (muted)' : ''}`;
}

/** Same semantics as the real implementations: "up" and setting a level above 0 unmute. */
export function simulateVolume(state: VolumeState, op: VolumeOp): VolumeState {
  switch (op.kind) {
    case 'get':
      return state;
    case 'up':
      return { level: clampPercent(state.level + op.step), muted: false };
    case 'down':
      return { level: clampPercent(state.level - op.step), muted: state.muted };
    case 'set':
      return { level: clampPercent(op.level), muted: op.level > 0 ? false : state.muted };
    case 'mute':
      return { level: state.level, muted: op.mode === 'toggle' ? !state.muted : op.mode === 'mute' };
  }
}

function decodeXml(text: string): string {
  return text
    .replace(/_x000D_/g, '')
    .replace(/_x000A_/g, '\n')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** First meaningful line of a program's stderr (PowerShell may wrap errors in CLIXML). */
export function cleanStderr(stderr: string): string {
  let text = stderr;
  if (text.startsWith('#< CLIXML')) {
    text = decodeXml([...text.matchAll(/<S S="Error">([^<]*)<\/S>/g)].map((m) => m[1] ?? '').join(''));
  }
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  );
}

/** Turns an error into a short message that is safe to show on the phone (no stack traces). */
export function describeError(err: unknown): string {
  let message = 'Unknown error';
  if (err instanceof Error) {
    const e = err as Error & { code?: unknown; stderr?: unknown; killed?: unknown };
    if (e.code === 'ENOENT') {
      message = 'A required system program was not found on this PC.';
    } else if (e.killed === true) {
      message = 'The system command timed out.';
    } else if (typeof e.code === 'number') {
      const detail = typeof e.stderr === 'string' ? cleanStderr(e.stderr) : '';
      message = `The system command failed (exit code ${e.code})${detail ? `: ${detail}` : '.'}`;
    } else if (e.message) {
      message = e.message;
    }
  }
  return truncate(message, ERROR_MESSAGE_MAX_LENGTH);
}

const ok = (result: AgentCommandResult): ExecutionOutcome => ({ success: true, result });
const failure = (error: string): ExecutionOutcome => ({
  success: false,
  error: truncate(error, ERROR_MESSAGE_MAX_LENGTH),
});

interface PendingNotice {
  action: PowerAction;
  controller: AbortController;
}

export class CommandExecutor {
  private readonly noticeSeconds: number;
  private readonly now: () => number;
  private readonly missedGraceMs: number;
  private notice: PendingNotice | null = null;
  /**
   * One scheduled action at a time. `notice`: show the 10-second notice when it fires (actions
   * scheduled for a set time, possibly hours later). A "shut down in N minutes" request does not
   * get a second notice (v1 behaviour): the PC already showed a notification when it was scheduled.
   */
  private scheduled: { action: ScheduleAction; executeAt: number; notice: boolean; timer: ReturnType<typeof setTimeout> } | null = null;
  private findController: AbortController | null = null;
  /** Dry-run state, so results stay meaningful without touching the PC. */
  private simulatedApps: AppInfo[] = [...DRY_RUN_APPS];
  private simulatedBrightness = 70;
  private readonly recentIds = new Set<string>();
  private volumeChain: Promise<unknown> = Promise.resolve();
  /** Dry-run mode never touches the real volume; this keeps the results meaningful. */
  private simulatedVolume: VolumeState = { level: 50, muted: false };

  constructor(private readonly options: CommandExecutorOptions) {
    this.noticeSeconds = options.noticeSeconds ?? POWER_ACTION_NOTICE_SECONDS;
    this.now = options.now ?? Date.now;
    this.missedGraceMs = options.missedShutdownGraceMs ?? 120_000;
  }

  get scheduledShutdown(): ScheduledInfo | null {
    return this.scheduled ? { action: this.scheduled.action, executeAt: this.scheduled.executeAt } : null;
  }

  /**
   * Re-arms an action that was scheduled before PC Remote restarted. If its time already
   * passed by more than the grace period, it is skipped (reported via onScheduleSkipped).
   */
  restoreSchedule(info: ScheduledInfo): void {
    if (this.now() - info.executeAt > this.missedGraceMs) {
      this.options.logger.warn(`Skipped a scheduled ${info.action}: the PC was not running at the scheduled time`);
      this.options.onScheduleSkipped?.(info);
      this.options.onScheduleChange?.(null);
      return;
    }
    this.arm(info.action, info.executeAt, true);
  }

  get pendingNotice(): PowerAction | null {
    return this.notice?.action ?? null;
  }

  async execute(commandId: string, command: CommandRequest): Promise<ExecutionOutcome> {
    if (this.recentIds.has(commandId)) return failure('Duplicate command ignored.');
    this.remember(commandId);
    if (this.options.isPaused()) return failure(PAUSED_MESSAGE);
    const needs = COMMAND_FEATURE[command.type];
    if (needs && !(this.options.features?.() ?? []).includes(needs)) return failure('This is not supported on this PC.');
    try {
      return await this.run(command);
    } catch (err) {
      const message = describeError(err);
      this.options.logger.warn(`Command ${command.type} failed: ${message}`);
      return failure(message);
    }
  }

  /** Cancels a pending on-screen notice and any scheduled shutdown. Returns true if anything was pending. */
  cancelPending(reason: string): boolean {
    const hadNotice = this.abortNotice(reason);
    const hadSchedule = this.clearSchedule() !== null;
    return hadNotice || hadSchedule;
  }

  dispose(): void {
    this.abortNotice('PC Remote is shutting down.');
    // A scheduled action is NOT cancelled here: it is persisted and re-armed on the next start.
    if (this.scheduled) clearTimeout(this.scheduled.timer);
    this.scheduled = null;
    this.findController?.abort();
  }

  private remember(commandId: string): void {
    this.recentIds.add(commandId);
    if (this.recentIds.size > RECENT_IDS_LIMIT) {
      const oldest = this.recentIds.values().next().value;
      if (oldest !== undefined) this.recentIds.delete(oldest);
    }
  }

  private text(real: string, dryRun: string): AgentCommandResult {
    return { kind: 'message', message: this.options.dryRun ? dryRun : real };
  }

  private async run(command: CommandRequest): Promise<ExecutionOutcome> {
    const { driver } = this.options;
    switch (command.type) {
      case 'shutdown':
        return command.params.delaySeconds === 0
          ? this.powerAction('shutdown')
          : this.schedule(command.params.delaySeconds);
      case 'restart':
        return this.powerAction('restart');
      case 'log_off':
        return this.powerAction('log_off');
      case 'cancel_shutdown':
        return this.cancelShutdown();
      case 'sleep':
        // Reported first: the sleep call only returns once the PC wakes up again.
        return {
          ...ok(this.text('Going to sleep.', 'Dry run: the PC would go to sleep. Nothing was executed.')),
          afterReport: () => driver.sleep(),
        };
      case 'lock':
        await driver.lock();
        return ok(this.text('Screen locked.', 'Dry run: the screen would be locked. Nothing was executed.'));
      case 'volume_up':
        return this.volume({ kind: 'up', step: command.params.step });
      case 'volume_down':
        return this.volume({ kind: 'down', step: command.params.step });
      case 'volume_mute':
        return this.volume({ kind: 'mute', mode: command.params.mode });
      case 'volume_set':
        return this.volume({ kind: 'set', level: command.params.level });
      case 'show_message':
        await this.options.ui.showMessage(command.params.text);
        return ok({ kind: 'message', message: 'Message shown on the PC.' });
      case 'screenshot':
        return ok(await this.screenshot());
      case 'open_url': {
        const { url } = command.params;
        // Defence in depth: the schema already allows only http(s) URLs.
        if (!isSafeHttpUrl(url)) return failure('Only http:// and https:// links can be opened.');
        await driver.openUrl(url);
        const shown = truncate(url, 200);
        return ok(this.text(`Opened ${shown}`, `Dry run: would open ${shown}. Nothing was executed.`));
      }
      case 'system_status':
        return ok({ kind: 'status', status: await this.options.systemStatus() });
      case 'media_play_pause':
        return this.media('play_pause');
      case 'media_next':
        return this.media('next');
      case 'media_previous':
        return this.media('previous');
      case 'list_apps':
        return ok({ kind: 'apps', apps: await this.apps() });
      case 'close_app':
        return this.closeApp(command.params);
      case 'find_pc':
        return this.findPc();
      case 'brightness_up':
        return this.brightness({ kind: 'up', step: command.params.step });
      case 'brightness_down':
        return this.brightness({ kind: 'down', step: command.params.step });
      case 'brightness_set':
        return this.brightness({ kind: 'set', level: command.params.level });
      case 'keep_awake':
        return this.keepAwake(command.params.enabled);
      case 'clipboard_set':
        return this.clipboard(command.params.text);
      case 'schedule_action':
        return this.scheduleAt(command.params.action, Date.parse(command.params.at));
      case 'list_tabs':
        return this.listTabs();
    }
  }

  private async powerAction(action: PowerAction): Promise<ExecutionOutcome> {
    if (this.notice) return failure('Another power action is already waiting for confirmation on the PC.');
    const controller = new AbortController();
    this.notice = { action, controller };
    let proceed: boolean;
    try {
      proceed = await this.options.ui.confirmPowerAction(action, this.noticeSeconds, controller.signal);
    } finally {
      this.notice = null;
    }
    const label = POWER_LABEL[action];
    if (controller.signal.aborted) {
      const reason: unknown = controller.signal.reason;
      return failure(`${label} cancelled: ${typeof reason === 'string' ? reason : 'cancelled'}`);
    }
    if (!proceed) return failure(`${label} was cancelled by someone at the PC.`);
    if (this.options.isPaused()) return failure(PAUSED_MESSAGE);

    this.clearSchedule(); // acting now supersedes a scheduled shutdown
    const { driver } = this.options;
    if (action === 'shutdown') await driver.shutdown();
    else if (action === 'restart') await driver.restart();
    else await driver.logOff();
    const [real, simulated] = POWER_DONE[action];
    return ok(this.text(real, simulated));
  }

  private schedule(delaySeconds: number): ExecutionOutcome {
    this.clearSchedule(false);
    const executeAt = this.now() + delaySeconds * 1000;
    this.arm('shutdown', executeAt, false);
    this.options.onScheduleChange?.({ action: 'shutdown', executeAt });
    const when = formatDelay(delaySeconds);
    this.options.ui.notify(
      'Shutdown scheduled',
      `This PC will shut down in ${when} (requested from your phone). Use the PC Remote tray icon to cancel.`,
    );
    this.options.logger.info(`Shutdown scheduled in ${when}`);
    return ok({
      kind: 'scheduled',
      executeAt,
      message: this.options.dryRun
        ? `Dry run: shutdown scheduled in ${when}. When the time comes it will only be logged.`
        : `Shutdown scheduled in ${when}.`,
    });
  }

  /** v2: shut down / restart / sleep at a set time (validated against this PC's clock). */
  private scheduleAt(action: ScheduleAction, executeAt: number): ExecutionOutcome {
    // The server already checked the window; allow for clock differences, but never the past.
    const problem = scheduleTimeError(executeAt, this.now(), 0);
    if (problem) return failure(problem === 'Pick a time at least a minute from now.' ? 'That time has already passed on this PC.' : problem);
    this.clearSchedule(false);
    this.arm(action, executeAt, true);
    this.options.onScheduleChange?.({ action, executeAt });
    const when = formatClock(executeAt);
    const label = SCHEDULE_LABEL[action];
    this.options.ui.notify(`${label} scheduled`, `This PC will ${action === 'sleep' ? 'go to sleep' : action === 'restart' ? 'restart' : 'shut down'} at ${when} (requested from your phone). Use PC Remote on this PC to cancel.`);
    this.options.logger.info(`${label} scheduled at ${new Date(executeAt).toISOString()}`);
    return ok({
      kind: 'scheduled',
      executeAt,
      message: this.options.dryRun
        ? `Dry run: ${label.toLowerCase()} scheduled at ${when}. When the time comes it will only be logged.`
        : `${label} scheduled at ${when}.`,
    });
  }

  private arm(action: ScheduleAction, executeAt: number, notice: boolean): void {
    // setTimeout cannot wait longer than ~24.8 days; schedules are limited to 7 days anyway.
    const timer = setTimeout(() => void this.fireScheduled(executeAt), Math.min(2_000_000_000, Math.max(0, executeAt - this.now())));
    this.scheduled = { action, executeAt, notice, timer };
  }

  private async fireScheduled(executeAt: number): Promise<void> {
    const scheduled = this.scheduled;
    if (scheduled?.executeAt !== executeAt) return;
    const now = this.now();
    if (now < executeAt - 1000) {
      this.arm(scheduled.action, executeAt, scheduled.notice); // timer fired early (clock adjustment)
      return;
    }
    this.scheduled = null;
    this.options.onScheduleChange?.(null);
    const label = SCHEDULE_LABEL[scheduled.action];
    if (now - executeAt > this.missedGraceMs) {
      // The PC was asleep at the scheduled time. Acting hours later would be a surprise.
      this.options.logger.warn(`Skipped a scheduled ${scheduled.action}: the PC was not running at the scheduled time`);
      this.options.ui.notify(`Scheduled ${label.toLowerCase()} skipped`, 'The PC was asleep at the scheduled time, so nothing was done.');
      this.options.onScheduleSkipped?.({ action: scheduled.action, executeAt });
      return;
    }
    if (this.options.isPaused()) return;
    try {
      this.options.logger.info(`Running the scheduled ${scheduled.action}`);
      if (scheduled.action === 'sleep') {
        await this.options.driver.sleep();
        return;
      }
      if (!scheduled.notice) {
        await this.options.driver.shutdown();
        return;
      }
      // Whoever is at the PC gets the usual 10-second chance to cancel.
      if (this.notice) return;
      const controller = new AbortController();
      this.notice = { action: scheduled.action, controller };
      let proceed: boolean;
      try {
        proceed = await this.options.ui.confirmPowerAction(scheduled.action, this.noticeSeconds, controller.signal);
      } finally {
        this.notice = null;
      }
      if (!proceed || controller.signal.aborted || this.options.isPaused()) return;
      if (scheduled.action === 'shutdown') await this.options.driver.shutdown();
      else await this.options.driver.restart();
    } catch (err) {
      const message = describeError(err);
      this.options.logger.error(`Scheduled ${scheduled.action} failed: ${message}`);
      this.options.ui.notify(`${label} failed`, message);
    }
  }

  private clearSchedule(emit = true): ScheduleAction | null {
    if (!this.scheduled) return null;
    const action = this.scheduled.action;
    clearTimeout(this.scheduled.timer);
    this.scheduled = null;
    if (emit) this.options.onScheduleChange?.(null);
    return action;
  }

  private abortNotice(reason: string): boolean {
    if (!this.notice) return false;
    this.notice.controller.abort(reason);
    return true;
  }

  private async cancelShutdown(): Promise<ExecutionOutcome> {
    const noticeAction = this.notice?.action ?? null;
    const cancelledNotice = this.abortNotice('Cancelled from the phone.');
    const cancelledSchedule = this.clearSchedule();
    // Also abort an OS-level shutdown (Windows `shutdown /a`) in case one was started elsewhere.
    await this.options.driver.abortOsShutdown();
    if (cancelledSchedule) {
      const what = SCHEDULE_LABEL[cancelledSchedule].toLowerCase();
      this.options.ui.notify(`${SCHEDULE_LABEL[cancelledSchedule]} cancelled`, `The scheduled ${what} was cancelled from your phone.`);
    }
    const cancelled = cancelledSchedule ?? (cancelledNotice ? noticeAction : null);
    let message = 'There was no pending shutdown to cancel.';
    if (cancelled === 'shutdown') message = 'Cancelled the pending shutdown.';
    else if (cancelled === 'restart') message = 'Cancelled the pending restart.';
    else if (cancelled === 'sleep') message = 'Cancelled the scheduled sleep.';
    else if (cancelled === 'log_off') message = 'Cancelled the pending log off.';
    return ok({ kind: 'message', message });
  }

  // ----- v2 --------------------------------------------------------------------------------

  private async media(action: MediaAction): Promise<ExecutionOutcome> {
    await this.options.driver.mediaControl(action); // dry-run: only logged by the exec layer
    if (this.options.dryRun) {
      const current = this.options.media?.get() ?? DRY_RUN_TRACK;
      const next: NowPlaying =
        action === 'play_pause'
          ? { ...current, status: current.status === 'playing' ? 'paused' : 'playing' }
          : { ...current, title: action === 'next' ? 'Next Simulated Track' : 'Previous Simulated Track', status: 'playing' };
      this.options.media?.set(next);
      return ok({ kind: 'media', nowPlaying: next, message: `Dry run (simulated): ${MEDIA_DONE[action]}` });
    }
    return ok({ kind: 'media', nowPlaying: this.options.media?.get() ?? null, message: MEDIA_DONE[action] });
  }

  private async apps(): Promise<AppInfo[]> {
    if (this.options.dryRun) return [...this.simulatedApps];
    const apps = await this.options.driver.listApps();
    return apps.filter((app) => !isProtectedProcess(app.name));
  }

  /**
   * Closes an app only if it is in the CURRENT list of apps with a visible window (same pid and
   * process name) and is not a protected system process. Never anything else.
   */
  private async closeApp(target: AppTarget): Promise<ExecutionOutcome> {
    if (isProtectedProcess(target.name)) return failure(`${target.name} is a system app and cannot be closed remotely.`);
    const listed = (this.options.dryRun ? this.simulatedApps : await this.options.driver.listApps()).find(
      (app) => app.pid === target.pid && app.name === target.name,
    );
    if (!listed) return failure('That app is no longer open on the PC.');
    const name = listed.label ?? listed.name;
    if (this.options.dryRun) {
      this.options.logger.info(`[DRY RUN] would ask ${listed.name} (pid ${listed.pid}) to close`);
      this.simulatedApps = this.simulatedApps.filter((app) => app.pid !== listed.pid);
      return ok({ kind: 'message', message: `Dry run: would ask ${name} to close. Nothing was executed.` });
    }
    await this.options.driver.closeApp({ pid: listed.pid, name: listed.name });
    return ok({ kind: 'message', message: `Asked ${name} to close. It may ask to save first.` });
  }

  private async findPc(): Promise<ExecutionOutcome> {
    const ui = this.options.ui;
    if (!ui.findPc) return failure('This is not supported on this PC.');
    this.findController?.abort();
    const controller = new AbortController();
    this.findController = controller;
    // Make sure the alert is audible: unmute and raise the volume, then put it back afterwards.
    const restore = this.options.dryRun ? null : await this.boostVolume();
    try {
      const outcome = await ui.findPc(FIND_PC_SECONDS, controller.signal);
      return ok({
        kind: 'message',
        message: outcome === 'found' ? 'Someone pressed "Found it" on the PC.' : `The alert played for ${FIND_PC_SECONDS} seconds.`,
      });
    } finally {
      if (this.findController === controller) this.findController = null;
      if (restore) await this.restoreVolume(restore);
    }
  }

  /** Returns the volume to restore afterwards, or null when nothing was changed. */
  private async boostVolume(): Promise<VolumeState | null> {
    try {
      const before = await this.options.driver.volume({ kind: 'get' });
      if (!before || (!before.muted && before.level >= FIND_PC_MIN_VOLUME)) return null;
      await this.options.driver.volume({ kind: 'set', level: Math.max(before.level, FIND_PC_MIN_VOLUME) });
      if (before.muted) await this.options.driver.volume({ kind: 'mute', mode: 'unmute' });
      return before;
    } catch (err) {
      this.options.logger.warn(`Find my PC could not raise the volume: ${describeError(err)}`);
      return null;
    }
  }

  private async restoreVolume(before: VolumeState): Promise<void> {
    try {
      await this.options.driver.volume({ kind: 'set', level: before.level });
      if (before.muted) await this.options.driver.volume({ kind: 'mute', mode: 'mute' });
    } catch (err) {
      this.options.logger.warn(`Find my PC could not restore the volume: ${describeError(err)}`);
    }
  }

  private async brightness(op: BrightnessOp): Promise<ExecutionOutcome> {
    if (this.options.dryRun) {
      const level = clampPercent(op.kind === 'set' ? op.level : this.simulatedBrightness + (op.kind === 'up' ? op.step : -op.step));
      this.simulatedBrightness = level;
      this.options.logger.info(`[DRY RUN] would set the brightness to ${level}%`);
      return ok({ kind: 'brightness', level, message: `Dry run (simulated): brightness ${level}%` });
    }
    let target: number;
    if (op.kind === 'set') target = op.level;
    else {
      const current = await this.options.driver.getBrightness();
      if (current === null) return failure('This screen does not support brightness control.');
      target = current + (op.kind === 'up' ? op.step : -op.step);
    }
    const level = await this.options.driver.setBrightness(clampPercent(target));
    return ok({ kind: 'brightness', level, message: level === null ? 'Brightness changed.' : `Brightness ${level}%` });
  }

  private keepAwake(enabled: boolean): ExecutionOutcome {
    const state = this.options.keepAwake;
    if (!state) return failure('This is not supported on this PC.');
    state.set(enabled);
    const text = enabled ? 'The PC will stay awake until you turn this off.' : 'The PC can sleep again.';
    return ok({ kind: 'keep_awake', enabled, message: this.options.dryRun ? `Dry run (simulated): ${text}` : text });
  }

  /** Read-only. Opt-in on the PC itself, never without a passcode, and every view is announced. */
  private async listTabs(): Promise<ExecutionOutcome> {
    const tabs = this.options.tabs;
    if (!tabs) return failure('This is not supported on this PC.');
    if (!tabs.enabled()) return failure(TABS_OFF_MESSAGE);
    if (!tabs.passcodeSet()) return failure(TABS_NEED_PASSCODE_MESSAGE);
    const result = this.options.dryRun ? DRY_RUN_TABS : await this.options.driver.listBrowserTabs();
    if (!result) return failure('Reading browser tabs is not supported on this PC.');
    tabs.onViewed(result.count);
    return ok({ kind: 'tabs', method: result.method, windows: result.windows, count: result.count });
  }

  private async clipboard(text: string): Promise<ExecutionOutcome> {
    const ui = this.options.ui;
    if (!ui.writeClipboard) return failure('This is not supported on this PC.');
    if (this.options.dryRun) {
      this.options.logger.info(`[DRY RUN] would put ${text.length} characters on the clipboard`);
      return ok({ kind: 'message', message: `Dry run: would copy ${text.length} characters to the clipboard. Nothing was executed.` });
    }
    await ui.writeClipboard(text);
    return ok({ kind: 'message', message: `Copied ${text.length} character${text.length === 1 ? '' : 's'} to the PC's clipboard.` });
  }

  private volume(op: VolumeOp): Promise<ExecutionOutcome> {
    const run = async (): Promise<ExecutionOutcome> => {
      if (this.options.dryRun) {
        this.simulatedVolume = simulateVolume(this.simulatedVolume, op);
        this.options.logger.info(`[DRY RUN] would change the volume (${JSON.stringify(op)})`);
        const state = this.simulatedVolume;
        return ok({ kind: 'volume', ...state, message: `Dry run (simulated): ${formatVolume(state)}` });
      }
      const state = await this.options.driver.volume(op);
      return ok({
        kind: 'volume',
        level: state?.level ?? null,
        muted: state?.muted ?? null,
        message: state ? formatVolume(state) : 'Volume changed.',
      });
    };
    // Volume changes are read-modify-write: run them one at a time.
    const result = this.volumeChain.then(run, run);
    this.volumeChain = result.catch(() => undefined);
    return result;
  }

  private async screenshot(): Promise<AgentCommandResult> {
    if (this.options.dryRun) {
      this.options.logger.info('[DRY RUN] returned a placeholder image instead of capturing the screen');
      const data = placeholderScreenshot(320, 180);
      return { kind: 'screenshot', mime: 'image/png', width: 320, height: 180, dataBase64: data.toString('base64') };
    }
    const capture = await this.options.ui.captureScreen();
    if (capture.data.length > SCREENSHOT_MAX_BYTES) throw new Error('The screenshot is too large to send.');
    return {
      kind: 'screenshot',
      mime: capture.mime,
      width: capture.width,
      height: capture.height,
      dataBase64: capture.data.toString('base64'),
    };
  }
}
