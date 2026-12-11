/**
 * Electron entry point: a tray-resident app that keeps one outbound connection to the server.
 * All logic lives in ../core (AgentService); this file wires it to windows, tray and settings.
 */
import path from 'node:path';
import { app, type BrowserWindow, dialog, powerMonitor, session, shell } from 'electron';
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
import { createProcessRunner } from '../core/runner.ts';
import { applyAutoStart, autoStartSupported, HIDDEN_ARG } from './autostart.ts';
import { SafeStorageCredentialStore } from './credentials.ts';
import { ElectronUi } from './electronUi.ts';
import { fileSink } from './fileLog.ts';
import { registerIpc } from './ipc.ts';
import { SettingsStore } from './settings.ts';
import { AppTray } from './tray.ts';
import { createMainWindow } from './windows.ts';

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
  });

  const tray = new AppTray({
    open: showMainWindow,
    setPaused: (paused) => service.setPaused(paused),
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

  const launchedHidden = process.argv.includes(HIDDEN_ARG);
  if (!(launchedHidden && service.snapshot().phase === 'ready')) showMainWindow();
  else if (process.platform === 'darwin') app.dock?.hide();

  // Keep running in the tray when every window is closed.
  app.on('window-all-closed', () => undefined);
  powerMonitor.on('resume', () => {
    logger.info('System resumed; reconnecting');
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
