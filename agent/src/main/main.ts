/**
 * Electron entry point: a tray-resident app that keeps one outbound connection to the server.
 * All logic lives in ../core (AgentService); this file wires it to windows, tray and settings.
 */
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, dialog, powerMonitor, session, shell } from 'electron';
import { AgentService } from '../core/agentService.ts';
import {
  AGENT_VERSION,
  DEFAULT_SERVER_URL,
  IS_PRODUCTION_BUILD,
  normaliseServerUrl,
  resolveDryRun,
} from '../core/buildInfo.ts';
import { describeError } from '../core/executor.ts';
import { consoleSink, createLogger } from '../core/logger.ts';
import { currentPlatform } from '../core/platform/index.ts';
import { createWorkerHasher } from '../core/passcodeWorker.ts';
import { createProcessRunner } from '../core/runner.ts';
import { applyAutoStart, autoStartSupported, HIDDEN_ARG } from './autostart.ts';
import { SafeStorageCredentialStore } from './credentials.ts';
import { ElectronUi } from './electronUi.ts';
import { fileSink } from './fileLog.ts';
import { registerIpc } from './ipc.ts';
import { SettingsStore } from './settings.ts';
import { PasscodeFile } from './passcodeFile.ts';
import { FileStateStore } from './stateFile.ts';
import { AppTray } from './tray.ts';
import { createMainWindow } from './windows.ts';

/** The bundled passcode worker (scripts/build.mjs); absent when run from sources. */
declare const __PCREMOTE_ARGON2_WORKER__: string | undefined;

// Development builds keep their data apart from an installed copy.
if (!IS_PRODUCTION_BUILD) app.setPath('userData', path.join(app.getPath('appData'), 'PC Remote (dev)'));

let mainWindow: BrowserWindow | null = null;
let quitting = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(start, (err: unknown) => {
    console.error(err);
    app.exit(1);
  });
}

async function start(): Promise<void> {
  if (process.platform === 'win32') app.setAppUserModelId('com.pcremote.agent');
  const userData = app.getPath('userData');
  const logFile = path.join(userData, 'logs', 'agent.log');
  const logger = createLogger(
    [consoleSink(), fileSink(logFile)],
    process.env.PCREMOTE_LOG_LEVEL === 'debug' ? 'debug' : 'info',
  );
  process.on('unhandledRejection', (reason) => logger.error(`Unhandled rejection: ${describeError(reason)}`));

  const platform = currentPlatform();
  if (!platform) {
    dialog.showErrorBox('PC Remote', 'This operating system is not supported.');
    app.quit();
    return;
  }

  const { dryRun, note } = resolveDryRun(IS_PRODUCTION_BUILD, process.env);
  logger.info(
    `PC Remote ${AGENT_VERSION} starting (${IS_PRODUCTION_BUILD ? 'production' : 'development'} build, ${
      dryRun ? 'DRY RUN: commands are only logged' : 'LIVE: commands are executed'
    })`,
  );
  if (note) logger.warn(note);

  // Our pages never need camera, microphone, notifications-from-web, etc.
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (navigation) => navigation.preventDefault());
  });

  const settings = new SettingsStore(path.join(userData, 'settings.json'));
  settings.load();
  const envServer = IS_PRODUCTION_BUILD ? undefined : process.env.PCREMOTE_SERVER_URL;
  const serverUrl =
    normaliseServerUrl(settings.get().serverUrl ?? envServer ?? DEFAULT_SERVER_URL) ?? DEFAULT_SERVER_URL;

  const ui = new ElectronUi({ dryRun, logger, getTheme: () => settings.get().theme });
  const service = new AgentService({
    platform,
    agentVersion: AGENT_VERSION,
    dryRun,
    dryRunNote: note,
    serverUrl,
    credentials: new SafeStorageCredentialStore(path.join(userData, 'credentials.bin'), logger),
    ui,
    logger,
    runner: createProcessRunner(),
    stateStore: new FileStateStore(path.join(userData, 'state.json'), logger),
    passcodeStore: new PasscodeFile(userData, logger),
    // argon2id runs in a worker thread: Electron's Node has no working built-in argon2 (BoringSSL),
    // and the pure-JavaScript one would otherwise block this process for about half a second.
    ...(typeof __PCREMOTE_ARGON2_WORKER__ === 'string'
      ? {
          passcodeHasher: createWorkerHasher(__PCREMOTE_ARGON2_WORKER__, {
            onError: (err) => logger.warn(`Passcode worker failed, hashing in-process instead: ${describeError(err)}`),
          }),
        }
      : {}),
    paused: settings.get().paused,
    onPausedChange: (paused) => settings.update({ paused }),
    onPaired: (name) => {
      mainWindow?.webContents.send('agent:paired', name);
      if (!mainWindow?.isVisible()) {
        ui.notify('Paired with your phone', `You can now control ${name || 'this PC'} from your phone.`);
      }
    },
  });

  const showMainWindow = () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      const window = createMainWindow(settings.get().theme);
      mainWindow = window;
      window.on('close', (event) => {
        if (!quitting) {
          event.preventDefault();
          hideMainWindow();
        }
      });
      window.once('ready-to-show', () => window.show());
    } else {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    if (process.platform === 'darwin') void app.dock?.show();
  };

  const hideMainWindow = () => {
    mainWindow?.hide();
    if (process.platform === 'darwin') app.dock?.hide();
    if (!settings.get().trayHintShown && service.snapshot().phase === 'ready') {
      ui.notify('PC Remote is still running', 'It stays in the system tray so your phone can reach this PC.');
      settings.update({ trayHintShown: true });
    }
  };

  const signOutWithConfirmation = async () => {
    const choice = await dialog.showMessageBox({
      type: 'question',
      buttons: ['Log out', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'PC Remote',
      message: 'Log out of PC Remote on this PC?',
      detail: 'This PC will be removed from your phone and cannot be controlled until you sign in again.',
    });
    if (choice.response !== 0) return;
    const { warning } = await service.signOut();
    if (warning) ui.notify('PC Remote', warning);
    showMainWindow();
  };

  /** Asks first, on the PC itself, before the phone may see open browser tabs. */
  const setTabsSharing = async (enabled: boolean): Promise<void> => {
    if (enabled) {
      const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const options = {
        type: 'question' as const,
        buttons: ['Allow', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        title: 'PC Remote',
        message: 'Let your phone see the browser tabs open on this PC?',
        detail:
          'After you unlock with the passcode, your phone can list the titles of the tabs open in Chrome, Edge, Brave and Firefox (read-only; it cannot open, close or change anything). Every time they are viewed, this PC shows a notification, and the tray icon shows an eye while this is on. You can turn it off here at any time.',
      };
      const choice = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
      if (choice.response !== 0) throw new Error('Cancelled.');
    }
    service.setTabsSharing(enabled);
  };

  registerIpc({
    service,
    ui,
    getMainWindow: () => mainWindow,
    hideMainWindow,
    getSettings: () => ({
      autoStart: settings.get().autoStart,
      theme: settings.get().theme,
      autoStartSupported: autoStartSupported(),
      logFile,
    }),
    setTheme: (theme) => {
      settings.update({ theme });
    },
    setAutoStart: (enabled) => {
      settings.update({ autoStart: enabled });
      applyAutoStart(enabled, logger);
    },
    setServerUrl: (url) => {
      const normalised = service.setServerUrl(url);
      settings.update({ serverUrl: normalised });
      return normalised;
    },
    openLogs: () => shell.showItemInFolder(logFile),
    setTabsSharing: (enabled) => setTabsSharing(enabled),
    confirmPasscodeReset: async () => {
      const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const options = {
        type: 'warning' as const,
        buttons: ['Reset passcode', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        title: 'PC Remote',
        message: 'Reset the passcode for this PC?',
        detail:
          'The new passcode replaces the old one right away, and every phone has to unlock again with it. This can only be done here, on the PC itself.',
      };
      const choice = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
      return choice.response === 0;
    },
  });

  const tray = new AppTray({
    open: showMainWindow,
    setPaused: (paused) => service.setPaused(paused),
    setKeepAwake: (enabled) => service.setKeepAwake(enabled),
    setTabsSharing: (enabled) => {
      void setTabsSharing(enabled).catch((err: unknown) => {
        if (!(err instanceof Error && err.message === 'Cancelled.')) ui.notify('PC Remote', describeError(err));
        tray.update();
      });
    },
    cancelShutdown: () => void service.cancelScheduledShutdown(),
    signOut: () => void signOutWithConfirmation(),
    quit: () => {
      quitting = true;
      app.quit();
    },
  });
  const trayRefresh = setInterval(() => tray.update(), 30_000);

  service.subscribe((snapshot) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('agent:state', snapshot);
    tray.update(snapshot);
  });

  app.on('second-instance', showMainWindow);
  app.on('activate', showMainWindow);

  applyAutoStart(settings.get().autoStart, logger);
  await service.init();
  recordStartupActivity(service, settings);
  watchSessionEvents(service, logger);

  const launchedHidden = process.argv.includes(HIDDEN_ARG);
  if (!(launchedHidden && service.snapshot().phase === 'ready')) showMainWindow();
  else if (process.platform === 'darwin') app.dock?.hide();

  // Keep running in the tray when every window is closed.
  app.on('window-all-closed', () => undefined);
  powerMonitor.on('resume', () => {
    logger.info('System resumed; reconnecting');
    service.recordActivity('wake');
    service.reconnectNow();
  });
  app.on('before-quit', () => {
    quitting = true;
  });
  app.on('will-quit', () => {
    clearInterval(trayRefresh);
    tray.destroy();
    void service.dispose();
  });
}

/**
 * Activity timeline: "PC started" (once per boot, at the real boot time) and "Signed in" when
 * PC Remote was started at login.
 */
function recordStartupActivity(service: AgentService, settings: SettingsStore): void {
  const bootAt = Math.round(Date.now() - os.uptime() * 1000);
  const lastBootAt = settings.get().lastBootAt;
  if (lastBootAt === undefined || Math.abs(bootAt - lastBootAt) > 120_000) {
    service.recordActivity('boot', bootAt);
    settings.update({ lastBootAt: bootAt });
  }
  const atLogin =
    process.argv.includes(HIDDEN_ARG) || (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin);
  if (atLogin) service.recordActivity('sign_in');
}

/** Lock/unlock, sleep and the end of the session, for the activity timeline. */
function watchSessionEvents(service: AgentService, logger: ReturnType<typeof createLogger>): void {
  powerMonitor.on('lock-screen', () => service.recordActivity('lock'));
  powerMonitor.on('unlock-screen', () => service.recordActivity('unlock'));
  // The PC is about to stop: write to disk synchronously, the event is sent on the next start.
  powerMonitor.on('suspend', () => service.recordActivity('sleep', Date.now(), { sync: true }));
  powerMonitor.on('shutdown', () => service.recordActivity('session_end', Date.now(), { sync: true })); // macOS, Linux
  if (process.platform === 'win32') {
    // Windows reports the end of the session (sign-out, shutdown, restart) to top-level windows,
    // so keep one invisible window around for it.
    const watcher = new BrowserWindow({
      show: false,
      width: 1,
      height: 1,
      skipTaskbar: true,
      focusable: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    watcher.on('session-end', () => {
      logger.info('The Windows session is ending');
      service.recordActivity('session_end', Date.now(), { sync: true });
    });
  }
}
