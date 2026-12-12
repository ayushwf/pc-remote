/**
 * IPC between the windows and the main process. Every channel checks which window is calling
 * and validates its payload; the renderer never gets Node.js or Electron access itself.
 */
import { isSafeHttpUrl } from '@pc-remote/shared';
import { type BrowserWindow, ipcMain, type IpcMainInvokeEvent, shell } from 'electron';
import { toDataURL } from 'qrcode';
import { z } from 'zod';
import type { IpcResult, PairingInfo, UiSettings } from '../contract.ts';
import type { AgentService } from '../core/agentService.ts';
import { describeError } from '../core/executor.ts';
import type { ElectronUi } from './electronUi.ts';

export interface IpcDeps {
  service: AgentService;
  ui: ElectronUi;
  getMainWindow: () => BrowserWindow | null;
  hideMainWindow: () => void;
  getSettings: () => UiSettings;
  setAutoStart: (enabled: boolean) => void;
  setTheme: (theme: 'dark' | 'light') => void;
  setServerUrl: (url: string) => string;
  openLogs: () => void;
  /** Native confirmation before "Forgot passcode" replaces the passcode. */
  confirmPasscodeReset: () => Promise<boolean>;
  /** Switches browser tabs sharing (asks for confirmation before switching it on). */
  setTabsSharing: (enabled: boolean) => Promise<void>;
}

const none = z.undefined();
const text = (max: number) => z.string().max(max);
const authSchema = z.object({
  mode: z.enum(['login', 'signup']),
  email: text(320),
  password: text(1024),
  confirmPassword: text(1024).optional(),
});

export function qrDataUrl(value: string): Promise<string> {
  return toDataURL(value, {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 280,
    color: { dark: '#0b0f1fff', light: '#ffffffff' },
  });
}

export function registerIpc(deps: IpcDeps): void {
  const { service } = deps;

  const fromMainWindow = (event: IpcMainInvokeEvent): boolean => {
    const window = deps.getMainWindow();
    return window !== null && !window.isDestroyed() && event.sender === window.webContents;
  };

  function handle<S extends z.ZodType, T>(channel: string, schema: S, fn: (input: z.output<S>) => Promise<T> | T): void {
    ipcMain.handle(channel, async (event, payload: unknown): Promise<IpcResult<T>> => {
      if (!fromMainWindow(event)) return { ok: false, error: 'Forbidden' };
      const parsed = schema.safeParse(payload);
      if (!parsed.success) return { ok: false, error: 'Invalid request' };
      try {
        return { ok: true, data: await fn(parsed.data) };
      } catch (err) {
        return { ok: false, error: describeError(err) };
      }
    });
  }

  ipcMain.handle('agent:get-state', (event) => {
    if (!fromMainWindow(event)) throw new Error('Forbidden');
    return service.snapshot();
  });
  ipcMain.handle('agent:get-settings', (event) => {
    if (!fromMainWindow(event)) throw new Error('Forbidden');
    return deps.getSettings();
  });

  handle('agent:authenticate', authSchema, async (input) => {
    await service.authenticate(input);
    return null;
  });
  handle('agent:cancel-authentication', none, async () => {
    await service.cancelAuthentication();
    return null;
  });
  handle('agent:register', text(200), async (name) => {
    await service.register(name);
    return null;
  });
  handle('agent:create-pairing-code', none, async (): Promise<PairingInfo> => {
    const code = await service.createPairingCode();
    return { ...code, qrDataUrl: await qrDataUrl(code.pairUrl) };
  });
  handle('agent:rename', text(200), async (name) => {
    await service.rename(name);
    return null;
  });
  handle('agent:set-paused', z.boolean(), (paused) => {
    service.setPaused(paused);
    return null;
  });
  handle('agent:set-keep-awake', z.boolean(), (enabled) => {
    service.setKeepAwake(enabled);
    return null;
  });
  // Passcode: only this PC's own window can set or reset it (never the phone or the server).
  const passcodeInput = z.string().max(16);
  handle('agent:set-passcode', z.object({ passcode: passcodeInput, current: passcodeInput.optional() }), async (input) => {
    await service.setPasscode(input.passcode, input.current);
    return null;
  });
  handle('agent:reset-passcode', passcodeInput, async (passcode) => {
    if (!(await deps.confirmPasscodeReset())) throw new Error('Cancelled.');
    await service.resetPasscode(passcode);
    return null;
  });
  // Browser tabs: only this PC's own window (or tray) can switch it on, after a confirmation.
  handle('agent:set-tabs-sharing', z.boolean(), async (enabled) => {
    await deps.setTabsSharing(enabled);
    return null;
  });
  handle('agent:set-auto-start', z.boolean(), (enabled) => {
    deps.setAutoStart(enabled);
    return null;
  });
  handle('agent:set-theme', z.enum(['dark', 'light']), (theme) => {
    deps.setTheme(theme);
    return null;
  });
  handle('agent:set-server-url', text(2048), (url) => deps.setServerUrl(url));
  handle('agent:sign-out', none, () => service.signOut());
  handle('agent:cancel-shutdown', none, async () => {
    await service.cancelScheduledShutdown();
    return null;
  });
  handle('agent:open-web-app', none, async () => {
    const url = service.snapshot().webUrl;
    if (!url || !isSafeHttpUrl(url)) throw new Error('The phone app address is not known yet.');
    await shell.openExternal(url);
    return null;
  });
  handle('agent:open-logs', none, () => {
    deps.openLogs();
    return null;
  });
  handle('agent:hide-window', none, () => {
    deps.hideMainWindow();
    return null;
  });
  handle('agent:clear-notice', none, () => {
    service.clearNotice();
    return null;
  });

  // ----- 10-second power notice window ----------------------------------------
  ipcMain.handle('notice:get-info', (event) => deps.ui.noticeFor(event.sender.id)?.info ?? null);
  ipcMain.on('notice:respond', (event, proceed: unknown) => {
    const notice = deps.ui.noticeFor(event.sender.id);
    if (notice && typeof proceed === 'boolean') notice.respond(proceed);
  });

  // ----- Find my PC window --------------------------------------------------------
  ipcMain.handle('find:get-info', (event) => deps.ui.findFor(event.sender.id)?.info ?? null);
  ipcMain.on('find:found', (event) => deps.ui.findFor(event.sender.id)?.found());

  // ----- message window ---------------------------------------------------------
  ipcMain.handle('message:get-info', (event) => deps.ui.messageFor(event.sender.id)?.info ?? null);
  ipcMain.on('message:close', (event) => {
    const message = deps.ui.messageFor(event.sender.id);
    if (message && !message.window.isDestroyed()) message.window.close();
  });
}
