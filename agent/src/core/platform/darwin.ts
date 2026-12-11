/**
 * macOS implementation. AppleScript snippets are fixed; variable values are passed as
 * separate argv items to the script's `on run argv` handler (no string interpolation).
 */
import type { BatteryInfo } from '@pc-remote/shared';
import type { Invocation, VolumeOp, VolumeState } from '../types.ts';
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
  };
}
