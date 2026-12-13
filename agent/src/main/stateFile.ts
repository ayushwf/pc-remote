/** The agent's persisted state (schedule, keep-awake, unsent activity) as a JSON file. */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type AgentStateStore, EMPTY_STATE, type PersistedAgentState, persistedStateSchema } from '../core/stateStore.ts';
import type { Logger } from '../core/types.ts';
import { replaceFile } from './replaceFile.ts';

export class FileStateStore implements AgentStateStore {
  /** Writes run one after another, so an older state can never overwrite a newer one. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly logger: Logger,
  ) {}

  async load(): Promise<PersistedAgentState> {
    try {
      const parsed = persistedStateSchema.safeParse(JSON.parse(await readFile(this.file, 'utf8')));
      if (parsed.success) return parsed.data;
      this.logger.warn('The saved PC state was not valid and was ignored');
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'ENOENT') this.logger.warn('The saved PC state could not be read and was ignored');
    }
    return structuredClone(EMPTY_STATE);
  }

  save(state: PersistedAgentState): Promise<void> {
    const data = JSON.stringify(state);
    this.queue = this.queue
      .then(async () => {
        await mkdir(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.tmp`;
        await writeFile(tmp, data, 'utf8');
        await replaceFile(tmp, this.file);
      })
      .catch((err: unknown) => this.logger.warn(`Could not save the PC state: ${err instanceof Error ? err.message : String(err)}`));
    return this.queue;
  }

  /** Used when the session is ending: the process may be killed right after. */
  saveSync(state: PersistedAgentState): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(state), 'utf8');
      renameSync(tmp, this.file);
    } catch (err) {
      this.logger.warn(`Could not save the PC state: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
