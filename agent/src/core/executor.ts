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
  type CommandRequest,
  ERROR_MESSAGE_MAX_LENGTH,
  isSafeHttpUrl,
  POWER_ACTION_NOTICE_SECONDS,
  SCREENSHOT_MAX_BYTES,
  type SystemStatus,
} from '@pc-remote/shared';
import { clampPercent, type PlatformDriver } from './platform/driver.ts';
import { placeholderScreenshot } from './png.ts';
import type { AgentUi, Logger, PowerAction, VolumeOp, VolumeState } from './types.ts';

export interface ExecutionOutcome {
  success: boolean;
  result?: AgentCommandResult;
  error?: string;
  /** Work to run after the result has been reported (sleep blocks until the PC wakes up). */
  afterReport?: () => Promise<void>;
}

export interface ScheduledShutdownInfo {
  /** Epoch milliseconds. */
  executeAt: number;
}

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
  onScheduleChange?: (info: ScheduledShutdownInfo | null) => void;
}

export const PAUSED_MESSAGE = 'Remote control is paused on this PC.';
const RECENT_IDS_LIMIT = 500;

const POWER_LABEL: Record<PowerAction, string> = { shutdown: 'Shutdown', restart: 'Restart', log_off: 'Log off' };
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
  private scheduled: { executeAt: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private readonly recentIds = new Set<string>();
  private volumeChain: Promise<unknown> = Promise.resolve();
  /** Dry-run mode never touches the real volume; this keeps the results meaningful. */
  private simulatedVolume: VolumeState = { level: 50, muted: false };

  constructor(private readonly options: CommandExecutorOptions) {
    this.noticeSeconds = options.noticeSeconds ?? POWER_ACTION_NOTICE_SECONDS;
    this.now = options.now ?? Date.now;
    this.missedGraceMs = options.missedShutdownGraceMs ?? 120_000;
  }

  get scheduledShutdown(): ScheduledShutdownInfo | null {
    return this.scheduled ? { executeAt: this.scheduled.executeAt } : null;
  }

  get pendingNotice(): PowerAction | null {
    return this.notice?.action ?? null;
  }

  async execute(commandId: string, command: CommandRequest): Promise<ExecutionOutcome> {
    if (this.recentIds.has(commandId)) return failure('Duplicate command ignored.');
    this.remember(commandId);
    if (this.options.isPaused()) return failure(PAUSED_MESSAGE);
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
    const hadSchedule = this.clearSchedule();
    return hadNotice || hadSchedule;
  }

  dispose(): void {
    this.cancelPending('PC Remote is shutting down.');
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
    this.arm(executeAt);
    this.options.onScheduleChange?.({ executeAt });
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

  private arm(executeAt: number): void {
    const timer = setTimeout(() => void this.fireScheduled(executeAt), Math.max(0, executeAt - this.now()));
    this.scheduled = { executeAt, timer };
  }

  private async fireScheduled(executeAt: number): Promise<void> {
    if (this.scheduled?.executeAt !== executeAt) return;
    const now = this.now();
    if (now < executeAt - 1000) {
      this.arm(executeAt); // timer fired early (clock adjustment): wait for the rest
      return;
    }
    this.scheduled = null;
    this.options.onScheduleChange?.(null);
    if (now - executeAt > this.missedGraceMs) {
      // The PC was asleep at the scheduled time. Shutting down hours later would be a surprise.
      this.options.logger.warn('Skipped a scheduled shutdown: the PC was not running at the scheduled time');
      this.options.ui.notify('Scheduled shutdown skipped', 'The PC was asleep at the scheduled time, so it was not shut down.');
      return;
    }
    if (this.options.isPaused()) return;
    try {
      this.options.logger.info('Running the scheduled shutdown');
      await this.options.driver.shutdown();
    } catch (err) {
      const message = describeError(err);
      this.options.logger.error(`Scheduled shutdown failed: ${message}`);
      this.options.ui.notify('Shutdown failed', message);
    }
  }

  private clearSchedule(emit = true): boolean {
    if (!this.scheduled) return false;
    clearTimeout(this.scheduled.timer);
    this.scheduled = null;
    if (emit) this.options.onScheduleChange?.(null);
    return true;
  }

  private abortNotice(reason: string): boolean {
    if (!this.notice) return false;
    this.notice.controller.abort(reason);
    return true;
  }

  private async cancelShutdown(): Promise<ExecutionOutcome> {
    const cancelledNotice = this.abortNotice('Cancelled from the phone.');
    const cancelledSchedule = this.clearSchedule();
    // Also abort an OS-level shutdown (Windows `shutdown /a`) in case one was started elsewhere.
    await this.options.driver.abortOsShutdown();
    if (cancelledSchedule) {
      this.options.ui.notify('Shutdown cancelled', 'The scheduled shutdown was cancelled from your phone.');
    }
    return ok({
      kind: 'message',
      message: cancelledNotice || cancelledSchedule ? 'Cancelled the pending shutdown.' : 'There was no pending shutdown to cancel.',
    });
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
