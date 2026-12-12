/** Exposes a narrow, typed API to the main window. No Node.js or Electron objects leak through. */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { AgentSnapshot, IpcResult, PairingInfo, PcRemoteApi, UiSettings } from '../contract.ts';

const invoke = <T>(channel: string, payload?: unknown): Promise<T> =>
  (payload === undefined ? ipcRenderer.invoke(channel) : ipcRenderer.invoke(channel, payload)) as Promise<T>;

const api: PcRemoteApi = {
  getState: () => invoke<AgentSnapshot>('agent:get-state'),
  getSettings: () => invoke<UiSettings>('agent:get-settings'),
  authenticate: (request) => invoke<IpcResult>('agent:authenticate', request),
  cancelAuthentication: () => invoke<IpcResult>('agent:cancel-authentication'),
  register: (name) => invoke<IpcResult>('agent:register', name),
  createPairingCode: () => invoke<IpcResult<PairingInfo>>('agent:create-pairing-code'),
  rename: (name) => invoke<IpcResult>('agent:rename', name),
  setPaused: (paused) => invoke<IpcResult>('agent:set-paused', paused),
  setKeepAwake: (enabled) => invoke<IpcResult>('agent:set-keep-awake', enabled),
  setPasscode: (passcode, current) => invoke<IpcResult>('agent:set-passcode', { passcode, current }),
  resetPasscode: (passcode) => invoke<IpcResult>('agent:reset-passcode', passcode),
  setTabsSharing: (enabled) => invoke<IpcResult>('agent:set-tabs-sharing', enabled),
  setAutoStart: (enabled) => invoke<IpcResult>('agent:set-auto-start', enabled),
  setTheme: (theme) => invoke<IpcResult>('agent:set-theme', theme),
  setServerUrl: (url) => invoke<IpcResult<string>>('agent:set-server-url', url),
  signOut: () => invoke<IpcResult<{ warning: string | null }>>('agent:sign-out'),
  cancelShutdown: () => invoke<IpcResult>('agent:cancel-shutdown'),
  openWebApp: () => invoke<IpcResult>('agent:open-web-app'),
  openLogs: () => invoke<IpcResult>('agent:open-logs'),
  hideWindow: () => invoke<IpcResult>('agent:hide-window'),
  clearNotice: () => invoke<IpcResult>('agent:clear-notice'),
  onState: (listener) => {
    const handler = (_event: IpcRendererEvent, snapshot: AgentSnapshot) => listener(snapshot);
    ipcRenderer.on('agent:state', handler);
    return () => ipcRenderer.removeListener('agent:state', handler);
  },
  onPaired: (listener) => {
    const handler = (_event: IpcRendererEvent, name: string) => listener(name);
    ipcRenderer.on('agent:paired', handler);
    return () => ipcRenderer.removeListener('agent:paired', handler);
  },
};

contextBridge.exposeInMainWorld('pcRemote', api);
