/** Non-secret preferences, stored as JSON in the app's user-data folder. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const settingsSchema = z.object({
  serverUrl: z.string().optional(),
  autoStart: z.boolean().default(true),
  paused: z.boolean().default(false),
  trayHintShown: z.boolean().default(false),
  theme: z.enum(['dark', 'light']).default('dark'),
  /** Boot time (epoch ms) of the last "PC started" event, so restarts of the app don't repeat it. */
  lastBootAt: z.number().optional(),
});

export type Settings = z.infer<typeof settingsSchema>;

export class SettingsStore {
  private value: Settings;

  constructor(private readonly file: string) {
    this.value = settingsSchema.parse({});
  }

  load(): Settings {
    try {
      const parsed = settingsSchema.safeParse(JSON.parse(readFileSync(this.file, 'utf8')));
      if (parsed.success) this.value = parsed.data;
    } catch {
      // first run or unreadable file: defaults
    }
    return this.value;
  }

  get(): Settings {
    return this.value;
  }

  update(patch: Partial<Settings>): Settings {
    this.value = { ...this.value, ...patch };
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.value, null, 2), 'utf8');
    renameSync(tmp, this.file);
    return this.value;
  }
}
