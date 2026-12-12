/**
 * Linux implementation (systemd + common desktop tools). Tool availability varies between
 * distributions/desktops, so several actions try a list of tools in order.
 */
import { readdir, readFile } from 'node:fs/promises';
import { type AppInfo, APPS_MAX, type BatteryInfo, type Feature, type NowPlaying, nowPlayingSchema } from '@pc-remote/shared';
import type { Invocation, MediaAction, VolumeOp, VolumeState } from '../types.ts';
import { clampPercent, type Exec, firstAvailable, isNotFound, type PlatformDriver } from './driver.ts';

export interface LinuxEnvironment {
  /** XDG_SESSION_ID of the graphical session, if known. */
  sessionId?: string | undefined;
  username: string;
}

export interface LinuxFs {
  readdir(path: string): Promise<string[]>;
  readFile(path: string): Promise<string>;
}

const nodeFs: LinuxFs = {
  readdir: (path) => readdir(path),
  readFile: (path) => readFile(path, 'utf8'),
};

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_USERNAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

const run = (file: string, args: string[], sideEffect = true): Invocation => ({ file, args, sideEffect });

export function linuxInvocations(env: LinuxEnvironment) {
  return {
    shutdown: () => run('systemctl', ['poweroff']),
    restart: () => run('systemctl', ['reboot']),
    sleep: () => run('systemctl', ['suspend']),
    lock: (): Invocation[] => [
      run('loginctl', ['lock-session']),
      run('xdg-screensaver', ['lock']),
      run('gnome-screensaver-command', ['-l']),
      run('dm-tool', ['lock']),
    ],
    logOff: (): Invocation => {
      if (env.sessionId && SAFE_SESSION_ID.test(env.sessionId)) {
        return run('loginctl', ['terminate-session', env.sessionId]);
      }
      if (SAFE_USERNAME.test(env.username)) return run('loginctl', ['terminate-user', env.username]);
      throw new Error('Cannot determine the session to log off');
    },
    openUrl: (url: string) => run('xdg-open', [url]),
    // v2: optional desktop tools, detected at start-up with read-only probes.
    playerctlVersion: () => run('playerctl', ['--version'], false),
    media: (action: MediaAction) => run('playerctl', [PLAYERCTL_ACTION[action]]),
    mediaWatch: () => run('playerctl', ['--follow', 'metadata', '--format', PLAYERCTL_FORMAT], false),
    wmctrlCheck: () => run('wmctrl', ['-m'], false),
    listWindows: () => run('wmctrl', ['-lp'], false),
    closeWindow: (windowId: string) => {
      if (!/^0x[0-9a-f]{1,16}$/i.test(windowId)) throw new Error('Invalid window id');
      return run('wmctrl', ['-ic', windowId]);
    },
    brightnessGet: () => run('brightnessctl', ['-m', '-c', 'backlight'], false),
    brightnessSet: (level: number) => run('brightnessctl', ['-m', '-c', 'backlight', 'set', `${clampPercent(level)}%`]),
  };
}

const PLAYERCTL_ACTION: Record<MediaAction, string> = { play_pause: 'play-pause', next: 'next', previous: 'previous' };
/** Fixed playerctl output format: status, player, title, artist, album (tab separated). */
export const PLAYERCTL_FORMAT = '{{status}}\t{{playerName}}\t{{title}}\t{{artist}}\t{{album}}';

export function parsePlayerctlLine(line: string): NowPlaying | null {
  const [status = '', player = '', title = '', artist = '', album = ''] = line.replace(/\r?\n$/, '').split('\t');
  if (!title.trim()) return null;
  const parsed = nowPlayingSchema.safeParse({
    title: title.slice(0, 300),
    artist: artist.slice(0, 300),
    ...(album ? { album: album.slice(0, 300) } : {}),
    app: (player.charAt(0).toUpperCase() + player.slice(1)).slice(0, 120) || 'Media player',
    status: status === 'Playing' ? 'playing' : status === 'Paused' ? 'paused' : 'stopped',
    art: null,
  });
  return parsed.success ? parsed.data : null;
}

export interface LinuxWindow {
  windowId: string;
  pid: number;
  title: string;
}

/** Parses `wmctrl -lp`: "<id> <desktop> <pid> <host> <title>". Sticky (-1) windows are panels. */
export function parseWmctrl(stdout: string): LinuxWindow[] {
  const windows: LinuxWindow[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(0x[0-9a-f]+)\s+(-?\d+)\s+(\d+)\s+\S+\s+(.*)$/i.exec(line.trim());
    if (!match || match[2] === '-1' || match[3] === '0') continue;
    windows.push({ windowId: match[1] ?? '', pid: Number(match[3]), title: (match[4] ?? '').slice(0, 300) });
  }
  return windows;
}

/** Parses `brightnessctl -m`: "device,class,current,percent%,max". */
export function parseBrightnessctl(stdout: string): number | null {
  const match = /,(\d{1,3})%,/.exec(stdout);
  return match ? clampPercent(Number(match[1])) : null;
}

interface VolumeBackend {
  query(): Invocation[];
  parse(outputs: string[]): VolumeState | null;
  setLevel(level: number): Invocation;
  setMute(mode: 'toggle' | 'mute' | 'unmute'): Invocation;
}

const muteArg = (mode: 'toggle' | 'mute' | 'unmute') => (mode === 'toggle' ? 'toggle' : mode === 'mute' ? '1' : '0');

/** PipeWire (WirePlumber), then PulseAudio (also works on PipeWire), then ALSA. */
export const LINUX_VOLUME_BACKENDS: Record<'wpctl' | 'pactl' | 'amixer', VolumeBackend> = {
  wpctl: {
    query: () => [run('wpctl', ['get-volume', '@DEFAULT_AUDIO_SINK@'], false)],
    parse: ([out = '']) => {
      const m = /Volume:\s*([\d.]+)(\s*\[MUTED\])?/.exec(out);
      return m ? { level: clampPercent(Number(m[1]) * 100), muted: Boolean(m[2]) } : null;
    },
    setLevel: (level) => run('wpctl', ['set-volume', '@DEFAULT_AUDIO_SINK@', `${level}%`]),
    setMute: (mode) => run('wpctl', ['set-mute', '@DEFAULT_AUDIO_SINK@', muteArg(mode)]),
  },
  pactl: {
    query: () => [
      run('pactl', ['get-sink-volume', '@DEFAULT_SINK@'], false),
      run('pactl', ['get-sink-mute', '@DEFAULT_SINK@'], false),
    ],
    parse: ([vol = '', mute = '']) => {
      const level = /(\d{1,3})%/.exec(vol);
      const muted = /Mute:\s*(yes|no)/i.exec(mute);
      return level && muted ? { level: clampPercent(Number(level[1])), muted: muted[1]?.toLowerCase() === 'yes' } : null;
    },
    setLevel: (level) => run('pactl', ['set-sink-volume', '@DEFAULT_SINK@', `${level}%`]),
    setMute: (mode) => run('pactl', ['set-sink-mute', '@DEFAULT_SINK@', muteArg(mode)]),
  },
  amixer: {
    query: () => [run('amixer', ['get', 'Master'], false)],
    parse: ([out = '']) => {
      const m = /\[(\d{1,3})%\](?:.*?\[(on|off)\])?/.exec(out);
      return m ? { level: clampPercent(Number(m[1])), muted: m[2] === 'off' } : null;
    },
    setLevel: (level) => run('amixer', ['set', 'Master', `${level}%`]),
    setMute: (mode) => run('amixer', ['set', 'Master', mode]),
  },
};

async function readState(exec: Exec, backend: VolumeBackend): Promise<VolumeState | null> {
  const outputs: string[] = [];
  for (const invocation of backend.query()) outputs.push((await exec(invocation)).stdout);
  return backend.parse(outputs);
}

async function applyVolume(exec: Exec, backend: VolumeBackend, op: VolumeOp): Promise<VolumeState | null> {
  const before = await readState(exec, backend);
  switch (op.kind) {
    case 'get':
      return before;
    case 'up':
    case 'down': {
      if (!before) throw new Error('Could not read the current volume');
      const level = clampPercent(before.level + (op.kind === 'up' ? op.step : -op.step));
      await exec(backend.setLevel(level));
      if (op.kind === 'up' && before.muted) await exec(backend.setMute('unmute'));
      break;
    }
    case 'set':
      await exec(backend.setLevel(op.level));
      if (op.level > 0 && before?.muted) await exec(backend.setMute('unmute'));
      break;
    case 'mute':
      await exec(backend.setMute(op.mode));
      break;
  }
  return readState(exec, backend);
}

export async function readLinuxBattery(fs: LinuxFs = nodeFs): Promise<BatteryInfo | null> {
  const base = '/sys/class/power_supply';
  let entries: string[];
  try {
    entries = await fs.readdir(base);
  } catch {
    return null;
  }
  const battery = entries.find((e) => /^BAT/i.test(e));
  if (!battery) return null;
  try {
    const capacity = Number((await fs.readFile(`${base}/${battery}/capacity`)).trim());
    if (!Number.isFinite(capacity)) return null;
    const status = (await fs.readFile(`${base}/${battery}/status`).catch(() => '')).trim();
    return { percent: clampPercent(capacity), charging: status ? status !== 'Discharging' : null };
  } catch {
    return null;
  }
}

export function createLinuxDriver(exec: Exec, env: LinuxEnvironment, fs: LinuxFs = nodeFs): PlatformDriver {
  const inv = linuxInvocations(env);
  return {
    shutdown: async () => void (await exec(inv.shutdown())),
    restart: async () => void (await exec(inv.restart())),
    logOff: async () => void (await exec(inv.logOff())),
    sleep: async () => void (await exec(inv.sleep())),
    lock: async () => void (await firstAvailable(exec, inv.lock(), 'lock the screen')),
    // Scheduled shutdowns are managed by the agent itself (no root/polkit needed).
    abortOsShutdown: async () => {},
    volume: async (op) => {
      for (const backend of Object.values(LINUX_VOLUME_BACKENDS)) {
        try {
          return await applyVolume(exec, backend, op);
        } catch (err) {
          if (isNotFound(err)) continue;
          throw err;
        }
      }
      throw new Error('No supported audio tool found (install wireplumber, pulseaudio-utils or alsa-utils)');
    },
    openUrl: async (url) => void (await exec(inv.openUrl(url))),
    battery: () => readLinuxBattery(fs),
    probeFeatures: async () => {
      const features: Feature[] = [];
      const has = async (invocation: Invocation) => {
        try {
          return (await exec(invocation)).stdout;
        } catch {
          return null;
        }
      };
      if ((await has(inv.playerctlVersion())) !== null) features.push('media', 'now_playing');
      if ((await has(inv.wmctrlCheck())) !== null) features.push('apps');
      const brightness = await has(inv.brightnessGet());
      if (brightness !== null && parseBrightnessctl(brightness) !== null) features.push('brightness');
      return features;
    },
    mediaControl: async (action) => void (await exec(inv.media(action))),
    watchMedia: (spawn, onChange) => {
      if (!spawn) return null;
      const invocation = inv.mediaWatch();
      const process = spawn(invocation.file, invocation.args, {}, (line) => onChange(parsePlayerctlLine(line)), () => onChange(null));
      return () => process.stop();
    },
    listApps: async () => {
      const windows = parseWmctrl((await exec(inv.listWindows())).stdout);
      const apps: AppInfo[] = [];
      const seen = new Set<number>();
      for (const window of windows) {
        if (seen.has(window.pid) || apps.length >= APPS_MAX) continue;
        seen.add(window.pid);
        const name = (await fs.readFile(`/proc/${window.pid}/comm`).catch(() => '')).trim();
        if (name) apps.push({ pid: window.pid, name: name.slice(0, 128), title: window.title, icon: null });
      }
      return apps;
    },
    closeApp: async (target) => {
      const windows = parseWmctrl((await exec(inv.listWindows())).stdout).filter((window) => window.pid === target.pid);
      if (windows.length === 0) throw new Error('That app has no open window.');
      for (const window of windows) await exec(inv.closeWindow(window.windowId));
    },
    getBrightness: async () => parseBrightnessctl((await exec(inv.brightnessGet())).stdout),
    setBrightness: async (level) => parseBrightnessctl((await exec(inv.brightnessSet(level))).stdout),
    // Browser tabs are only read on Windows (UI Automation).
    listBrowserTabs: () => Promise.resolve(null),
  };
}
