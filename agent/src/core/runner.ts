/**
 * Process execution. Everything goes through execFile with an argument array and
 * `shell: false`, so no value can ever be interpreted by a shell.
 */
import { execFile } from 'node:child_process';
import type { Exec } from './platform/driver.ts';
import type { Invocation, Logger, ProcessRunner, RunResult } from './types.ts';

export const DEFAULT_TIMEOUT_MS = 30_000;

export function createProcessRunner(baseEnv: NodeJS.ProcessEnv = process.env): ProcessRunner {
  return {
    run(file, args, options = {}) {
      return new Promise<RunResult>((resolve, reject) => {
        execFile(
          file,
          [...args],
          {
            env: options.env ? { ...baseEnv, ...options.env } : baseEnv,
            timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
            shell: false,
            encoding: 'utf8',
          },
          (error, stdout, stderr) => {
            if (error) {
              // Keep code/killed/signal for describeError(), plus the output for diagnostics.
              const failure: Error = Object.assign(error, { stdout, stderr });
              reject(failure);
              return;
            }
            resolve({ stdout, stderr });
          },
        );
      });
    },
  };
}

/** Human-readable form of an invocation for logs (long encoded arguments are shortened). */
export function describeInvocation(invocation: Invocation): string {
  const args = invocation.args.map((arg) => (arg.length > 80 ? `${arg.slice(0, 24)}…(${arg.length} chars)` : arg));
  const env = invocation.env
    ? ` [env: ${Object.entries(invocation.env)
        .map(([key, value]) => `${key}=${value}`)
        .join(', ')}]`
    : '';
  return [invocation.file, ...args].join(' ') + env;
}

export interface ExecOptions {
  runner: ProcessRunner;
  dryRun: boolean;
  logger: Logger;
  /** Called with a description of every side effect that dry-run mode skipped. */
  onDryRun?: (description: string) => void;
  timeoutMs?: number;
}

/**
 * The single choke point between platform drivers and the OS.
 * SAFETY: in dry-run mode no side-effecting invocation is ever spawned; it is only logged.
 * Read-only probes (battery level) still run.
 */
export function createExec(options: ExecOptions): Exec {
  return async (invocation) => {
    if (invocation.sideEffect && options.dryRun) {
      const description = describeInvocation(invocation);
      options.logger.info(`[DRY RUN] would run: ${description}`);
      options.onDryRun?.(description);
      return { stdout: '', stderr: '' };
    }
    return options.runner.run(invocation.file, invocation.args, {
      ...(invocation.env ? { env: invocation.env } : {}),
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
  };
}
