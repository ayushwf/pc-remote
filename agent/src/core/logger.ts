import type { Logger } from './types.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  at: number;
  level: LogLevel;
  message: string;
  meta?: Record<string, unknown>;
}

export type LogSink = (entry: LogEntry) => void;

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Keys whose values must never reach a log file. */
const SECRET_KEYS = /token|password|secret|authorization|cookie/i;

function redact(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (SECRET_KEYS.test(key)) out[key] = '[redacted]';
    else if (value instanceof Error) out[key] = value.message;
    else out[key] = value;
  }
  return out;
}

export function createLogger(sinks: LogSink[], minLevel: LogLevel = 'info'): Logger {
  const log = (level: LogLevel, message: string, meta?: Record<string, unknown>) => {
    if (ORDER[level] < ORDER[minLevel]) return;
    const entry: LogEntry = { at: Date.now(), level, message, ...(meta ? { meta: redact(meta) } : {}) };
    for (const sink of sinks) {
      try {
        sink(entry);
      } catch {
        // a failing sink must never break the agent
      }
    }
  };
  return {
    debug: (message, meta) => log('debug', message, meta),
    info: (message, meta) => log('info', message, meta),
    warn: (message, meta) => log('warn', message, meta),
    error: (message, meta) => log('error', message, meta),
  };
}

export function formatLogEntry(entry: LogEntry): string {
  const meta = entry.meta && Object.keys(entry.meta).length > 0 ? ` ${JSON.stringify(entry.meta)}` : '';
  return `${new Date(entry.at).toISOString()} ${entry.level.toUpperCase().padEnd(5)} ${entry.message}${meta}`;
}

export function consoleSink(prefix = '[agent]'): LogSink {
  return (entry) => {
    const line = `${prefix} ${formatLogEntry(entry)}`;
    if (entry.level === 'error') console.error(line);
    else if (entry.level === 'warn') console.warn(line);
    else process.stdout.write(`${line}\n`);
  };
}

export const silentLogger: Logger = createLogger([]);
