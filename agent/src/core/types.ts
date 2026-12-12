/** Contracts between the agent's pure-Node core and its host (Electron app or test harness). */
import type { PowerAction } from '../contract.ts';

export type { PowerAction } from '../contract.ts';

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface RunOptions {
  /** Extra environment variables (used to pass user-supplied values without any string interpolation). */
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface RunResult {
  stdout: string;
  stderr: string;
}

/** A long-running helper process (e.g. the media watcher). */
export interface LineProcess {
  stop(): void;
}

/**
 * Spawns a program with an argument ARRAY (never through a shell).
 * The production implementation wraps child_process.execFile; tests inject a mock.
 */
export interface ProcessRunner {
  run(file: string, args: readonly string[], options?: RunOptions): Promise<RunResult>;
  /**
   * Starts a long-running, READ-ONLY helper and reports each line it prints. Optional: without
   * it there is simply no live "now playing" information.
   */
  spawnLines?(
    file: string,
    args: readonly string[],
    options: { env?: Record<string, string> },
    onLine: (line: string) => void,
    onExit: (code: number | null) => void,
  ): LineProcess;
}

/** A fully specified program invocation produced by a platform mapper. */
export interface Invocation {
  file: string;
  args: string[];
  env?: Record<string, string>;
  /**
   * true  = changes the machine's state (power, volume, opens apps...): skipped in dry-run.
   * false = read-only probe (battery level, current volume): always allowed.
   */
  sideEffect: boolean;
}

export interface ScreenCapture {
  mime: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  data: Buffer;
}

/** Everything that needs the desktop UI. Implemented with Electron windows in the real app. */
export interface AgentUi {
  /**
   * Shows the on-screen notice with a countdown and a Cancel button.
   * Resolves true to proceed, false if cancelled. Must resolve false promptly when `signal` aborts.
   */
  confirmPowerAction(action: PowerAction, seconds: number, signal: AbortSignal): Promise<boolean>;
  showMessage(text: string): Promise<void>;
  captureScreen(): Promise<ScreenCapture>;
  notify(title: string, body: string): void;
  // v2 (optional: a host without them simply does not offer the feature)
  /** Plays a loud alert with a "Found it" button. Resolves when found or after `seconds`. */
  findPc?(seconds: number, signal: AbortSignal): Promise<'found' | 'timeout'>;
  writeClipboard?(text: string): Promise<void>;
  /** Stops (true) or allows (false) the system from sleeping. */
  setKeepAwake?(enabled: boolean): void;
}

export type MediaAction = 'play_pause' | 'next' | 'previous';

export type BrightnessOp = { kind: 'up'; step: number } | { kind: 'down'; step: number } | { kind: 'set'; level: number };

export interface VolumeState {
  level: number;
  muted: boolean;
}

export type VolumeOp =
  /** Read-only: reports the current level and mute state (used by Find my PC). */
  | { kind: 'get' }
  | { kind: 'up'; step: number }
  | { kind: 'down'; step: number }
  | { kind: 'set'; level: number }
  | { kind: 'mute'; mode: 'toggle' | 'mute' | 'unmute' };
