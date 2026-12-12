/**
 * macOS implementation. AppleScript snippets are fixed; variable values are passed as
 * separate argv items to the script's `on run argv` handler (no string interpolation).
 */
import { type AppInfo, APPS_MAX, type BatteryInfo } from '@pc-remote/shared';
import type { Invocation, MediaAction, VolumeOp, VolumeState } from '../types.ts';
import { clampPercent, type Exec, type PlatformDriver } from './driver.ts';

const OSASCRIPT = '/usr/bin/osascript';
const PMSET = '/usr/bin/pmset';
const OPEN = '/usr/bin/open';

/** Volume handler; argv = [operation, amount]. Prints "<level>,<muted>". */
export const VOLUME_APPLESCRIPT = [
  'on run argv',
  'set op to item 1 of argv',
  'set amount to (item 2 of argv) as integer',
  'set current to output volume of (get volume settings)',
  'if op is "up" then',
  'set volume output volume (current + amount)',
  'set volume output muted false',
  'else if op is "down" then',
  'set volume output volume (current - amount)',
  'else if op is "set" then',
  'set volume output volume amount',
  'if amount > 0 then set volume output muted false',
  'else if op is "mute" then',
  'set volume output muted true',
  'else if op is "unmute" then',
  'set volume output muted false',
  'else if op is "toggle" then',
  'set volume output muted (not (output muted of (get volume settings)))',
  'end if',
  'set s to get volume settings',
  'return ((output volume of s) as text) & "," & ((output muted of s) as text)',
  'end run',
];

function osascript(lines: string[], argv: string[] = []): Invocation {
  return { file: OSASCRIPT, args: [...lines.flatMap((line) => ['-e', line]), ...argv], sideEffect: true };
}

/**
 * JavaScript for Automation resolves apps at run time, so these scripts never trigger the
 * "Where is Spotify?" dialog that AppleScript shows when an app is not installed. Values arrive
 * as argv items, never inside the script text.
 */
function jxa(script: string, argv: string[], sideEffect: boolean): Invocation {
  return { file: OSASCRIPT, args: ['-l', 'JavaScript', '-e', script, ...argv], sideEffect };
}

/** argv = [playpause|next|previous]. Only controls Spotify or Music if already running. */
export const MEDIA_JXA = `function run(argv) {
  var action = argv[0];
  var players = ['Spotify', 'Music'];
  for (var i = 0; i < players.length; i++) {
    var app;
    try { app = Application(players[i]); if (!app.running()) continue; } catch (e) { continue; }
    if (action === 'playpause') app.playpause();
    else if (action === 'next') app.nextTrack();
    else if (action === 'previous') app.previousTrack();
    else throw new Error('Unknown media action');
    return players[i];
  }
  throw new Error('Nothing to control. Open Spotify or Music on the Mac first.');
}`;

/** Read-only: regular (non-background) apps, as JSON. */
export const LIST_APPS_JXA = `function run() {
  var procs = Application('System Events').processes.whose({ backgroundOnly: false })();
  var out = [];
  for (var i = 0; i < procs.length && out.length < ${APPS_MAX}; i++) {
    try { out.push({ pid: procs[i].unixId(), name: procs[i].name() }); } catch (e) {}
  }
  return JSON.stringify(out);
}`;

/** argv = [app name]. Asks the app to quit normally (it may ask to save first). */
export const QUIT_APP_JXA = `function run(argv) { Application(argv[0]).quit(); return 'ok'; }`;

const MEDIA_ARG: Record<MediaAction, string> = { play_pause: 'playpause', next: 'next', previous: 'previous' };

export function parseDarwinApps(stdout: string): AppInfo[] {
  try {
    const data = JSON.parse(stdout.trim()) as unknown;
    if (!Array.isArray(data)) return [];
    return data
      .filter((item): item is { pid: number; name: string } => {
        const raw = item as { pid?: unknown; name?: unknown };
        return typeof raw.pid === 'number' && raw.pid > 0 && typeof raw.name === 'string' && raw.name.length > 0;
      })
      .slice(0, APPS_MAX)
      .map((item) => ({ pid: item.pid, name: item.name.slice(0, 128), title: '', icon: null }));
  } catch {
    return [];
  }
}

export function darwinInvocations() {
  return {
    shutdown: (): Invocation => osascript(['tell application "System Events" to shut down']),
    restart: (): Invocation => osascript(['tell application "System Events" to restart']),
    // «event aevtrlgo» = "really log out" (no second confirmation; our own notice already ran).
    logOff: (): Invocation => osascript(['tell application "loginwindow" to «event aevtrlgo»']),
    sleep: (): Invocation => ({ file: PMSET, args: ['sleepnow'], sideEffect: true }),
    // Locks when "Require password immediately after sleep or screen saver" is enabled (default).
    lock: (): Invocation => ({ file: PMSET, args: ['displaysleepnow'], sideEffect: true }),
    volume: (op: VolumeOp): Invocation => {
      switch (op.kind) {
        case 'get':
          return { ...osascript(VOLUME_APPLESCRIPT, ['get', '0']), sideEffect: false };
        case 'up':
        case 'down':
          return osascript(VOLUME_APPLESCRIPT, [op.kind, String(op.step)]);
        case 'set':
          return osascript(VOLUME_APPLESCRIPT, ['set', String(op.level)]);
        case 'mute':
          return osascript(VOLUME_APPLESCRIPT, [op.mode, '0']);
      }
    },
    openUrl: (url: string): Invocation => ({ file: OPEN, args: [url], sideEffect: true }),
    battery: (): Invocation => ({ file: PMSET, args: ['-g', 'batt'], sideEffect: false }),
    mediaControl: (action: MediaAction): Invocation => jxa(MEDIA_JXA, [MEDIA_ARG[action]], true),
    listApps: (): Invocation => jxa(LIST_APPS_JXA, [], false),
    quitApp: (name: string): Invocation => jxa(QUIT_APP_JXA, [name], true),
  };
}

export function parseDarwinVolume(stdout: string): VolumeState | null {
  const match = /^\s*(\d{1,3}),(true|false)\s*$/.exec(stdout);
  if (!match) return null;
  return { level: clampPercent(Number(match[1])), muted: match[2] === 'true' };
}

/** Parses `pmset -g batt`, e.g. "-InternalBattery-0 (id=1234)	85%; charging; 1:02 remaining". */
export function parseDarwinBattery(stdout: string): BatteryInfo | null {
  const match = /(\d{1,3})%;\s*([^;]+);/.exec(stdout);
  if (!match) return null;
  const state = (match[2] ?? '').trim().toLowerCase();
  return { percent: clampPercent(Number(match[1])), charging: state !== 'discharging' };
}

export function createDarwinDriver(exec: Exec): PlatformDriver {
  const inv = darwinInvocations();
  return {
    shutdown: async () => void (await exec(inv.shutdown())),
    restart: async () => void (await exec(inv.restart())),
    logOff: async () => void (await exec(inv.logOff())),
    sleep: async () => void (await exec(inv.sleep())),
    lock: async () => void (await exec(inv.lock())),
    // Scheduled shutdowns are managed by the agent itself on macOS (no root needed).
    abortOsShutdown: async () => {},
    volume: async (op) => parseDarwinVolume((await exec(inv.volume(op))).stdout),
    openUrl: async (url) => void (await exec(inv.openUrl(url))),
    battery: async () => parseDarwinBattery((await exec(inv.battery())).stdout),
    // No public "now playing" or brightness API on macOS: those features are not offered.
    probeFeatures: () => Promise.resolve(['media', 'apps']),
    mediaControl: async (action) => void (await exec(inv.mediaControl(action))),
    watchMedia: () => null,
    listApps: async () => parseDarwinApps((await exec(inv.listApps())).stdout),
    closeApp: async (target) => void (await exec(inv.quitApp(target.name))),
    getBrightness: () => Promise.resolve(null),
    setBrightness: () => Promise.reject(new Error('Brightness control is not supported on this Mac.')),
    // Browser tabs are only read on Windows (UI Automation).
    listBrowserTabs: () => Promise.resolve(null),
  };
}
