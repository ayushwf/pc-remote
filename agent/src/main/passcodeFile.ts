/**
 * The passcode record (argon2id hash, lockout state, unlock key pair), encrypted with Electron
 * safeStorage like the device token. It never contains the passcode itself.
 *
 * Without OS-level encryption (some Linux desktops) it is written as plain JSON readable only by
 * this user, rather than kept in memory: forgetting it on restart would silently switch the
 * passcode off. Anyone who can read this user's files is at the PC anyway, and resetting the
 * passcode there is allowed by design.
 */
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { safeStorage } from 'electron';
import { type PasscodeRecord, passcodeRecordSchema, type PasscodeStore } from '../core/passcode.ts';
import type { Logger } from '../core/types.ts';
import { osEncryptionAvailable } from './credentials.ts';
import { replaceFile } from './replaceFile.ts';

export class PasscodeFile implements PasscodeStore {
  private readonly encrypted: boolean;
  /** Saves run one after another (they share a temporary file). */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly directory: string,
    private readonly logger: Logger,
  ) {
    this.encrypted = osEncryptionAvailable();
  }

  private get file(): string {
    return path.join(this.directory, this.encrypted ? 'passcode.bin' : 'passcode.json');
  }

  async load(): Promise<PasscodeRecord | null> {
    let raw: Buffer;
    try {
      raw = await readFile(this.file);
    } catch {
      return null;
    }
    try {
      const text = this.encrypted ? safeStorage.decryptString(raw) : raw.toString('utf8');
      const parsed = passcodeRecordSchema.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through
    }
    // Unreadable (e.g. copied from another user): start over rather than lock the owner out.
    this.logger.warn('The saved passcode could not be read; set a new one in PC Remote');
    return null;
  }

  save(record: PasscodeRecord): Promise<void> {
    const text = JSON.stringify(record);
    const write = this.queue.then(async () => {
      await mkdir(this.directory, { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, this.encrypted ? safeStorage.encryptString(text) : text, { mode: 0o600 });
      await replaceFile(tmp, this.file);
      if (!this.encrypted) await chmod(this.file, 0o600).catch(() => undefined);
    });
    this.queue = write.catch(() => undefined);
    return write;
  }
}
