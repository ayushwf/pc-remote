/**
 * Types shared by the Electron main process, the preload scripts and the renderer.
 * Pure types only (no Node or DOM dependencies) so every tsconfig can include this file.
 */
import type { Platform } from '@pc-remote/shared';

export type ConnectionState = 'stopped' | 'connecting' | 'online' | 'offline';
export type PowerAction = 'shutdown' | 'restart' | 'log_off';
export type AgentPhase = 'loading' | 'signed_out' | 'naming' | 'ready';

export interface ActivityEntry {
  id: number;
  at: number;
  label: string;
  success: boolean;
  message: string;
}

export interface AgentSnapshot {
  phase: AgentPhase;
  serverUrl: string;
  /** true when the server address is plain http:// to a non-local host. */
  insecureServer: boolean;
  webUrl: string | null;
  email: string | null;
  deviceId: string | null;
  deviceName: string | null;
  suggestedName: string;
  paired: boolean;
  connection: ConnectionState;
  connectionDetail: string | null;
  paused: boolean;
  dryRun: boolean;
  dryRunNote: string | null;
  /** A shutdown/restart/sleep scheduled on this PC (epoch ms). */
  scheduled: { action: 'shutdown' | 'restart' | 'sleep'; at: number } | null;
  keepAwake: boolean;
  /** v2 features this PC offers to the phone. */
  features: string[];
  /** v2 passcode state (the passcode itself never leaves the passcode manager). */
  passcode: { set: boolean; required: boolean; lockedUntil: number | null };
  /** Short code of this PC's unlock key, shown on the phone too (to compare). */
  securityCode: string | null;
  /** Open browser tabs can be viewed from the phone (switched on here only). */
  tabsSharing: boolean;
  pendingNotice: PowerAction | null;
  credentialsPersisted: boolean;
  /** One-off explanation shown on the sign-in screen (e.g. "this PC was unpaired"). */
  notice: string | null;
  activity: ActivityEntry[];
  version: string;
  platform: Platform;
}

export type IpcResult<T = null> = { ok: true; data: T } | { ok: false; error: string };

export interface PairingInfo {
  code: string;
  expiresAt: string;
  ttlSeconds: number;
  pairUrl: string;
  webUrl: string;
  /** QR code image (data: URL) encoding pairUrl. */
  qrDataUrl: string;
}

export type UiTheme = 'dark' | 'light';

export interface UiSettings {
  autoStart: boolean;
  /** Colour theme of every PC Remote window. */
  theme: UiTheme;
  /** Auto-start is only applied to installed builds (never to a development checkout). */
  autoStartSupported: boolean;
  logFile: string;
}

export interface AuthRequest {
  mode: 'login' | 'signup';
  email: string;
  password: string;
  confirmPassword?: string;
}

/** API exposed to the main window as `window.pcRemote`. */
export interface PcRemoteApi {
  getState(): Promise<AgentSnapshot>;
  getSettings(): Promise<UiSettings>;
  authenticate(request: AuthRequest): Promise<IpcResult>;
  cancelAuthentication(): Promise<IpcResult>;
  register(name: string): Promise<IpcResult>;
  createPairingCode(): Promise<IpcResult<PairingInfo>>;
  rename(name: string): Promise<IpcResult>;
  setPaused(paused: boolean): Promise<IpcResult>;
  setKeepAwake(enabled: boolean): Promise<IpcResult>;
  /** Sets the first passcode, or changes it (then `current` is needed). */
  setPasscode(passcode: string, current?: string): Promise<IpcResult>;
  /** "Forgot passcode": sets a new one without the old one (asks for confirmation first). */
  resetPasscode(passcode: string): Promise<IpcResult>;
  /** Allow viewing open browser tabs from the phone (asks for confirmation when turning on). */
  setTabsSharing(enabled: boolean): Promise<IpcResult>;
  setAutoStart(enabled: boolean): Promise<IpcResult>;
  setTheme(theme: UiTheme): Promise<IpcResult>;
  setServerUrl(url: string): Promise<IpcResult<string>>;
  signOut(): Promise<IpcResult<{ warning: string | null }>>;
  cancelShutdown(): Promise<IpcResult>;
  openWebApp(): Promise<IpcResult>;
  openLogs(): Promise<IpcResult>;
  hideWindow(): Promise<IpcResult>;
  clearNotice(): Promise<IpcResult>;
  onState(listener: (snapshot: AgentSnapshot) => void): () => void;
  onPaired(listener: (name: string) => void): () => void;
}

export interface NoticeInfo {
  action: PowerAction;
  seconds: number;
  /** Epoch ms at which the action runs unless cancelled. */
  deadline: number;
  dryRun: boolean;
  theme: UiTheme;
}

/** API exposed to the 10-second power notice window as `window.pcRemoteNotice`. */
export interface NoticeApi {
  getInfo(): Promise<NoticeInfo | null>;
  respond(proceed: boolean): void;
}

export interface MessageInfo {
  text: string;
  receivedAt: number;
  theme: UiTheme;
}

export interface FindInfo {
  seconds: number;
  /** Epoch ms at which the alert stops. */
  deadline: number;
  dryRun: boolean;
  theme: UiTheme;
}

/** API exposed to the Find my PC window as `window.pcRemoteFind`. */
export interface FindApi {
  getInfo(): Promise<FindInfo | null>;
  found(): void;
}

/** API exposed to the message window as `window.pcRemoteMessage`. */
export interface MessageApi {
  getInfo(): Promise<MessageInfo | null>;
  close(): void;
}
