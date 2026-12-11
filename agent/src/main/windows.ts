import { BrowserWindow } from 'electron';
import { IS_PRODUCTION_BUILD } from '../core/buildInfo.ts';
import { paths } from './paths.ts';

/** Our windows only ever show bundled local pages: no navigation, pop-ups or webviews. */
export function hardenWindow(window: BrowserWindow): void {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-redirect', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
}

export function createMainWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 440,
    height: 740,
    minWidth: 380,
    minHeight: 560,
    show: false,
    title: 'PC Remote',
    backgroundColor: '#0f172a',
    autoHideMenuBar: true,
    icon: paths.appIcon,
    webPreferences: {
      preload: paths.mainPreload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: !IS_PRODUCTION_BUILD,
    },
  });
  hardenWindow(window);
  window.removeMenu();
  void window.loadFile(paths.mainHtml);
  return window;
}
