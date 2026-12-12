import type { CommandDto, CommandStatus, DeviceDto, Platform } from '@pc-remote/shared';
import { COMMAND_META } from '@pc-remote/shared';

export function relativeTime(iso: string | null, now = Date.now()): string {
  if (!iso) return 'never';
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** "12.7 of 15.1 GB" (or "512 MB of 1.2 GB" when the units differ). */
export function formatUsage(usedBytes: number, totalBytes: number): string {
  const used = formatBytes(usedBytes);
  const total = formatBytes(totalBytes);
  const usedUnit = used.split(' ')[1];
  return usedUnit && usedUnit === total.split(' ')[1] ? `${used.split(' ')[0]} of ${total}` : `${used} of ${total}`;
}

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days} d ${hours} h`;
  if (hours > 0) return `${hours} h ${minutes} min`;
  return `${minutes} min`;
}

export function formatPercent(value: number | null | undefined): string {
  return value === null || value === undefined ? '–' : `${Math.round(value)}%`;
}

export function platformLabel(platform: Platform): string {
  return { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[platform];
}

export function deviceStatusText(device: DeviceDto, now = Date.now()): string {
  if (device.online) return device.paused ? 'Online · paused' : 'Online';
  return `Offline · last seen ${relativeTime(device.lastSeenAt, now)}`;
}

export const STATUS_LABEL: Record<CommandStatus, string> = {
  pending: 'Waiting for PC',
  delivered: 'Running',
  succeeded: 'Done',
  failed: 'Failed',
  expired: 'Expired',
};

export function commandLabel(command: CommandDto): string {
  const base = COMMAND_META[command.type].label;
  const params = command.params;
  switch (command.type) {
    case 'shutdown': {
      const delay = typeof params.delaySeconds === 'number' ? params.delaySeconds : 0;
      return delay > 0 ? `${base} in ${Math.round(delay / 60)} min` : base;
    }
    case 'volume_set':
    case 'brightness_set':
      return typeof params.level === 'number' ? `${base} to ${params.level}%` : base;
    case 'close_app':
      return typeof params.name === 'string' ? `Close ${params.name}` : base;
    case 'keep_awake':
      return params.enabled === true ? 'Keep awake: on' : params.enabled === false ? 'Keep awake: off' : base;
    case 'clipboard_set': {
      // The text itself is removed from the history once the PC has it; only its length is kept.
      const length = typeof params.text === 'string' ? params.text.length : typeof params.length === 'number' ? params.length : null;
      return length === null ? base : `${base} (${length} character${length === 1 ? '' : 's'})`;
    }
    case 'schedule_action': {
      const action = typeof params.action === 'string' ? SCHEDULE_VERB[params.action] : undefined;
      const at = typeof params.at === 'string' ? Date.parse(params.at) : Number.NaN;
      return action && Number.isFinite(at) ? `${action} at ${formatClock(at)}` : base;
    }
    default:
      return base;
  }
}

const SCHEDULE_VERB: Record<string, string> = { shutdown: 'Shut down', restart: 'Restart', sleep: 'Sleep' };

/** "14:05", or "Tue 14:05" when it is not today. */
export function formatClock(epochMs: number, now = Date.now()): string {
  const date = new Date(epochMs);
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return new Date(now).toDateString() === date.toDateString() ? time : `${date.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** "in 2 h 5 min", "in 4 min", "in under a minute". */
export function timeUntil(epochMs: number, now = Date.now()): string {
  const minutes = Math.ceil((epochMs - now) / 60_000);
  if (minutes <= 1) return 'in under a minute';
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `in ${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  return `in ${Math.round(hours / 24)} days`;
}

/** "Today", "Yesterday" or e.g. "Mon, 8 Dec". */
export function dayLabel(epochMs: number, now = Date.now()): string {
  const day = new Date(epochMs).toDateString();
  if (day === new Date(now).toDateString()) return 'Today';
  if (day === new Date(now - 86_400_000).toDateString()) return 'Yesterday';
  return new Date(epochMs).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
}

/** One-line outcome of a command for the history list. */
export function commandOutcome(command: CommandDto): string {
  if (command.status === 'failed' || command.status === 'expired') return command.error ?? STATUS_LABEL[command.status];
  if (command.status !== 'succeeded') return STATUS_LABEL[command.status];
  const result = command.result;
  if (!result) return 'Done';
  switch (result.kind) {
    case 'screenshot':
      return `Screenshot ${result.width}×${result.height}`;
    case 'status':
      return 'Status received';
    case 'apps':
      return `${result.apps.length} open app${result.apps.length === 1 ? '' : 's'}`;
    case 'tabs':
      return `${result.count} browser tab${result.count === 1 ? '' : 's'} shown (not kept)`;
    default:
      return result.message;
  }
}

export function timeOfDay(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** "4:05" (minutes:seconds), or "1 h 05 min" from an hour up. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  if (total >= 3600) {
    const hours = Math.floor(total / 3600);
    return `${hours} h ${String(Math.floor((total % 3600) / 60)).padStart(2, '0')} min`;
  }
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
