/**
 * v2 features. Each PC reports which ones it supports (in its auth frame and heartbeats);
 * PCs running v1 report none. The phone shows "not supported on this PC" for the rest, and
 * the server refuses commands that need a feature the PC does not have.
 */
import { z } from 'zod';

export const FEATURES = [
  'media',
  'now_playing',
  'apps',
  'find_pc',
  'brightness',
  'keep_awake',
  'clipboard',
  'schedule',
  'activity',
  'passcode',
  'browser_tabs',
] as const;
export type Feature = (typeof FEATURES)[number];
export const featureSchema = z.enum(FEATURES);

const known = new Set<string>(FEATURES);

export function isFeature(value: string): value is Feature {
  return known.has(value);
}

/**
 * Feature list sent by a PC. Unknown names are dropped rather than rejected, so a newer PC can
 * talk to an older server.
 */
export const featureListSchema = z
  .array(z.string().max(40))
  .max(64)
  .transform((list) => [...new Set(list.filter(isFeature))]);

// ----- activity timeline ---------------------------------------------------------------

export const ACTIVITY_TYPES = [
  'boot',
  'sign_in',
  'session_end',
  'lock',
  'unlock',
  'sleep',
  'wake',
  'shutdown',
  'schedule_skipped',
  'passcode_failed',
  'passcode_locked',
  'passcode_changed',
  'passcode_reset',
  'tabs_viewed',
  'tabs_enabled',
  'tabs_disabled',
] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];
export const activityTypeSchema = z.enum(ACTIVITY_TYPES);

/** Activity events are kept for this many days. */
export const ACTIVITY_RETENTION_DAYS = 30;

/** An event recorded on the PC; `id` makes re-sending after a lost acknowledgement harmless. */
export const activityEventSchema = z.object({
  id: z.uuid(),
  type: activityTypeSchema,
  /** Epoch milliseconds (PC clock). */
  at: z.number().int().nonnegative(),
});
export type ActivityEvent = z.infer<typeof activityEventSchema>;

export const ACTIVITY_LABEL: Record<ActivityType, string> = {
  boot: 'PC started',
  sign_in: 'Signed in',
  session_end: 'Signed out or shut down',
  lock: 'Locked',
  unlock: 'Unlocked',
  sleep: 'Went to sleep',
  wake: 'Woke up',
  shutdown: 'Shut down',
  schedule_skipped: 'Scheduled action skipped (PC was off)',
  passcode_failed: 'Wrong passcode entered',
  passcode_locked: 'Passcode entry locked',
  passcode_changed: 'Passcode changed',
  passcode_reset: 'Passcode reset on the PC',
  tabs_viewed: 'Open tabs viewed from the phone',
  tabs_enabled: 'Browser tabs sharing turned on',
  tabs_disabled: 'Browser tabs sharing turned off',
};

// ----- media ------------------------------------------------------------------------------

/** Album art is sent inline as a small data URL. */
export const MEDIA_ART_MAX_BYTES = 48 * 1024;

export const nowPlayingSchema = z.object({
  title: z.string().max(300),
  artist: z.string().max(300),
  album: z.string().max(300).optional(),
  /** The player, e.g. "Spotify" or "Chrome". */
  app: z.string().max(120),
  status: z.enum(['playing', 'paused', 'stopped']),
  art: z
    .string()
    .max(Math.ceil((MEDIA_ART_MAX_BYTES * 4) / 3) + 40)
    .regex(/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/, 'Invalid album art')
    .nullable()
    .optional(),
});
export type NowPlaying = z.infer<typeof nowPlayingSchema>;

// ----- scheduled actions -------------------------------------------------------------------

export const SCHEDULE_ACTIONS = ['shutdown', 'restart', 'sleep'] as const;
export type ScheduleAction = (typeof SCHEDULE_ACTIONS)[number];
export const scheduleActionSchema = z.enum(SCHEDULE_ACTIONS);

/** How far ahead an action may be scheduled. */
export const SCHEDULE_MAX_DAYS = 7;
/** The earliest a "schedule at" time may be, from now. */
export const SCHEDULE_MIN_LEAD_SECONDS = 60;

/** A scheduled action as reported by the PC (stored on the PC, shown on the phone). */
export const scheduledStateSchema = z.object({
  action: scheduleActionSchema,
  /** Epoch milliseconds (PC clock). */
  at: z.number().int().nonnegative(),
});
export type ScheduledState = z.infer<typeof scheduledStateSchema>;

/** Checks a requested "schedule at" time against `now`. Returns an error message or null. */
export function scheduleTimeError(atMs: number, nowMs: number, leadSeconds = SCHEDULE_MIN_LEAD_SECONDS): string | null {
  if (!Number.isFinite(atMs)) return 'Enter a valid time.';
  if (atMs < nowMs + leadSeconds * 1000) return 'Pick a time at least a minute from now.';
  if (atMs > nowMs + SCHEDULE_MAX_DAYS * 86_400_000) return `Pick a time within the next ${SCHEDULE_MAX_DAYS} days.`;
  return null;
}

// ----- browser tabs ---------------------------------------------------------------------------

/** Refusals for "Show browser tabs" (opt-in on the PC itself). */
export const TABS_OFF_MESSAGE =
  'Browser tabs are turned off on this PC. They can only be turned on in PC Remote on the PC (Settings, Browser tabs).';
export const TABS_NEED_PASSCODE_MESSAGE = 'Viewing browser tabs needs a passcode on this PC.';
