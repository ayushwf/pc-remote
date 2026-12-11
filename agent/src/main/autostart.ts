/** Start-at-login. Only applied to installed builds, never to a development checkout. */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { desktopExecQuote } from '../core/desktopEntry.ts';
import type { Logger } from '../core/types.ts';

export const HIDDEN_ARG = '--hidden';

export function autoStartSupported(): boolean {
  return app.isPackaged;
}

function linuxAutostartFile(): string {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, 'autostart', 'pc-remote.desktop');
}

export function applyAutoStart(enabled: boolean, logger: Logger): void {
  if (!autoStartSupported()) {
    logger.info('Auto-start is only configured for installed builds (skipped in development)');
    return;
  }
  try {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      app.setLoginItemSettings({ openAtLogin: enabled, args: [HIDDEN_ARG] });
      return;
    }
    const file = linuxAutostartFile();
    if (!enabled) {
      rmSync(file, { force: true });
      return;
    }
    // AppImage: point at the .AppImage file itself, not the temporary mount.
    const executable = process.env.APPIMAGE || process.execPath;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=PC Remote',
        'Comment=Control this PC from your phone',
        `Exec=${desktopExecQuote(executable)} ${HIDDEN_ARG}`,
        'X-GNOME-Autostart-enabled=true',
        'Terminal=false',
        '',
      ].join('\n'),
      'utf8',
    );
  } catch (err) {
    logger.error(`Could not update the start-at-login setting: ${err instanceof Error ? err.message : String(err)}`);
  }
}
