import { commandParamSchemas } from '@pc-remote/shared';
import { describe, expect, it } from 'vitest';
import {
  BATTERY_SCRIPT,
  CLOSE_APP_SCRIPT,
  createWindowsDriver,
  LIST_APPS_SCRIPT,
  parseWindowsApps,
  parseWindowsBattery,
  LIST_TABS_SCRIPT,
  parseWindowsNowPlaying,
  parseWindowsTabs,
  parseWindowsVolume,
  SLEEP_SCRIPT,
  VOLUME_SCRIPT,
  windowsPaths,
} from '../src/core/platform/windows.ts';
import { decodePowerShell, exitError, liveExec, mockRunner } from './helpers.ts';

const paths = windowsPaths('C:\\Windows');
const SHUTDOWN = 'C:\\Windows\\System32\\shutdown.exe';
const RUNDLL32 = 'C:\\Windows\\System32\\rundll32.exe';
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const PS_PREFIX = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand'];

function setup(stdout = '') {
  const { runner, calls } = mockRunner(() => ({ stdout, stderr: '' }));
  return { driver: createWindowsDriver(liveExec(runner), paths), calls };
}

describe('Windows command mapping', () => {
  it('maps power actions to shutdown.exe / rundll32 with fixed arguments', async () => {
    const { driver, calls } = setup();
    await driver.shutdown();
    await driver.restart();
    await driver.logOff();
    await driver.lock();
    expect(calls.map(({ file, args }) => ({ file, args }))).toEqual([
      { file: SHUTDOWN, args: ['/s', '/t', '0'] },
      { file: SHUTDOWN, args: ['/r', '/t', '0'] },
      { file: SHUTDOWN, args: ['/l'] },
      { file: RUNDLL32, args: ['user32.dll,LockWorkStation'] },
    ]);
  });

  it('puts the PC to sleep with a fixed, encoded PowerShell script', async () => {
    const { driver, calls } = setup();
    await driver.sleep();
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.file).toBe(POWERSHELL);
    expect(call?.args.slice(0, 5)).toEqual(PS_PREFIX);
    expect(call?.args).toHaveLength(6);
    const script = decodePowerShell(call?.args[5] ?? '');
    expect(script).toContain(SLEEP_SCRIPT);
    expect(script).toContain('SetSuspendState');
  });

  it('passes volume values through environment variables, never inside the script', async () => {
    const { driver, calls } = setup('{"level":30,"muted":false}');
    expect(await driver.volume({ kind: 'set', level: 30 })).toEqual({ level: 30, muted: false });
    await driver.volume({ kind: 'up', step: 5 });
    await driver.volume({ kind: 'down', step: 15 });
    await driver.volume({ kind: 'mute', mode: 'toggle' });
    await driver.volume({ kind: 'mute', mode: 'unmute' });
    expect(calls.map((c) => c.options?.env)).toEqual([
      { PCREMOTE_VOLUME_OP: 'set', PCREMOTE_VOLUME_VALUE: '30' },
      { PCREMOTE_VOLUME_OP: 'up', PCREMOTE_VOLUME_VALUE: '5' },
      { PCREMOTE_VOLUME_OP: 'down', PCREMOTE_VOLUME_VALUE: '15' },
      { PCREMOTE_VOLUME_OP: 'toggle', PCREMOTE_VOLUME_VALUE: '0' },
      { PCREMOTE_VOLUME_OP: 'unmute', PCREMOTE_VOLUME_VALUE: '0' },
    ]);
    // Every call runs the identical constant script: user input can never alter the code.
    const scripts = new Set(calls.map((c) => c.args[5]));
    expect(scripts.size).toBe(1);
    expect(decodePowerShell(calls[0]?.args[5] ?? '')).toContain(VOLUME_SCRIPT);
    for (const call of calls) expect(call.args.slice(0, 5)).toEqual(PS_PREFIX);
  });

  it('opens validated URLs as a single argument (no shell, no splitting)', async () => {
    const { driver, calls } = setup();
    const parsed = commandParamSchemas.open_url.parse({ url: 'https://example.com/search?q=a&b=$(calc)|whoami' });
    await driver.openUrl(parsed.url);
    expect(calls).toEqual([
      expect.objectContaining({
        file: RUNDLL32,
        args: ['url.dll,FileProtocolHandler', 'https://example.com/search?q=a&b=$(calc)|whoami'],
      }),
    ]);
  });

  it('aborts an OS-level shutdown with shutdown /a and ignores "nothing to abort"', async () => {
    const { runner, calls } = mockRunner(() => {
      throw exitError(1116, 'Unable to abort the system shutdown because no shutdown was in progress.');
    });
    const driver = createWindowsDriver(liveExec(runner), paths);
    await expect(driver.abortOsShutdown()).resolves.toBeUndefined();
    expect(calls).toEqual([expect.objectContaining({ file: SHUTDOWN, args: ['/a'] })]);
  });

  it('reads the battery with a read-only probe', async () => {
    const { driver, calls } = setup('{"EstimatedChargeRemaining":76,"BatteryStatus":2}');
    expect(await driver.battery()).toEqual({ percent: 76, charging: true });
    expect(decodePowerShell(calls[0]?.args[5] ?? '')).toContain(BATTERY_SCRIPT);
  });
});

describe('Windows output parsers', () => {
  it('parses volume JSON', () => {
    expect(parseWindowsVolume('{"level":42,"muted":true}\r\n')).toEqual({ level: 42, muted: true });
    expect(parseWindowsVolume('garbage')).toBeNull();
    expect(parseWindowsVolume('{"level":"x"}')).toBeNull();
  });

  it('parses battery JSON (desktop PCs have none)', () => {
    expect(parseWindowsBattery('')).toBeNull();
    expect(parseWindowsBattery('{"EstimatedChargeRemaining":55,"BatteryStatus":1}')).toEqual({
      percent: 55,
      charging: false,
    });
    expect(parseWindowsBattery('{"BatteryStatus":1}')).toBeNull();
  });
});

describe('Windows v2', () => {
  it('reads media, windows and brightness with read-only probes and passes values only via env', async () => {
    const { driver, calls } = setup('');
    await driver.listApps();
    await driver.getBrightness();
    await driver.setBrightness(150);
    await driver.closeApp({ pid: 12, name: 'notepad' });
    await driver.mediaControl('previous');
    expect(calls.every((call) => call.file === POWERSHELL)).toBe(true);
    expect(calls.map((call) => call.options?.env)).toEqual([
      undefined,
      undefined,
      { PCREMOTE_BRIGHTNESS: '100' },
      { PCREMOTE_APP_PID: '12', PCREMOTE_APP_NAME: 'notepad' },
      { PCREMOTE_MEDIA_ACTION: 'previous' },
    ]);
    // No user value is ever part of the script text.
    for (const call of calls) expect(decodePowerShell(call.args.at(-1) ?? '')).not.toContain('notepad');
  });

  it('closes apps only through WM_CLOSE (never by killing the process)', () => {
    expect(CLOSE_APP_SCRIPT).toContain('CloseMainWindow');
    expect(CLOSE_APP_SCRIPT).not.toMatch(/Stop-Process|taskkill|\.Kill\(/i);
    expect(LIST_APPS_SCRIPT).toContain('IsWindowVisible');
  });

  it('offers brightness only when the screen reports a level', async () => {
    expect(await setup('').driver.probeFeatures()).toEqual(['media', 'now_playing', 'apps', 'browser_tabs']);
    expect(await setup('65\r\n').driver.probeFeatures()).toEqual(['media', 'now_playing', 'apps', 'browser_tabs', 'brightness']);
  });

  it('parses the app list and drops malformed entries and bad icons', () => {
    const apps = parseWindowsApps(
      JSON.stringify([
        { pid: 1, name: 'notepad', label: 'Notepad', title: 'a.txt', icon: 'data:image/png;base64,AAAA' },
        { pid: 2, name: 'evil', label: '', title: 'x', icon: 'javascript:alert(1)' },
        { pid: 'x', name: 'bad' },
        null,
      ]),
    );
    expect(apps).toEqual([
      { pid: 1, name: 'notepad', label: 'Notepad', title: 'a.txt', icon: 'data:image/png;base64,AAAA' },
      { pid: 2, name: 'evil', title: 'x', icon: null },
    ]);
    // PowerShell prints a single object (not an array) when only one app is open.
    expect(parseWindowsApps('{"pid":3,"name":"code","title":"t","icon":null}')).toHaveLength(1);
    expect(parseWindowsApps('')).toEqual([]);
    expect(parseWindowsApps('not json')).toEqual([]);
  });

  it('parses "now playing" lines, keeping the track when the artwork is unusable', () => {
    expect(
      parseWindowsNowPlaying('{"title":"Song","artist":"Band","album":"","app":"Spotify.exe","status":"playing","art":null}'),
    ).toEqual({ title: 'Song', artist: 'Band', app: 'Spotify', status: 'playing', art: null });
    expect(parseWindowsNowPlaying('{"title":"Song","artist":"","app":"Chrome","status":"paused","art":"data:text/html;base64,AAAA"}')).toEqual({
      title: 'Song',
      artist: '',
      app: 'Chrome',
      status: 'paused',
      art: null,
    });
    expect(parseWindowsNowPlaying('null')).toBeNull();
    expect(parseWindowsNowPlaying('{"title":""}')).toBeNull();
  });
});

describe('Windows browser tabs (read-only, best effort)', () => {
  it('reads tabs with a read-only UI Automation script and never changes anything', async () => {
    const { driver, calls } = setup('{"windows":[]}');
    await driver.listBrowserTabs();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options?.env).toBeUndefined();
    expect(LIST_TABS_SCRIPT).toContain('TabItem');
    expect(LIST_TABS_SCRIPT).not.toMatch(/Invoke\(|SetFocus|Select\(|Stop-Process|CloseMainWindow|SendKeys/);
  });

  it('groups tabs by window, marks the active tab and falls back to window titles', () => {
    const parsed = parseWindowsTabs(
      JSON.stringify({
        windows: [
          { browser: 'Chrome', title: 'News - Google Chrome', tabs: [{ title: 'News', active: true }, { title: 'Mail', active: false }] },
          { browser: 'Firefox', title: 'Docs - Mozilla Firefox', tabs: [] },
          { browser: 'Opera', title: 'x', tabs: [{ title: 'y' }] },
          { browser: 'Edge', title: '', tabs: [{ title: 'z' }] },
        ],
      }),
    );
    expect(parsed).toEqual({
      method: 'uia',
      windows: [
        { browser: 'Chrome', title: 'News - Google Chrome', tabs: [{ title: 'News', active: true }, { title: 'Mail' }] },
        { browser: 'Firefox', title: 'Docs - Mozilla Firefox', tabs: [{ title: 'Docs - Mozilla Firefox', active: true }] },
      ],
      count: 3,
    });
    expect(parseWindowsTabs('{"windows":[{"browser":"Brave","title":"A - Brave","tabs":[]}]}').method).toBe('titles');
    expect(parseWindowsTabs('not json')).toEqual({ method: 'titles', windows: [], count: 0 });
  });
});
