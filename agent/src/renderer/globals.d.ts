import type { MessageApi, NoticeApi, PcRemoteApi } from '../contract.ts';

declare global {
  interface Window {
    pcRemote: PcRemoteApi;
    pcRemoteNotice: NoticeApi;
    pcRemoteMessage: MessageApi;
  }
}

export {};
