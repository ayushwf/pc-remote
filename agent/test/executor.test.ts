import { COMMAND_TYPES, type CommandRequest, type Feature, FEATURES, type NowPlaying, parseCommandRequest } from '@pc-remote/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandExecutor, cleanStderr, describeError, PAUSED_MESSAGE, simulateVolume } from '../src/core/executor.ts';
import { silentLogger } from '../src/core/logger.ts';
import { createDriver } from '../src/core/platform/index.ts';
import { windowsPaths } from '../src/core/platform/windows.ts';
import { createExec } from '../src/core/runner.ts';
import type { AgentUi, PowerAction, ProcessRunner } from '../src/core/types.ts';
import { exitError, fakeUi, mockRunner, STATUS_STUB } from './helpers.ts';

function command(type: string, params: Record<string, unknown> = {}): CommandRequest {
  const parsed = parseCommandRequest({ type, params });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

const SAMPLE_PARAMS: Record<string, Record<string, unknown>> = {
  shutdown: { delaySeconds: 0 },
  volume_set: { level: 30 },
  show_message: { text: 'Dinner is ready' },
  open_url: { url: 'https://example.com' },
  close_app: { pid: 4242, name: 'notepad' },
  brightness_set: { level: 40 },
  keep_awake: { enabled: true },
  clipboard_set: { text: 'hello' },
  schedule_action: { action: 'restart', at: new Date(Date.now() + 3_600_000).toISOString() },
};

interface Setup {
  dryRun?: boolean;
  paused?: () => boolean;
  ui?: AgentUi;
  runner?: ProcessRunner;
  now?: () => number;
  features?: readonly Feature[];
}

function setup(options: Setup = {}) {
  const mock = mockRunner();
  const runner = options.runner ?? mock.runner;
  const ui = options.ui ?? fakeUi();
  const dryRun = options.dryRun ?? true;
  const driver = createDriver('win32', createExec({ runner, dryRun, logger: silentLogger }), {
    windowsPaths: windowsPaths('C:\\Windows'),
  });
  const state = { keepAwake: false, nowPlaying: null as NowPlaying | null };
  const features = options.features ?? FEATURES;
  const executor = new CommandExecutor({
    driver,
    ui,
    logger: silentLogger,
    dryRun,
    isPaused: options.paused ?? (() => false),
    systemStatus: async () => STATUS_STUB,
    noticeSeconds: 10,
    ...(options.now ? { now: options.now } : {}),
    features: () => features,
    keepAwake: { get: () => state.keepAwake, set: (enabled) => (state.keepAwake = enabled) },
    media: { get: () => state.nowPlaying, set: (nowPlaying) => (state.nowPlaying = nowPlaying) },
    tabs: { enabled: () => true, passcodeSet: () => true, onViewed: () => undefined },
  });
  return { executor, runner, calls: mock.calls, ui, state };
}

let nextId = 0;
const id = () => `cmd-${++nextId}`;

describe('dry-run mode', () => {
  it('never spawns a process for any command type', async () => {
    const { executor, runner } = setup({ dryRun: true });
    for (const type of COMMAND_TYPES) {
      const outcome = await executor.execute(id(), command(type, SAMPLE_PARAMS[type]));
      expect(outcome.success, `${type}: ${outcome.error}`).toBe(true);
      await outcome.afterReport?.();
    }
    executor.dispose();
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('says that nothing was executed', async () => {
    const { executor } = setup({ dryRun: true });
    const outcome = await executor.execute(id(), command('lock'));
    expect(outcome.result).toEqual({ kind: 'message', message: expect.stringMatching(/^Dry run: .*Nothing was executed/) });
  });

  it('returns a placeholder PNG instead of capturing the screen', async () => {
    const { executor, ui } = setup({ dryRun: true });
    const outcome = await executor.execute(id(), command('screenshot'));
    expect(ui.captureScreen).not.toHaveBeenCalled();
    expect(outcome.result?.kind).toBe('screenshot');
    if (outcome.result?.kind !== 'screenshot') return;
    const png = Buffer.from(outcome.result.dataBase64, 'base64');
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  });

  it('simulates the volume so results stay meaningful', async () => {
    const { executor } = setup({ dryRun: true });
    await executor.execute(id(), command('volume_set', { level: 30 }));
    const outcome = await executor.execute(id(), command('volume_up', { step: 5 }));
    expect(outcome.result).toMatchObject({ kind: 'volume', level: 35, muted: false });
  });

  it('still shows the on-screen notice before power actions', async () => {
    const { executor, ui } = setup({ dryRun: true });
    await executor.execute(id(), command('restart'));
    expect(ui.confirmPowerAction).toHaveBeenCalledWith('restart', 10, expect.any(AbortSignal));
  });
});

describe('live mode (mock runner)', () => {
  it('shuts down after the notice completes', async () => {
    const { executor, calls } = setup({ dryRun: false });
    const outcome = await executor.execute(id(), command('shutdown'));
    expect(outcome).toMatchObject({ success: true, result: { kind: 'message', message: 'Shutting down now.' } });
    expect(calls.map((c) => [c.file, ...c.args])).toEqual([['C:\\Windows\\System32\\shutdown.exe', '/s', '/t', '0']]);
  });

  it('does nothing when the person at the PC cancels the notice', async () => {
    const ui = fakeUi({ confirmPowerAction: vi.fn(async () => false) });
    const { executor, calls } = setup({ dryRun: false, ui });
    for (const type of ['shutdown', 'restart', 'log_off']) {
      const outcome = await executor.execute(id(), command(type));
      expect(outcome).toMatchObject({ success: false, error: expect.stringContaining('cancelled by someone at the PC') });
    }
    expect(calls).toHaveLength(0);
  });

  it('runs sleep only after the result has been reported', async () => {
    const { executor, calls } = setup({ dryRun: false });
    const outcome = await executor.execute(id(), command('sleep'));
    expect(outcome.success).toBe(true);
    expect(calls).toHaveLength(0);
    await outcome.afterReport?.();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toMatch(/powershell\.exe$/);
  });

  it('reports process failures without stack traces', async () => {
    const { runner } = mockRunner(() => {
      throw exitError(5, 'Access is denied.(5)\r\n');
    });
    const { executor } = setup({ dryRun: false, runner });
    const outcome = await executor.execute(id(), command('lock'));
    expect(outcome).toEqual({ success: false, error: 'The system command failed (exit code 5): Access is denied.(5)' });
  });

  it('re-validates URLs before opening them', async () => {
    const { executor, calls } = setup({ dryRun: false });
    const forged = { type: 'open_url', params: { url: 'javascript:alert(1)' } } as CommandRequest;
    const outcome = await executor.execute(id(), forged);
    expect(outcome).toMatchObject({ success: false, error: expect.stringContaining('http') });
    expect(calls).toHaveLength(0);
  });

  it('shows messages through the UI as plain text', async () => {
    const { executor, ui } = setup({ dryRun: false });
    await executor.execute(id(), command('show_message', { text: '<b>hi</b>' }));
    expect(ui.showMessage).toHaveBeenCalledWith('<b>hi</b>');
  });
});

describe('notice and cancellation', () => {
  it('lets the phone cancel a shutdown while the notice is showing', async () => {
    let signal: AbortSignal | undefined;
    const ui = fakeUi({
      confirmPowerAction: vi.fn(
        (_action: PowerAction, _seconds: number, s: AbortSignal) =>
          new Promise<boolean>((resolve) => {
            signal = s;
            s.addEventListener('abort', () => resolve(false));
          }),
      ),
    });
    const { executor, calls } = setup({ dryRun: false, ui });
    const pending = executor.execute(id(), command('shutdown'));
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(executor.pendingNotice).toBe('shutdown');

    const second = await executor.execute(id(), command('restart'));
    expect(second).toMatchObject({ success: false, error: expect.stringContaining('already waiting') });

    const cancel = await executor.execute(id(), command('cancel_shutdown'));
    expect(cancel.result).toEqual({ kind: 'message', message: 'Cancelled the pending shutdown.' });
    expect(await pending).toEqual({ success: false, error: 'Shutdown cancelled: Cancelled from the phone.' });
    // Only the best-effort `shutdown /a` ran; the shutdown itself never did.
    expect(calls.map((c) => c.args)).toEqual([['/a']]);
  });

  it('refuses everything while paused', async () => {
    let paused = true;
    const { executor, runner } = setup({ dryRun: false, paused: () => paused });
    expect(await executor.execute(id(), command('lock'))).toEqual({ success: false, error: PAUSED_MESSAGE });
    expect(runner.run).not.toHaveBeenCalled();
    paused = false;
    expect((await executor.execute(id(), command('lock'))).success).toBe(true);
  });

  it('cancels a pending notice when remote control is paused on the PC', async () => {
    const ui = fakeUi({
      confirmPowerAction: vi.fn(
        (_action: PowerAction, _seconds: number, s: AbortSignal) =>
          new Promise<boolean>((resolve) => s.addEventListener('abort', () => resolve(false))),
      ),
    });
    const { executor, calls } = setup({ dryRun: false, ui });
    const pending = executor.execute(id(), command('log_off'));
    await vi.waitFor(() => expect(executor.pendingNotice).toBe('log_off'));
    expect(executor.cancelPending('Remote control was paused on the PC.')).toBe(true);
    expect(await pending).toEqual({ success: false, error: 'Log off cancelled: Remote control was paused on the PC.' });
    expect(calls).toHaveLength(0);
  });

  it('ignores a command id it has already executed', async () => {
    const { executor } = setup();
    const commandId = id();
    expect((await executor.execute(commandId, command('lock'))).success).toBe(true);
    expect(await executor.execute(commandId, command('lock'))).toMatchObject({ success: false });
  });
});

describe('scheduled shutdown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('runs the shutdown when the delay elapses, without a second notice', async () => {
    const { executor, calls, ui } = setup({ dryRun: false });
    const outcome = await executor.execute(id(), command('shutdown', { delaySeconds: 300 }));
    expect(outcome.result).toEqual({
      kind: 'scheduled',
      executeAt: Date.parse('2026-01-01T12:05:00Z'),
      message: 'Shutdown scheduled in 5 minutes.',
    });
    expect(ui.notify).toHaveBeenCalledWith('Shutdown scheduled', expect.stringContaining('5 minutes'));
    await vi.advanceTimersByTimeAsync(299_000);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls.map((c) => c.args)).toEqual([['/s', '/t', '0']]);
    expect(ui.confirmPowerAction).not.toHaveBeenCalled();
    expect(executor.scheduledShutdown).toBeNull();
  });

  it('can be cancelled from the phone', async () => {
    const { executor, calls } = setup({ dryRun: false });
    await executor.execute(id(), command('shutdown', { delaySeconds: 60 }));
    expect(executor.scheduledShutdown).not.toBeNull();
    const cancel = await executor.execute(id(), command('cancel_shutdown'));
    expect(cancel.result).toEqual({ kind: 'message', message: 'Cancelled the pending shutdown.' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls.map((c) => c.args)).toEqual([['/a']]);
  });

  it('is skipped if the PC slept through the scheduled time', async () => {
    let clock = Date.now();
    const { executor, calls, ui } = setup({ dryRun: false, now: () => clock });
    await executor.execute(id(), command('shutdown', { delaySeconds: 60 }));
    clock += 3 * 60 * 60_000; // woke up three hours later
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(0);
    expect(ui.notify).toHaveBeenCalledWith('Scheduled shutdown skipped', expect.any(String));
  });
});

describe('helpers', () => {
  it('simulates volume semantics', () => {
    expect(simulateVolume({ level: 95, muted: true }, { kind: 'up', step: 10 })).toEqual({ level: 100, muted: false });
    expect(simulateVolume({ level: 5, muted: true }, { kind: 'down', step: 10 })).toEqual({ level: 0, muted: true });
    expect(simulateVolume({ level: 5, muted: true }, { kind: 'set', level: 0 })).toEqual({ level: 0, muted: true });
    expect(simulateVolume({ level: 5, muted: false }, { kind: 'mute', mode: 'toggle' })).toEqual({ level: 5, muted: true });
  });

  it('extracts readable errors from PowerShell CLIXML', () => {
    const clixml =
      '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Error">Access denied &amp; more_x000D__x000A_</S><S S="Error">second line_x000D__x000A_</S></Objs>';
    expect(cleanStderr(clixml)).toBe('Access denied & more');
    expect(describeError(Object.assign(new Error('x'), { code: 'ENOENT' }))).toMatch(/not found/);
    expect(describeError(Object.assign(new Error('x'), { killed: true }))).toMatch(/timed out/);
    expect(describeError('weird')).toBe('Unknown error');
  });
});
