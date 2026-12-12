import { contextBridge, ipcRenderer } from 'electron';
import type { FindApi, FindInfo } from '../contract.ts';

const api: FindApi = {
  getInfo: () => ipcRenderer.invoke('find:get-info') as Promise<FindInfo | null>,
  found: () => ipcRenderer.send('find:found'),
};

contextBridge.exposeInMainWorld('pcRemoteFind', api);
