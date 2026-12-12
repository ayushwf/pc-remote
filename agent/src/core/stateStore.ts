/**
 * State that must survive a restart of PC Remote: a scheduled action (so it still runs if the
 * server or phone is offline), keep-awake, and activity events not yet confirmed by the server.
 */
import { type ActivityEvent, activityEventSchema, scheduledStateSchema, type ScheduledState } from '@pc-remote/shared';
import { z } from 'zod';

export const persistedStateSchema = z.object({
  scheduled: scheduledStateSchema.nullable().default(null),
  keepAwake: z.boolean().default(false),
  /** Oldest first; capped so a PC that is offline for weeks cannot grow it without limit. */
  activity: z.array(activityEventSchema).max(500).default([]),
  /** Viewing open browser tabs from the phone (only ever switched on in the PC app). */
  tabsSharing: z.boolean().default(false),
});
export type PersistedAgentState = z.infer<typeof persistedStateSchema>;

export const EMPTY_STATE: PersistedAgentState = { scheduled: null, keepAwake: false, activity: [], tabsSharing: false };

export interface AgentStateStore {
  load(): Promise<PersistedAgentState>;
  save(state: PersistedAgentState): Promise<void>;
  /** Synchronous save for the moment the session ends (the process may be killed next). */
  saveSync?(state: PersistedAgentState): void;
}

export class MemoryStateStore implements AgentStateStore {
  private state: PersistedAgentState;

  constructor(initial: Partial<PersistedAgentState> = {}) {
    this.state = persistedStateSchema.parse(initial);
  }

  load(): Promise<PersistedAgentState> {
    return Promise.resolve(structuredClone(this.state));
  }

  save(state: PersistedAgentState): Promise<void> {
    this.state = structuredClone(state);
    return Promise.resolve();
  }

  saveSync(state: PersistedAgentState): void {
    this.state = structuredClone(state);
  }

  /** For tests. */
  get current(): PersistedAgentState {
    return this.state;
  }
}

export type { ActivityEvent, ScheduledState };
