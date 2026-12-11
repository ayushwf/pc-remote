import type { BatteryInfo } from '@pc-remote/shared';
import type { Invocation, RunResult, VolumeOp, VolumeState } from '../types.ts';

/** Runs one invocation. Supplied by the executor (applies dry-run to side effects). */
export type Exec = (invocation: Invocation) => Promise<RunResult>;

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
