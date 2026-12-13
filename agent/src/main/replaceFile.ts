/**
 * Moves a freshly written temporary file over the real one. On Windows that briefly fails with
 * EPERM / EBUSY / EACCES while antivirus or the search indexer still has the new file open, so
 * it is retried a few times (about 1.5 s in all) before giving up.
 */
import { rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);

export async function replaceFile(tmp: string, file: string, retries = 5): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tmp, file);
      return;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (attempt >= retries || typeof code !== 'string' || !TRANSIENT.has(code)) throw error;
      await delay(50 * 2 ** attempt);
    }
  }
}
