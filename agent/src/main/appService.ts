/**
 * The PC app's AgentService, wired to its real stores in the user-data folder (device token and
 * passcode file encrypted with the OS key store) and to the argon2id worker thread.
 *
 * main.ts builds the app's service here, and so does the browser-unlock test
 * (test/electron/unlockPc.ts), so that test runs exactly the code path the installed app runs.
 */
import path from 'node:path';
import type { Platform } from '@pc-remote/shared';
import { AgentService } from '../core/agentService.ts';
import { AGENT_VERSION } from '../core/buildInfo.ts';
import { describeError } from '../core/executor.ts';
import { createWorkerHasher } from '../core/passcodeWorker.ts';
import type { AgentUi, Logger, ProcessRunner } from '../core/types.ts';
import { SafeStorageCredentialStore } from './credentials.ts';
import { PasscodeFile } from './passcodeFile.ts';
import { FileStateStore } from './stateFile.ts';

export interface AppServiceOptions {
  userData: string;
  platform: Platform;
  dryRun: boolean;
  dryRunNote: string | null;
  serverUrl: string;
  ui: AgentUi;
  logger: Logger;
  runner: ProcessRunner;
  /** The bundled argon2id worker (scripts/build.mjs); undefined: hash in-process. */
  argon2Worker: string | undefined;
  paused: boolean;
  onPausedChange?: (paused: boolean) => void;
  onPaired?: (name: string) => void;
}

export function createAppService(options: AppServiceOptions): AgentService {
  const { userData, logger } = options;
  return new AgentService({
    platform: options.platform,
    agentVersion: AGENT_VERSION,
    dryRun: options.dryRun,
    dryRunNote: options.dryRunNote,
    serverUrl: options.serverUrl,
    credentials: new SafeStorageCredentialStore(path.join(userData, 'credentials.bin'), logger),
    ui: options.ui,
    logger,
    runner: options.runner,
    stateStore: new FileStateStore(path.join(userData, 'state.json'), logger),
    passcodeStore: new PasscodeFile(userData, logger),
    // argon2id runs in a worker thread: Electron's Node has no working built-in argon2 (BoringSSL),
    // and the pure-JavaScript one would otherwise block this process for about half a second.
    ...(options.argon2Worker
      ? {
          passcodeHasher: createWorkerHasher(options.argon2Worker, {
            onError: (err) => logger.warn(`Passcode worker failed, hashing in-process instead: ${describeError(err)}`),
          }),
        }
      : {}),
    paused: options.paused,
    ...(options.onPausedChange ? { onPausedChange: options.onPausedChange } : {}),
    ...(options.onPaired ? { onPaired: options.onPaired } : {}),
  });
}
