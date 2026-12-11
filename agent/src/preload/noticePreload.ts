import { contextBridge, ipcRenderer } from 'electron';
import type { NoticeApi, NoticeInfo } from '../contract.ts';

const api: NoticeApi = {
  getInfo: () => ipcRenderer.invoke('notice:get-info') as Promise<NoticeInfo | null>,
  respond: (proceed) => ipcRenderer.send('notice:respond', proceed === true),
};

contextBridge.exposeInMainWorld('pcRemoteNotice', api);
