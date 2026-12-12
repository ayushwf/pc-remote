import type { SystemStatus } from '@pc-remote/shared';
import { vi } from 'vitest';
import { createExec } from '../src/core/runner.ts';
import { silentLogger } from '../src/core/logger.ts';
import type { AgentUi, ProcessRunner, RunOptions, RunResult } from '../src/core/types.ts';
import { encodePng } from '../src/core/png.ts';

export interface RecordedCall {
  file: string;
  args: string[];
  options: RunOptions | undefined;
}

export type RunHandler = (call: RecordedCall) => RunResult | Promise<RunResult>;

/** A ProcessRunner that records every call instead of spawning anything. */
export function mockRunner(handler: RunHandler = () => ({ stdout: '', stderr: '' })) {
  const calls: RecordedCall[] = [];
  const runner: ProcessRunner = {
    run: vi.fn(async (file: string, args: readonly string[], options?: RunOptions) => {
      const call = { file, args: [...args], options };
      calls.push(call);
      return handler(call);
    }),
  };
  return { runner, calls };
}

/** Exec that really calls the (mock) runner: dry-run OFF, so the exact invocations are visible. */
export function liveExec(runner: ProcessRunner) {
  return createExec({ runner, dryRun: false, logger: silentLogger });
}

export function enoent(file: string): Error {
  return Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' });
}

export function exitError(code: number, stderr = ''): Error {
  return Object.assign(new Error(`Command failed with exit code ${code}`), { code, stderr, stdout: '' });
}

export function fakeUi(overrides: Partial<AgentUi> = {}): AgentUi {
  return {
    confirmPowerAction: vi.fn(async () => true),
    showMessage: vi.fn(async () => undefined),
    captureScreen: vi.fn(async () => ({
      mime: 'image/png' as const,
      width: 1,
      height: 1,
      data: encodePng(1, 1, new Uint8Array([255, 0, 0, 255])),
    })),
    notify: vi.fn(),
    findPc: vi.fn(async () => 'found' as const),
    writeClipboard: vi.fn(async () => undefined),
    setKeepAwake: vi.fn(),
    ...overrides,
  };
}

export const STATUS_STUB: SystemStatus = {
  cpuPercent: 12.5,
  memoryPercent: 40,
  memoryUsedBytes: 4e9,
  memoryTotalBytes: 1e10,
  uptimeSeconds: 3600,
  battery: null,
  hostname: 'test-pc',
  platform: 'win32',
  osName: 'Windows 11 Pro',
  osVersion: '10.0.26100',
  arch: 'x64',
  cpuModel: 'Test CPU',
  cpuCores: 8,
  disks: [{ mount: 'C:\\', totalBytes: 5e11, freeBytes: 2e11 }],
  agentVersion: '1.0.0-test',
  dryRun: true,
};

export function decodePowerShell(encoded: string): string {
  return Buffer.from(encoded, 'base64').toString('utf16le');
}
