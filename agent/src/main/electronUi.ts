/** AgentUi implemented with Electron windows, notifications and desktopCapturer. */
import { SCREENSHOT_MAX_BYTES } from '@pc-remote/shared';
import { BrowserWindow, clipboard, desktopCapturer, Notification, powerSaveBlocker, screen } from 'electron';
import type { FindInfo, MessageInfo, NoticeInfo } from '../contract.ts';
import type { AgentUi, Logger, PowerAction, ScreenCapture } from '../core/types.ts';
import { paths } from './paths.ts';
import { hardenWindow, WINDOW_BACKGROUND } from './windows.ts';

const MAX_MESSAGE_WINDOWS = 5;
const MAX_CAPTURE_WIDTH = 1920;

interface NoticeEntry {
  info: NoticeInfo;
  respond: (proceed: boolean) => void;
}

interface FindEntry {
  info: FindInfo;
  found: () => void;
}

export class ElectronUi implements AgentUi {
  private readonly notices = new Map<number, NoticeEntry>();
  private readonly messages = new Map<number, { info: MessageInfo; window: BrowserWindow }>();
  private readonly finds = new Map<number, FindEntry>();
  private keepAwakeBlocker: number | null = null;

  constructor(
    private readonly options: { dryRun: boolean; logger: Logger; getTheme?: () => 'dark' | 'light' },
  ) {}

  private theme(): 'dark' | 'light' {
    return this.options.getTheme?.() ?? 'dark';
  }

  // ----- lookups used by the IPC layer ---------------------------------------

  noticeFor(webContentsId: number): NoticeEntry | undefined {
    return this.notices.get(webContentsId);
  }

  messageFor(webContentsId: number): { info: MessageInfo; window: BrowserWindow } | undefined {
    return this.messages.get(webContentsId);
  }

  findFor(webContentsId: number): FindEntry | undefined {
    return this.finds.get(webContentsId);
  }

  // ----- AgentUi ---------------------------------------------------------------

  confirmPowerAction(action: PowerAction, seconds: number, signal: AbortSignal): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (signal.aborted) {
        resolve(false);
        return;
      }
      const window = new BrowserWindow({
        width: 460,
        height: 270,
        show: false,
        frame: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        alwaysOnTop: true,
        center: true,
        title: 'PC Remote',
        backgroundColor: WINDOW_BACKGROUND[this.theme()],
        webPreferences: {
          preload: paths.noticePreload,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          spellcheck: false,
        },
      });
      hardenWindow(window);
      window.setAlwaysOnTop(true, 'screen-saver');
      const id = window.webContents.id;
      let done = false;
      const finish = (proceed: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.notices.delete(id);
        if (!window.isDestroyed()) window.destroy();
        resolve(proceed);
      };
      // The phone user already confirmed; without a cancel the action proceeds when the time is up.
      const timer = setTimeout(() => finish(true), seconds * 1000);
      const onAbort = () => finish(false);
      signal.addEventListener('abort', onAbort, { once: true });
      this.notices.set(id, {
        info: { action, seconds, deadline: Date.now() + seconds * 1000, dryRun: this.options.dryRun, theme: this.theme() },
        respond: finish,
      });
      window.on('closed', () => finish(false));
      window.once('ready-to-show', () => {
        window.show();
        window.focus();
      });
      void window.loadFile(paths.noticeHtml);
    });
  }

  showMessage(text: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.messages.size >= MAX_MESSAGE_WINDOWS) {
        const oldest = this.messages.values().next().value;
        if (oldest && !oldest.window.isDestroyed()) oldest.window.destroy();
      }
      const window = new BrowserWindow({
        width: 440,
        height: 300,
        show: false,
        resizable: true,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        alwaysOnTop: true,
        center: true,
        title: 'Message from your phone',
        backgroundColor: WINDOW_BACKGROUND[this.theme()],
        autoHideMenuBar: true,
        webPreferences: {
          preload: paths.messagePreload,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          spellcheck: false,
        },
      });
      hardenWindow(window);
      window.removeMenu();
      const id = window.webContents.id;
      this.messages.set(id, { info: { text, receivedAt: Date.now(), theme: this.theme() }, window });
      window.on('closed', () => this.messages.delete(id));
      window.once('ready-to-show', () => {
        window.show();
        resolve();
      });
      window.loadFile(paths.messageHtml).catch((err: unknown) => {
        this.messages.delete(id);
        if (!window.isDestroyed()) window.destroy();
        reject(err instanceof Error ? err : new Error('Could not show the message'));
      });
    });
  }

  async captureScreen(): Promise<ScreenCapture> {
    const display = screen.getPrimaryDisplay();
    let width = Math.round(display.size.width * display.scaleFactor);
    let height = Math.round(display.size.height * display.scaleFactor);
    if (width > MAX_CAPTURE_WIDTH) {
      height = Math.round((height * MAX_CAPTURE_WIDTH) / width);
      width = MAX_CAPTURE_WIDTH;
    }
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height } });
    const source = sources.find((s) => s.display_id === String(display.id)) ?? sources[0];
    if (!source || source.thumbnail.isEmpty()) {
      throw new Error(
        process.platform === 'darwin'
          ? 'Screen capture is blocked. Allow PC Remote under System Settings → Privacy & Security → Screen Recording.'
          : 'Could not capture the screen.',
      );
    }
    let quality = 80;
    let data = source.thumbnail.toJPEG(quality);
    while (data.length > SCREENSHOT_MAX_BYTES && quality > 20) {
      quality -= 20;
      data = source.thumbnail.toJPEG(quality);
    }
    const size = source.thumbnail.getSize();
    return { mime: 'image/jpeg', width: size.width, height: size.height, data };
  }

  findPc(seconds: number, signal: AbortSignal): Promise<'found' | 'timeout'> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve('timeout');
        return;
      }
      const window = new BrowserWindow({
        width: 460,
        height: 400,
        show: false,
        frame: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        alwaysOnTop: true,
        center: true,
        title: 'Find my PC',
        backgroundColor: WINDOW_BACKGROUND[this.theme()],
        webPreferences: {
          preload: paths.findPreload,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          spellcheck: false,
          // The alert must play without anyone clicking first: that is the whole point.
          autoplayPolicy: 'no-user-gesture-required',
        },
      });
      hardenWindow(window);
      window.setAlwaysOnTop(true, 'screen-saver');
      const id = window.webContents.id;
      let done = false;
      const finish = (outcome: 'found' | 'timeout') => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.finds.delete(id);
        if (!window.isDestroyed()) window.destroy();
        resolve(outcome);
      };
      const timer = setTimeout(() => finish('timeout'), seconds * 1000 + 600);
      const onAbort = () => finish('timeout');
      signal.addEventListener('abort', onAbort, { once: true });
      this.finds.set(id, {
        info: { seconds, deadline: Date.now() + seconds * 1000, dryRun: this.options.dryRun, theme: this.theme() },
        found: () => finish('found'),
      });
      window.on('closed', () => finish('timeout'));
      window.once('ready-to-show', () => {
        window.show();
        window.focus();
        window.flashFrame(true);
      });
      void window.loadFile(paths.findHtml);
    });
  }

  async writeClipboard(text: string): Promise<void> {
    await clipboard.writeText(text);
  }

  /** Keeps the system awake (the screen may still turn off). */
  setKeepAwake(enabled: boolean): void {
    if (enabled && this.keepAwakeBlocker === null) {
      this.keepAwakeBlocker = powerSaveBlocker.start('prevent-app-suspension');
    } else if (!enabled && this.keepAwakeBlocker !== null) {
      powerSaveBlocker.stop(this.keepAwakeBlocker);
      this.keepAwakeBlocker = null;
    }
  }

  notify(title: string, body: string): void {
    try {
      if (Notification.isSupported()) new Notification({ title, body }).show();
    } catch (err) {
      this.options.logger.debug(`Notification failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
