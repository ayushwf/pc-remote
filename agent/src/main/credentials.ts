/**
 * Stores the device token encrypted with Electron safeStorage (DPAPI on Windows, Keychain on
 * macOS, libsecret/kwallet on Linux). It is never written in plain text: when no OS-level
 * encryption is available the token is kept in memory only and the user signs in again
 * after a restart.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { safeStorage } from 'electron';
import { type CredentialStore, type StoredCredentials, storedCredentialsSchema } from '../core/credentials.ts';
import type { Logger } from '../core/types.ts';
import { replaceFile } from './replaceFile.ts';

export function osEncryptionAvailable(): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false;
  if (process.platform === 'linux') {
    // "basic_text" means a hard-coded key, i.e. effectively plain text.
    const backend = safeStorage.getSelectedStorageBackend();
    return backend !== 'basic_text' && backend !== 'unknown';
  }
  return true;
}

export class SafeStorageCredentialStore implements CredentialStore {
  readonly persistent: boolean;
  private memory: StoredCredentials | null = null;

  constructor(
    private readonly file: string,
    private readonly logger: Logger,
  ) {
    this.persistent = osEncryptionAvailable();
    if (!this.persistent) {
      this.logger.warn('OS-level encryption is not available; the device token will only be kept in memory');
    }
  }

  async load(): Promise<StoredCredentials | null> {
    if (!this.persistent) return this.memory;
    let encrypted: Buffer;
    try {
      encrypted = await readFile(this.file);
    } catch {
      return null;
    }
    try {
      const parsed = storedCredentialsSchema.safeParse(JSON.parse(safeStorage.decryptString(encrypted)));
      if (parsed.success) return parsed.data;
      this.logger.warn('Saved credentials have an unexpected format; ignoring them');
    } catch {
      this.logger.warn('Saved credentials could not be decrypted (copied from another user or machine?); ignoring them');
    }
    return null;
  }

  async save(credentials: StoredCredentials): Promise<void> {
    if (!this.persistent) {
      this.memory = credentials;
      return;
    }
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, safeStorage.encryptString(JSON.stringify(credentials)), { mode: 0o600 });
    await replaceFile(tmp, this.file);
  }

  async clear(): Promise<void> {
    this.memory = null;
    await rm(this.file, { force: true });
  }
}
