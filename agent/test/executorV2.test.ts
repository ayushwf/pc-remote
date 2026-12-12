/**
 * v2 commands: media, open apps, find my PC, brightness, keep-awake, clipboard and actions
 * scheduled for a set time. Live-mode tests use a mock runner, so nothing ever runs for real.
 */
import {
  type CommandRequest,
  type Feature,
  FEATURES,
  type NowPlaying,
  parseCommandRequest,
  TABS_NEED_PASSCODE_MESSAGE,
  TABS_OFF_MESSAGE,
} from '@pc-remote/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandExecutor, DRY_RUN_TABS, DRY_RUN_TRACK, type ScheduledInfo } from '../src/core/executor.ts';
import { silentLogger } from '../src/core/logger.ts';
import { createDriver } from '../src/core/platform/index.ts';
import { windowsPaths } from '../src/core/platform/windows.ts';
import { createExec } from '../src/core/runner.ts';
import type { AgentUi, PowerAction, RunResult } from '../src/core/types.ts';
import { decodePowerShell, fakeUi, mockRunner, type RecordedCall, STATUS_STUB } from './helpers.ts';

function command(type: string, params: Record<string, unknown> = {}): CommandRequest {
  const parsed = parseCommandRequest({ type, params });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

/** The PowerShell script text of a recorded call (empty for other programs). */
function script(call: RecordedCall): string {
  const index = call.args.indexOf('-EncodedCommand');
  return index >= 0 ? decodePowerShell(call.args[index + 1] ?? '') : '';
}

const APPS_JSON = JSON.stringify([
  { pid: 4242, name: 'notepad', label: 'Notepad', title: 'todo.txt - Notepad', icon: null },
  { pid: 100, name: 'explorer', label: 'Windows Explorer', title: 'Downloads', icon: null },
  { pid: 5151, name: 'chrome', label: 'Google Chrome', title: 'News - Google Chrome', icon: 'data:image/png;base64,AAAA' },
]);

/** Answers like the real Windows scripts would. */
function windowsLike(call: RecordedCall): RunResult {
  const text = script(call);
  const env = call.options?.env ?? {};
  if (text.includes('TabItem')) {
    return { stdout: JSON.stringify({ windows: [{ browser: 'Edge', title: 'Bank - Edge', tabs: [{ title: 'Bank', active: true }] }] }), stderr: '' };
  }
  if (text.includes('MainWindowHandle') && !env.PCREMOTE_APP_PID) return { stdout: APPS_JSON, stderr: '' };
  if (env.PCREMOTE_BRIGHTNESS) return { stdout: `${env.PCREMOTE_BRIGHTNESS}\r\n`, stderr: '' };
  if (text.includes('WmiMonitorBrightness')) return { stdout: '50\r\n', stderr: '' };
  return { stdout: 'ok\r\n', stderr: '' };
}

interface Options {
  dryRun?: boolean;
  ui?: AgentUi;
  features?: readonly Feature[];
  now?: () => number;
  tabs?: { enabled: boolean; passcodeSet: boolean };
}

function setup(options: Options = {}) {
  const mock = mockRunner(windowsLike);
  const ui = options.ui ?? fakeUi();
  const dryRun = options.dryRun ?? false;
  const driver = createDriver('win32', createExec({ runner: mock.runner, dryRun, logger: silentLogger }), {
    windowsPaths: windowsPaths('C:\\Windows'),
  });
  const state = { keepAwake: false, nowPlaying: null as NowPlaying | null };
  const onScheduleChange = vi.fn<(info: ScheduledInfo | null) => void>();
  const onScheduleSkipped = vi.fn<(info: ScheduledInfo) => void>();
  const onTabsViewed = vi.fn<(count: number) => void>();
  const tabs = options.tabs ?? { enabled: true, passcodeSet: true };
  const features = options.features ?? FEATURES;
  const executor = new CommandExecutor({
    driver,
    ui,
    logger: silentLogger,
    dryRun,
    isPaused: () => false,
    systemStatus: async () => STATUS_STUB,
    noticeSeconds: 10,
    ...(options.now ? { now: options.now } : {}),
    onScheduleChange,
    onScheduleSkipped,
    features: () => features,
    keepAwake: { get: () => state.keepAwake, set: (enabled) => (state.keepAwake = enabled) },
    media: { get: () => state.nowPlaying, set: (nowPlaying) => (state.nowPlaying = nowPlaying) },
    tabs: { enabled: () => tabs.enabled, passcodeSet: () => tabs.passcodeSet, onViewed: onTabsViewed },
  });
  return { executor, ui, calls: mock.calls, runner: mock.runner, state, onScheduleChange, onScheduleSkipped, onTabsViewed };
}

let nextId = 0;
const id = () => `v2-${++nextId}`;

describe('feature checks', () => {
  it('refuses a command whose feature this PC does not offer, without running anything', async () => {
    const { executor, runner } = setup({ features: ['schedule'] });
    for (const type of ['media_next', 'list_apps', 'brightness_up', 'find_pc', 'clipboard_set']) {
      const params = type === 'clipboard_set' ? { text: 'x' } : {};
      expect(await executor.execute(id(), command(type, params))).toEqual({
        success: false,
        error: 'This is not supported on this PC.',
      });
    }
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('still runs v1 commands with no v2 features at all', async () => {
    const { executor } = setup({ features: [], dryRun: true });
    expect((await executor.execute(id(), command('lock'))).success).toBe(true);
  });
});

describe('media', () => {
  it('passes the action to the media script only through an environment variable', async () => {
    const { executor, calls } = setup();
    const outcome = await executor.execute(id(), command('media_next'));
    expect(outcome).toMatchObject({ success: true, result: { kind: 'media', message: 'Skipped to the next track.' } });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(calls[0]?.options?.env).toEqual({ PCREMOTE_MEDIA_ACTION: 'next' });
    expect(script(calls[0] as RecordedCall)).toContain('TrySkipNextAsync');
  });

  it('only simulates in dry-run mode', async () => {
    const { executor, runner, state } = setup({ dryRun: true });
    state.nowPlaying = { ...DRY_RUN_TRACK, status: 'playing' };
    const pause = await executor.execute(id(), command('media_play_pause'));
    expect(pause.result).toMatchObject({ kind: 'media', nowPlaying: { status: 'paused' } });
    const next = await executor.execute(id(), command('media_next'));
    expect(next.result).toMatchObject({ kind: 'media', nowPlaying: { title: 'Next Simulated Track', status: 'playing' } });
    expect(runner.run).not.toHaveBeenCalled();
  });
});

describe('open apps', () => {
  it('lists apps with a window and hides protected system processes', async () => {
    const { executor } = setup();
    const outcome = await executor.execute(id(), command('list_apps'));
    expect(outcome.result?.kind).toBe('apps');
    if (outcome.result?.kind !== 'apps') return;
    expect(outcome.result.apps.map((app) => app.name)).toEqual(['notepad', 'chrome']);
    expect(outcome.result.apps[1]).toMatchObject({ label: 'Google Chrome', icon: 'data:image/png;base64,AAAA' });
  });

  it('asks a listed app to close, passing pid and name only through environment variables', async () => {
    const { executor, calls } = setup();
    const outcome = await executor.execute(id(), command('close_app', { pid: 4242, name: 'notepad' }));
    expect(outcome).toEqual({ success: true, result: { kind: 'message', message: 'Asked Notepad to close. It may ask to save first.' } });
    const close = calls.find((call) => call.options?.env?.PCREMOTE_APP_PID);
    expect(close?.options?.env).toEqual({ PCREMOTE_APP_PID: '4242', PCREMOTE_APP_NAME: 'notepad' });
    expect(script(close as RecordedCall)).toContain('CloseMainWindow');
    expect(script(close as RecordedCall)).not.toContain('Stop-Process');
  });

  it('refuses an app that is not in the current list of windows', async () => {
    const { executor, calls } = setup();
    // Right name, wrong pid (e.g. the app restarted, or someone guessed a pid).
    expect(await executor.execute(id(), command('close_app', { pid: 999, name: 'notepad' }))).toEqual({
      success: false,
      error: 'That app is no longer open on the PC.',
    });
    // Right pid, wrong name.
    expect(await executor.execute(id(), command('close_app', { pid: 4242, name: 'chrome' }))).toMatchObject({ success: false });
    expect(calls.some((call) => call.options?.env?.PCREMOTE_APP_PID)).toBe(false);
  });

  it('never closes protected processes, even if they have a window', async () => {
    const { executor, calls } = setup();
    for (const name of ['explorer', 'EXPLORER.EXE', 'winlogon', 'lsass', 'msedgewebview2']) {
      const outcome = await executor.execute(id(), command('close_app', { pid: 100, name }));
      expect(outcome).toMatchObject({ success: false, error: expect.stringContaining('cannot be closed remotely') });
    }
    expect(calls).toHaveLength(0);
  });

  it('works on a simulated list in dry-run mode', async () => {
    const { executor, runner } = setup({ dryRun: true });
    const list = await executor.execute(id(), command('list_apps'));
    expect(list.result).toMatchObject({ kind: 'apps', apps: expect.arrayContaining([expect.objectContaining({ pid: 4242 })]) });
    const close = await executor.execute(id(), command('close_app', { pid: 4242, name: 'notepad' }));
    expect(close.result).toEqual({ kind: 'message', message: 'Dry run: would ask Notepad to close. Nothing was executed.' });
    const again = await executor.execute(id(), command('list_apps'));
    expect(again.result).toMatchObject({ kind: 'apps', apps: expect.not.arrayContaining([expect.objectContaining({ pid: 4242 })]) });
    expect(runner.run).not.toHaveBeenCalled();
  });
});

describe('brightness', () => {
  it('moves relative to the current level', async () => {
    const { executor, calls } = setup();
    const outcome = await executor.execute(id(), command('brightness_up', { step: 20 }));
    expect(outcome.result).toEqual({ kind: 'brightness', level: 70, message: 'Brightness 70%' });
    expect(calls.at(-1)?.options?.env).toEqual({ PCREMOTE_BRIGHTNESS: '70' });
    const down = await executor.execute(id(), command('brightness_down', { step: 50 }));
    expect(down.result).toMatchObject({ level: 0 });
  });

  it('sets an exact level', async () => {
    const { executor, calls } = setup();
    expect((await executor.execute(id(), command('brightness_set', { level: 35 }))).result).toMatchObject({ level: 35 });
    expect(calls).toHaveLength(1);
  });

  it('is simulated in dry-run mode', async () => {
    const { executor, runner } = setup({ dryRun: true });
    const outcome = await executor.execute(id(), command('brightness_down', { step: 30 }));
    expect(outcome.result).toEqual({ kind: 'brightness', level: 40, message: 'Dry run (simulated): brightness 40%' });
    expect(runner.run).not.toHaveBeenCalled();
  });
});

describe('keep awake, clipboard and find my PC', () => {
  it('keeps the PC awake until turned off', async () => {
    const { executor, state } = setup();
    expect((await executor.execute(id(), command('keep_awake', { enabled: true }))).result).toMatchObject({
      kind: 'keep_awake',
      enabled: true,
    });
    expect(state.keepAwake).toBe(true);
    await executor.execute(id(), command('keep_awake', { enabled: false }));
    expect(state.keepAwake).toBe(false);
  });

  it('writes the clipboard on a real PC and never in dry-run mode', async () => {
    const live = setup();
    const outcome = await live.executor.execute(id(), command('clipboard_set', { text: 'Wi-Fi: hunter2' }));
    expect(outcome.result).toEqual({ kind: 'message', message: "Copied 14 characters to the PC's clipboard." });
    expect(live.ui.writeClipboard).toHaveBeenCalledWith('Wi-Fi: hunter2');

    const dry = setup({ dryRun: true });
    const simulated = await dry.executor.execute(id(), command('clipboard_set', { text: 'secret' }));
    expect(simulated.result).toMatchObject({ message: expect.stringContaining('Nothing was executed') });
    expect(dry.ui.writeClipboard).not.toHaveBeenCalled();
  });

  it('rejects clipboard text that is too long or contains NUL before it reaches the PC', () => {
    expect(parseCommandRequest({ type: 'clipboard_set', params: { text: 'x'.repeat(10_001) } }).ok).toBe(false);
    expect(parseCommandRequest({ type: 'clipboard_set', params: { text: 'a\u0000b' } }).ok).toBe(false);
    expect(parseCommandRequest({ type: 'clipboard_set', params: { text: '' } }).ok).toBe(false);
  });

  it('reports whether someone pressed "Found it"', async () => {
    const found = setup();
    expect((await found.executor.execute(id(), command('find_pc'))).result).toEqual({
      kind: 'message',
      message: 'Someone pressed "Found it" on the PC.',
    });
    expect(found.ui.findPc).toHaveBeenCalledWith(10, expect.any(AbortSignal));
    const timeout = setup({ ui: fakeUi({ findPc: vi.fn(async () => 'timeout' as const) }) });
    expect((await timeout.executor.execute(id(), command('find_pc'))).result).toMatchObject({
      message: 'The alert played for 10 seconds.',
    });
  });
});

describe('actions scheduled for a set time', () => {
  const NOW = Date.parse('2026-01-01T12:00:00Z');
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it('restarts at the set time, after the usual 10-second notice', async () => {
    const confirm = vi.fn(async (_action: PowerAction) => true);
    const { executor, calls, ui, onScheduleChange } = setup({ ui: fakeUi({ confirmPowerAction: confirm }) });
    const at = '2026-01-01T13:30:00Z';
    const outcome = await executor.execute(id(), command('schedule_action', { action: 'restart', at }));
    expect(outcome.result).toMatchObject({ kind: 'scheduled', executeAt: Date.parse(at) });
    expect(onScheduleChange).toHaveBeenLastCalledWith({ action: 'restart', executeAt: Date.parse(at) });
    expect(ui.notify).toHaveBeenCalledWith('Restart scheduled', expect.stringContaining('restart'));
    expect(executor.scheduledShutdown).toEqual({ action: 'restart', executeAt: Date.parse(at) });

    await vi.advanceTimersByTimeAsync(90 * 60_000 - 1000);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(confirm).toHaveBeenCalledWith('restart', 10, expect.any(AbortSignal));
    expect(calls.map((call) => call.args)).toEqual([['/r', '/t', '0']]);
    expect(onScheduleChange).toHaveBeenLastCalledWith(null);
  });

  it('does not restart if someone at the PC cancels the notice', async () => {
    const { executor, calls } = setup({ ui: fakeUi({ confirmPowerAction: vi.fn(async () => false) }) });
    await executor.execute(id(), command('schedule_action', { action: 'shutdown', at: '2026-01-01T12:10:00Z' }));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls).toHaveLength(0);
  });

  it('puts the PC to sleep at the set time', async () => {
    const { executor, calls, ui } = setup();
    await executor.execute(id(), command('schedule_action', { action: 'sleep', at: '2026-01-01T12:05:00Z' }));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls).toHaveLength(1);
    expect(script(calls[0] as RecordedCall)).toContain('SetSuspendState');
    expect(ui.confirmPowerAction).not.toHaveBeenCalled();
  });

  it('refuses a time that has already passed on this PC', async () => {
    const { executor } = setup();
    const outcome = await executor.execute(id(), command('schedule_action', { action: 'shutdown', at: '2026-01-01T11:59:00Z' }));
    expect(outcome).toEqual({ success: false, error: 'That time has already passed on this PC.' });
    const tooFar = await executor.execute(id(), command('schedule_action', { action: 'shutdown', at: '2026-01-09T12:00:00Z' }));
    expect(tooFar).toMatchObject({ success: false, error: expect.stringContaining('7 days') });
    expect(executor.scheduledShutdown).toBeNull();
  });

  it('replaces an earlier schedule, and can be cancelled from the phone', async () => {
    const { executor, calls, ui } = setup();
    await executor.execute(id(), command('schedule_action', { action: 'shutdown', at: '2026-01-01T12:30:00Z' }));
    await executor.execute(id(), command('schedule_action', { action: 'restart', at: '2026-01-01T12:45:00Z' }));
    expect(executor.scheduledShutdown).toMatchObject({ action: 'restart' });
    const cancel = await executor.execute(id(), command('cancel_shutdown'));
    expect(cancel.result).toEqual({ kind: 'message', message: 'Cancelled the pending restart.' });
    expect(ui.notify).toHaveBeenCalledWith('Restart cancelled', 'The scheduled restart was cancelled from your phone.');
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(calls.map((call) => call.args)).toEqual([['/a']]);
  });

  it('re-arms a schedule saved before PC Remote restarted', async () => {
    const { executor, calls } = setup();
    executor.restoreSchedule({ action: 'shutdown', executeAt: NOW + 5 * 60_000 });
    expect(executor.scheduledShutdown).toEqual({ action: 'shutdown', executeAt: NOW + 5 * 60_000 });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls.map((call) => call.args)).toEqual([['/s', '/t', '0']]);
  });

  it('skips a saved schedule whose time passed while the PC was off', async () => {
    const { executor, calls, onScheduleSkipped } = setup();
    executor.restoreSchedule({ action: 'restart', executeAt: NOW - 3 * 60 * 60_000 });
    expect(executor.scheduledShutdown).toBeNull();
    expect(onScheduleSkipped).toHaveBeenCalledWith({ action: 'restart', executeAt: NOW - 3 * 60 * 60_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(0);
  });

  it('keeps the schedule (for the next start) but stops the timer when PC Remote quits', async () => {
    const { executor, calls, onScheduleChange } = setup();
    await executor.execute(id(), command('schedule_action', { action: 'shutdown', at: '2026-01-01T12:02:00Z' }));
    onScheduleChange.mockClear();
    executor.dispose();
    expect(onScheduleChange).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls).toHaveLength(0);
  });

  it('only logs in dry-run mode when the time comes', async () => {
    const { executor, runner } = setup({ dryRun: true });
    const outcome = await executor.execute(id(), command('schedule_action', { action: 'shutdown', at: '2026-01-01T12:02:00Z' }));
    expect(outcome.result).toMatchObject({ message: expect.stringContaining('Dry run') });
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(runner.run).not.toHaveBeenCalled();
  });
});

describe('browser tabs', () => {
  it('are refused while sharing is off on the PC, and without a passcode', async () => {
    const off = setup({ tabs: { enabled: false, passcodeSet: true } });
    expect(await off.executor.execute(id(), command('list_tabs'))).toEqual({ success: false, error: TABS_OFF_MESSAGE });
    const noPasscode = setup({ tabs: { enabled: true, passcodeSet: false } });
    expect(await noPasscode.executor.execute(id(), command('list_tabs'))).toEqual({ success: false, error: TABS_NEED_PASSCODE_MESSAGE });
    expect(off.calls).toHaveLength(0);
    expect(noPasscode.calls).toHaveLength(0);
    expect(off.onTabsViewed).not.toHaveBeenCalled();
  });

  it('are read on a real PC and every view is announced', async () => {
    const { executor, onTabsViewed } = setup();
    const outcome = await executor.execute(id(), command('list_tabs'));
    expect(outcome.result).toEqual({
      kind: 'tabs',
      method: 'uia',
      windows: [{ browser: 'Edge', title: 'Bank - Edge', tabs: [{ title: 'Bank', active: true }] }],
      count: 1,
    });
    expect(onTabsViewed).toHaveBeenCalledWith(1);
  });

  it('are only simulated in dry-run mode (the real browsers are never read)', async () => {
    const { executor, runner, onTabsViewed } = setup({ dryRun: true });
    const outcome = await executor.execute(id(), command('list_tabs'));
    expect(outcome.result).toEqual({ kind: 'tabs', ...DRY_RUN_TABS });
    expect(runner.run).not.toHaveBeenCalled();
    expect(onTabsViewed).toHaveBeenCalledWith(4);
  });
});
