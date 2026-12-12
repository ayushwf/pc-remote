import type { AppInfo, BatteryInfo, BrowserWindow, Feature, NowPlaying } from '@pc-remote/shared';
import type { Invocation, MediaAction, ProcessRunner, RunResult, VolumeOp, VolumeState } from '../types.ts';

/** Runs one invocation. Supplied by the executor (applies dry-run to side effects). */
export type Exec = (invocation: Invocation) => Promise<RunResult>;

/** Starts a long-running read-only helper (see ProcessRunner.spawnLines). */
export type SpawnLines = NonNullable<ProcessRunner['spawnLines']>;

/** A process with a visible window that may be asked to close. */
export interface AppTarget {
  pid: number;
  name: string;
}

/** OS-specific implementation of every hard-coded action. */
export interface PlatformDriver {
  shutdown(): Promise<void>;
  restart(): Promise<void>;
  logOff(): Promise<void>;
  sleep(): Promise<void>;
  lock(): Promise<void>;
  /** Best-effort abort of an OS-level scheduled shutdown (no-op where unsupported). */
  abortOsShutdown(): Promise<void>;
  /** Applies the change and returns the resulting state when it can be determined. */
  volume(op: VolumeOp): Promise<VolumeState | null>;
  openUrl(url: string): Promise<void>;
  battery(): Promise<BatteryInfo | null>;

  // ----- v2 ------------------------------------------------------------------------------
  /** Which v2 OS features work on this machine. Probes are read-only. */
  probeFeatures(): Promise<Feature[]>;
  mediaControl(action: MediaAction): Promise<void>;
  /** Starts watching "now playing"; returns a stop function, or null where unsupported. */
  watchMedia(spawn: SpawnLines | undefined, onChange: (nowPlaying: NowPlaying | null) => void): (() => void) | null;
  /** Apps with a visible window (read-only). */
  listApps(): Promise<AppInfo[]>;
  /** Asks the app to close its window, like clicking X (it may ask to save first). */
  closeApp(target: AppTarget): Promise<void>;
  /** Current screen brightness in percent, or null if it cannot be controlled. */
  getBrightness(): Promise<number | null>;
  setBrightness(level: number): Promise<number | null>;
  /** Open browser tabs (read-only, best effort); null when this OS is not supported. */
  listBrowserTabs(): Promise<BrowserTabs | null>;
}

/** Open browser tabs, grouped by window. */
export interface BrowserTabs {
  method: 'uia' | 'titles';
  windows: BrowserWindow[];
  count: number;
}

/** Turns a Windows AppUserModelID or process name into something readable ("Spotify"). */
export function prettyAppName(id: string): string {
  let name = id.split('!')[0] ?? id;
  name = name.replace(/\.exe$/i, '');
  const parts = name.split(/[._]/).filter((part) => part.length > 1 && !/^[0-9a-z]{13}$/.test(part));
  const known: Record<string, string> = { msedge: 'Microsoft Edge', chrome: 'Chrome', zunemusic: 'Media Player', firefox: 'Firefox' };
  const last = (parts.at(-1) ?? name).toLowerCase();
  if (known[last]) return known[last];
  const pick = parts.at(-1) ?? name;
  // Some apps (e.g. Firefox) register under a hash-like id.
  if (/^[0-9A-F]{12,}$/i.test(pick)) return 'Media';
  return pick.charAt(0).toUpperCase() + pick.slice(1);
}

/** System and critical processes that must never be closed remotely (lower-case names). */
export const PROTECTED_PROCESSES: ReadonlySet<string> = new Set([
  // Windows
  'system', 'idle', 'smss', 'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'svchost', 'dwm', 'explorer',
  'fontdrvhost', 'sihost', 'ctfmon', 'taskhostw', 'runtimebroker', 'shellexperiencehost', 'startmenuexperiencehost',
  'searchhost', 'searchapp', 'textinputhost', 'lockapp', 'securityhealthsystray', 'msmpeng', 'taskmgr', 'conhost',
  'applicationframehost', 'systemsettings', 'logonui', 'userinit', 'audiodg', 'spoolsv',
  // Shared runtimes that host other apps' windows (closing them breaks the host app)
  'msedgewebview2', 'webviewhost',
  // macOS
  'finder', 'dock', 'systemuiserver', 'loginwindow', 'controlcenter', 'notificationcenter', 'windowserver', 'spotlight',
  // Linux desktops
  'gnome-shell', 'plasmashell', 'kwin_x11', 'kwin_wayland', 'xfdesktop', 'xfce4-panel', 'xorg', 'xwayland', 'cinnamon',
  'mate-panel', 'lxpanel', 'pcmanfm', 'nautilus-desktop',
  // PC Remote itself
  'pc remote', 'electron',
]);

export function isProtectedProcess(name: string): boolean {
  return PROTECTED_PROCESSES.has(name.trim().toLowerCase().replace(/\.exe$/, ''));
}

export function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
}

/**
 * Tries each invocation in order, moving on only when the program is not installed (ENOENT).
 * Used on Linux where the available tools differ between desktops/distributions.
 */
export async function firstAvailable(exec: Exec, candidates: Invocation[], what: string): Promise<RunResult> {
  for (const candidate of candidates) {
    try {
      return await exec(candidate);
    } catch (err) {
      if (isNotFound(err)) continue;
      throw err;
    }
  }
  throw new Error(`No supported tool found to ${what} on this system`);
}

export function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}
