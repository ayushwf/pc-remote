/**
 * The fixed whitelist of remote commands.
 *
 * SECURITY: this enum is the ONLY thing the phone can ask a PC to do. There is no
 * "run arbitrary command" escape hatch anywhere in the system. Each command has a
 * strict zod schema for its parameters; the server validates on input and the agent
 * validates again before mapping the command to a hard-coded OS implementation.
 */
import { z } from 'zod';
import {
  APPS_MAX,
  BRIGHTNESS_STEP_DEFAULT,
  CLIPBOARD_MAX_LENGTH,
  ERROR_MESSAGE_MAX_LENGTH,
  SCREENSHOT_MAX_BYTES,
  SHUTDOWN_DELAYS_SECONDS,
  VOLUME_STEP_DEFAULT,
} from './constants.ts';
import { type Feature, nowPlayingSchema, scheduleActionSchema } from './features.ts';
import { firstIssueMessage, httpUrlSchema, messageTextSchema, platformSchema } from './validation.ts';

export const COMMAND_TYPES = [
  'shutdown',
  'cancel_shutdown',
  'restart',
  'sleep',
  'lock',
  'log_off',
  'volume_up',
  'volume_down',
  'volume_mute',
  'volume_set',
  'show_message',
  'screenshot',
  'open_url',
  'system_status',
  // v2
  'media_play_pause',
  'media_next',
  'media_previous',
  'list_apps',
  'close_app',
  'find_pc',
  'brightness_up',
  'brightness_down',
  'brightness_set',
  'keep_awake',
  'clipboard_set',
  'schedule_action',
  'list_tabs',
] as const;

export type CommandType = (typeof COMMAND_TYPES)[number];
export const commandTypeSchema = z.enum(COMMAND_TYPES);

const noParams = z.strictObject({});

const shutdownDelaySchema = z.literal(SHUTDOWN_DELAYS_SECONDS, {
  error: `Delay must be one of: ${SHUTDOWN_DELAYS_SECONDS.join(', ')} seconds`,
});

const volumeStepSchema = z.number().int().min(1).max(50).default(VOLUME_STEP_DEFAULT);
const brightnessStepSchema = z.number().int().min(1).max(50).default(BRIGHTNESS_STEP_DEFAULT);

/** Text for the PC clipboard: any characters except NUL, up to CLIPBOARD_MAX_LENGTH. */
export const clipboardTextSchema = z
  .string()
  .min(1, 'Enter some text to send.')
  .max(CLIPBOARD_MAX_LENGTH, `Use at most ${CLIPBOARD_MAX_LENGTH} characters.`)
  .refine((text) => !text.includes('\u0000'), 'The text contains an invalid character.');

/** A process with a visible window, identified by its process id and name. */
export const appTargetSchema = z.strictObject({
  pid: z.number().int().positive().max(2_147_483_647),
  name: z.string().trim().min(1).max(128),
});

/** Parameter schema for every command type. Unknown keys are rejected. */
export const commandParamSchemas = {
  shutdown: z.strictObject({ delaySeconds: shutdownDelaySchema.default(0) }),
  cancel_shutdown: noParams,
  restart: noParams,
  sleep: noParams,
  lock: noParams,
  log_off: noParams,
  volume_up: z.strictObject({ step: volumeStepSchema }),
  volume_down: z.strictObject({ step: volumeStepSchema }),
  volume_mute: z.strictObject({ mode: z.enum(['toggle', 'mute', 'unmute']).default('toggle') }),
  volume_set: z.strictObject({ level: z.number().int().min(0).max(100) }),
  show_message: z.strictObject({ text: messageTextSchema }),
  screenshot: noParams,
  open_url: z.strictObject({ url: httpUrlSchema }),
  system_status: noParams,
  media_play_pause: noParams,
  media_next: noParams,
  media_previous: noParams,
  list_apps: noParams,
  close_app: appTargetSchema,
  find_pc: noParams,
  brightness_up: z.strictObject({ step: brightnessStepSchema }),
  brightness_down: z.strictObject({ step: brightnessStepSchema }),
  brightness_set: z.strictObject({ level: z.number().int().min(0).max(100) }),
  keep_awake: z.strictObject({ enabled: z.boolean() }),
  clipboard_set: z.strictObject({ text: clipboardTextSchema }),
  // The time window (at least a minute ahead, at most 7 days) is checked separately by the
  // server and the PC (see scheduleTimeError), because it depends on each one's clock.
  schedule_action: z.strictObject({ action: scheduleActionSchema, at: z.iso.datetime({ offset: true }) }),
  list_tabs: noParams,
} as const satisfies Record<CommandType, z.ZodType>;

export type CommandParams = {
  [K in CommandType]: z.output<(typeof commandParamSchemas)[K]>;
};

/** A validated command: the type plus its parsed (defaulted, normalised) parameters. */
export type CommandRequest = {
  [K in CommandType]: { type: K; params: CommandParams[K] };
}[CommandType];

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

const commandEnvelopeSchema = z.object({
  type: commandTypeSchema,
  params: z.unknown().optional(),
});

/** Validates `{ type, params }` against the whitelist and the per-type schema. */
export function parseCommandRequest(input: unknown): ParseResult<CommandRequest> {
  const envelope = commandEnvelopeSchema.safeParse(input);
  if (!envelope.success) {
    return { ok: false, error: firstIssueMessage(envelope.error) };
  }
  const { type, params } = envelope.data;
  const schema: z.ZodType = commandParamSchemas[type];
  const parsed = schema.safeParse(params ?? {});
  if (!parsed.success) {
    return { ok: false, error: firstIssueMessage(parsed.error) };
  }
  return { ok: true, value: { type, params: parsed.data } as CommandRequest };
}

export interface CommandMeta {
  label: string;
  description: string;
  /** Destructive commands need a confirmation dialog on the phone and an on-PC notice. */
  destructive: boolean;
}

export const COMMAND_META: Record<CommandType, CommandMeta> = {
  shutdown: { label: 'Shut down', description: 'Turn the PC off', destructive: true },
  cancel_shutdown: {
    label: 'Cancel shutdown',
    description: 'Cancel a scheduled or pending shutdown',
    destructive: false,
  },
  restart: { label: 'Restart', description: 'Restart the PC', destructive: true },
  sleep: { label: 'Sleep', description: 'Put the PC to sleep', destructive: false },
  lock: { label: 'Lock', description: 'Lock the screen', destructive: false },
  log_off: { label: 'Log off', description: 'Sign the current user out', destructive: true },
  volume_up: { label: 'Volume up', description: 'Raise the volume', destructive: false },
  volume_down: { label: 'Volume down', description: 'Lower the volume', destructive: false },
  volume_mute: { label: 'Mute / unmute', description: 'Toggle mute', destructive: false },
  volume_set: { label: 'Set volume', description: 'Set the volume to a percentage', destructive: false },
  show_message: { label: 'Show message', description: 'Show a message on the PC screen', destructive: false },
  screenshot: { label: 'Screenshot', description: 'Capture the screen', destructive: false },
  open_url: { label: 'Open URL', description: 'Open a web page in the default browser', destructive: false },
  system_status: { label: 'Refresh status', description: 'CPU, memory, disk, battery, uptime', destructive: false },
  media_play_pause: { label: 'Play / pause', description: 'Play or pause the current media', destructive: false },
  media_next: { label: 'Next track', description: 'Skip to the next track', destructive: false },
  media_previous: { label: 'Previous track', description: 'Go back to the previous track', destructive: false },
  list_apps: { label: 'List open apps', description: 'Apps with a visible window', destructive: false },
  close_app: { label: 'Close app', description: 'Ask an app to close (like clicking X)', destructive: false },
  find_pc: { label: 'Find my PC', description: 'Play a loud alert on the PC', destructive: false },
  brightness_up: { label: 'Brightness up', description: 'Raise the screen brightness', destructive: false },
  brightness_down: { label: 'Brightness down', description: 'Lower the screen brightness', destructive: false },
  brightness_set: { label: 'Set brightness', description: 'Set the screen brightness', destructive: false },
  keep_awake: { label: 'Keep awake', description: 'Stop the PC from going to sleep', destructive: false },
  clipboard_set: { label: 'Send to clipboard', description: "Put text on the PC's clipboard", destructive: false },
  schedule_action: { label: 'Schedule', description: 'Shut down, restart or sleep at a set time', destructive: true },
  list_tabs: { label: 'Show browser tabs', description: 'Read-only list of the tabs open on the PC', destructive: false },
};

/** The v2 feature a command needs on the PC. v1 commands need none. */
export const COMMAND_FEATURE: Partial<Record<CommandType, Feature>> = {
  media_play_pause: 'media',
  media_next: 'media',
  media_previous: 'media',
  list_apps: 'apps',
  close_app: 'apps',
  find_pc: 'find_pc',
  brightness_up: 'brightness',
  brightness_down: 'brightness',
  brightness_set: 'brightness',
  keep_awake: 'keep_awake',
  clipboard_set: 'clipboard',
  schedule_action: 'schedule',
  list_tabs: 'browser_tabs',
};

/** Commands that show the 10-second on-PC notice (unless a shutdown delay already covers it). */
export function needsPowerNotice(command: CommandRequest): boolean {
  switch (command.type) {
    case 'restart':
    case 'log_off':
      return true;
    case 'shutdown':
      return command.params.delaySeconds === 0;
    default:
      return false;
  }
}

export const COMMAND_STATUSES = ['pending', 'delivered', 'succeeded', 'failed', 'expired'] as const;
export type CommandStatus = (typeof COMMAND_STATUSES)[number];
export const commandStatusSchema = z.enum(COMMAND_STATUSES);

export function isFinalStatus(status: CommandStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'expired';
}

// ---------------------------------------------------------------------------
// System information
// ---------------------------------------------------------------------------

const percent = z.number().min(0).max(100);
const nonNegative = z.number().nonnegative();

export const batterySchema = z.object({
  percent,
  charging: z.boolean().nullable(),
});
export type BatteryInfo = z.infer<typeof batterySchema>;

/** Lightweight stats sent with every heartbeat. */
export const systemStatsSchema = z.object({
  cpuPercent: percent.nullable(),
  memoryPercent: percent,
  memoryUsedBytes: nonNegative,
  memoryTotalBytes: nonNegative,
  uptimeSeconds: nonNegative,
  battery: batterySchema.nullable(),
});
export type SystemStats = z.infer<typeof systemStatsSchema>;

export const diskInfoSchema = z.object({
  mount: z.string().max(255),
  totalBytes: nonNegative,
  freeBytes: nonNegative,
});
export type DiskInfo = z.infer<typeof diskInfoSchema>;

/** Full status returned by the `system_status` command. */
export const systemStatusSchema = systemStatsSchema.extend({
  hostname: z.string().max(255),
  platform: platformSchema,
  osName: z.string().max(200),
  osVersion: z.string().max(200),
  arch: z.string().max(50),
  cpuModel: z.string().max(200),
  cpuCores: z.number().int().nonnegative(),
  disks: z.array(diskInfoSchema).max(32),
  agentVersion: z.string().max(50),
  dryRun: z.boolean(),
});
export type SystemStatus = z.infer<typeof systemStatusSchema>;

// ---------------------------------------------------------------------------
// Command results
// ---------------------------------------------------------------------------

const resultMessage = z.string().max(ERROR_MESSAGE_MAX_LENGTH);
const screenshotMime = z.enum(['image/png', 'image/jpeg']);
const dimension = z.number().int().min(1).max(20_000);

const messageResult = z.object({ kind: z.literal('message'), message: resultMessage });
const volumeResult = z.object({
  kind: z.literal('volume'),
  level: percent.nullable(),
  muted: z.boolean().nullable(),
  message: resultMessage,
});
const scheduledResult = z.object({
  kind: z.literal('scheduled'),
  message: resultMessage,
  /** Epoch milliseconds (PC clock) at which the action will run. */
  executeAt: z.number().int().nonnegative(),
});
const statusResult = z.object({ kind: z.literal('status'), status: systemStatusSchema });

/** An app with a visible window. `icon` is a small PNG data URL when available. */
export const appInfoSchema = z.object({
  pid: z.number().int().positive(),
  /** Process name (used to check, when closing, that the window still belongs to the same app). */
  name: z.string().max(128),
  /** Friendly name where the OS provides one, e.g. "Google Chrome". */
  label: z.string().max(128).optional(),
  title: z.string().max(300),
  icon: z
    .string()
    .max(12_000)
    .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/, 'Invalid icon')
    .nullable(),
});
export type AppInfo = z.infer<typeof appInfoSchema>;

const appsResult = z.object({ kind: z.literal('apps'), apps: z.array(appInfoSchema).max(APPS_MAX) });

export const BROWSERS = ['Chrome', 'Edge', 'Brave', 'Firefox'] as const;
export const TAB_WINDOWS_MAX = 20;
export const TABS_PER_WINDOW_MAX = 100;

export const browserWindowSchema = z.object({
  browser: z.enum(BROWSERS),
  /** The window's title (usually the active tab's title plus the browser name). */
  title: z.string().max(300),
  tabs: z.array(z.object({ title: z.string().max(300), active: z.boolean().optional() })).max(TABS_PER_WINDOW_MAX),
});
export type BrowserWindow = z.infer<typeof browserWindowSchema>;

/**
 * Open browser tabs (read-only, best effort). `method`: 'uia' when tabs were read from the
 * browsers' tab strips, 'titles' when only window titles were available. The server keeps only
 * the counts (`redacted`): the titles reach the phone live and are never stored.
 */
const tabsResult = z.object({
  kind: z.literal('tabs'),
  method: z.enum(['uia', 'titles']),
  windows: z.array(browserWindowSchema).max(TAB_WINDOWS_MAX),
  count: z.number().int().nonnegative(),
  redacted: z.boolean().optional(),
});
const brightnessResult = z.object({ kind: z.literal('brightness'), level: percent.nullable(), message: resultMessage });
const keepAwakeResult = z.object({ kind: z.literal('keep_awake'), enabled: z.boolean(), message: resultMessage });
const mediaResult = z.object({ kind: z.literal('media'), nowPlaying: nowPlayingSchema.nullable(), message: resultMessage });

/** Result as sent by the agent. Screenshots carry the image inline (base64). */
export const agentCommandResultSchema = z.discriminatedUnion('kind', [
  messageResult,
  volumeResult,
  scheduledResult,
  statusResult,
  appsResult,
  brightnessResult,
  keepAwakeResult,
  mediaResult,
  tabsResult,
  z.object({
    kind: z.literal('screenshot'),
    mime: screenshotMime,
    width: dimension,
    height: dimension,
    dataBase64: z
      .string()
      .max(Math.ceil((SCREENSHOT_MAX_BYTES * 4) / 3) + 4)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Invalid base64 data'),
  }),
]);
export type AgentCommandResult = z.infer<typeof agentCommandResultSchema>;

/** Result as stored by the server and shown to the phone. Screenshots are fetched separately. */
export const commandResultSchema = z.discriminatedUnion('kind', [
  messageResult,
  volumeResult,
  scheduledResult,
  statusResult,
  appsResult,
  brightnessResult,
  keepAwakeResult,
  mediaResult,
  tabsResult,
  z.object({
    kind: z.literal('screenshot'),
    mime: screenshotMime,
    width: dimension,
    height: dimension,
    sizeBytes: z.number().int().nonnegative(),
  }),
]);
export type CommandResult = z.infer<typeof commandResultSchema>;
