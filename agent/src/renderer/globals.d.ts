import type { FindApi, MessageApi, NoticeApi, PcRemoteApi } from '../contract.ts';

declare global {
  interface Window {
    pcRemote: PcRemoteApi;
    pcRemoteNotice: NoticeApi;
    pcRemoteMessage: MessageApi;
    pcRemoteFind: FindApi;
  }
}

export {};
