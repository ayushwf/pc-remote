import os from 'node:os';
import type { Platform } from '@pc-remote/shared';
import { createDarwinDriver } from './darwin.ts';
import type { Exec, PlatformDriver } from './driver.ts';
import { createLinuxDriver, type LinuxEnvironment } from './linux.ts';
import { createWindowsDriver, type WindowsPaths, windowsPaths } from './windows.ts';

export type { Exec, PlatformDriver } from './driver.ts';

/** The current OS if it is one PC Remote supports. */
export function currentPlatform(): Platform | null {
  const platform = process.platform;
  return platform === 'win32' || platform === 'darwin' || platform === 'linux' ? platform : null;
}

export function defaultLinuxEnvironment(env: NodeJS.ProcessEnv = process.env): LinuxEnvironment {
  let username = env.USER ?? env.LOGNAME ?? '';
  try {
    username = os.userInfo().username;
  } catch {
    // keep the environment value
  }
  return { sessionId: env.XDG_SESSION_ID, username };
}

export interface DriverOptions {
  windowsPaths?: WindowsPaths;
  linuxEnv?: LinuxEnvironment;
}

export function createDriver(platform: Platform, exec: Exec, options: DriverOptions = {}): PlatformDriver {
  switch (platform) {
    case 'win32':
      return createWindowsDriver(exec, options.windowsPaths ?? windowsPaths());
    case 'darwin':
      return createDarwinDriver(exec);
    case 'linux':
      return createLinuxDriver(exec, options.linuxEnv ?? defaultLinuxEnvironment());
  }
}
