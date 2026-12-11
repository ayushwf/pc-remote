import { z } from 'zod';

/** What the agent keeps between runs. The device token is the only secret. */
export const storedCredentialsSchema = z.object({
  version: z.literal(1),
  serverUrl: z.string().min(1),
  deviceId: z.string().min(1),
  deviceToken: z.string().min(16),
  email: z.string(),
});
export type StoredCredentials = z.infer<typeof storedCredentialsSchema>;

export interface CredentialStore {
  /** false when credentials cannot be stored encrypted on this system (kept in memory only). */
  readonly persistent: boolean;
  load(): Promise<StoredCredentials | null>;
  save(credentials: StoredCredentials): Promise<void>;
  clear(): Promise<void>;
}

/** In-memory store, used by tests and the simulated agent (and as the fallback without OS encryption). */
export class MemoryCredentialStore implements CredentialStore {
  readonly persistent = false;
  private value: StoredCredentials | null;

  constructor(initial: StoredCredentials | null = null) {
    this.value = initial;
  }

  load(): Promise<StoredCredentials | null> {
    return Promise.resolve(this.value);
  }

  save(credentials: StoredCredentials): Promise<void> {
    this.value = credentials;
    return Promise.resolve();
  }

  clear(): Promise<void> {
    this.value = null;
    return Promise.resolve();
  }
}
