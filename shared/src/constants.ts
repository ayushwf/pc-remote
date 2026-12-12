/** Limits and timings shared by the server, the agent and the phone app. */

export const APP_NAME = 'PC Remote';

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 256;
export const EMAIL_MAX_LENGTH = 254;
export const DEVICE_NAME_MAX_LENGTH = 64;
export const MESSAGE_MAX_LENGTH = 500;
export const URL_MAX_LENGTH = 2048;
export const ERROR_MESSAGE_MAX_LENGTH = 1000;

/** Pairing codes: 6 digits, valid for 5 minutes, single use. */
export const PAIRING_CODE_LENGTH = 6;
export const PAIRING_CODE_TTL_SECONDS = 300;

/** A command that is not delivered to the PC within this window expires and never runs. */
export const COMMAND_TTL_SECONDS = 60;
/** A delivered command that reports no result within this window is marked failed. */
export const COMMAND_RESULT_TIMEOUT_SECONDS = 120;
/** On-screen notice (with Cancel) shown on the PC before shutdown/restart/log off. */
export const POWER_ACTION_NOTICE_SECONDS = 10;

/** Shutdown delay options offered to the user: now, 1 min, 5 min, 30 min. */
export const SHUTDOWN_DELAYS_SECONDS = [0, 60, 300, 1800] as const;
export type ShutdownDelaySeconds = (typeof SHUTDOWN_DELAYS_SECONDS)[number];

export const VOLUME_STEP_DEFAULT = 10;
export const BRIGHTNESS_STEP_DEFAULT = 10;

/** Longest text that can be sent to the PC's clipboard. */
export const CLIPBOARD_MAX_LENGTH = 10_000;
/** How long the "Find my PC" alert plays (unless someone presses "Found it"). */
export const FIND_PC_SECONDS = 10;
/** At most this many open apps are listed. */
export const APPS_MAX = 60;

export const HEARTBEAT_INTERVAL_MS = 30_000;
/** Seconds the first WebSocket frame (auth) may take before the server closes the socket. */
export const WS_AUTH_TIMEOUT_MS = 10_000;

/** Screenshots are transferred as base64 inside JSON; keep them well below the socket limit. */
export const SCREENSHOT_MAX_BYTES = 6 * 1024 * 1024;
export const AGENT_WS_MAX_PAYLOAD_BYTES = 10 * 1024 * 1024;
export const CLIENT_WS_MAX_PAYLOAD_BYTES = 16 * 1024;

export const WS_PATHS = {
  agent: '/ws/agent',
  client: '/ws/client',
} as const;

/** Application-specific WebSocket close codes (4000-4999 are reserved for applications). */
export const WS_CLOSE = {
  normal: 1000,
  goingAway: 1001,
  protocolError: 4000,
  unauthorized: 4001,
  revoked: 4003,
  authTimeout: 4008,
  replaced: 4009,
} as const;

/**
 * Header that browser clients must send on cookie-authenticated endpoints (refresh/logout).
 * A custom header cannot be sent cross-origin without a CORS preflight, which blocks CSRF.
 */
export const CLIENT_HEADER = 'x-pc-remote-client';

/** HttpOnly cookie that carries the refresh token (path /api/auth). */
export const REFRESH_COOKIE_NAME = 'pcr_refresh';
