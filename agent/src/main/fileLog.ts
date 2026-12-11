import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { formatLogEntry, type LogSink } from '../core/logger.ts';

const MAX_BYTES = 1024 * 1024;

/** Appends log lines to a file, keeping one rotated copy (agent.log.1). */
export function fileSink(file: string): LogSink {
  mkdirSync(path.dirname(file), { recursive: true });
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    size = 0;
  }
  return (entry) => {
    const line = `${formatLogEntry(entry)}\n`;
    if (size + line.length > MAX_BYTES) {
      try {
        renameSync(file, `${file}.1`);
      } catch {
        // ignore: we simply keep appending
      }
      size = 0;
    }
    appendFileSync(file, line, 'utf8');
    size += Buffer.byteLength(line);
  };
}
