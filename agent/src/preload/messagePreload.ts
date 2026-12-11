import { contextBridge, ipcRenderer } from 'electron';
import type { MessageApi, MessageInfo } from '../contract.ts';

const api: MessageApi = {
  getInfo: () => ipcRenderer.invoke('message:get-info') as Promise<MessageInfo | null>,
  close: () => ipcRenderer.send('message:close'),
};

contextBridge.exposeInMainWorld('pcRemoteMessage', api);
