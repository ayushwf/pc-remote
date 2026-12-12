/** Client-side state (devices, command history, live status), updated by REST and the socket. */
import { type CommandDto, type DeviceDto, isFeature, type ServerToClientMessage } from '@pc-remote/shared';

export interface StoreState {
  devices: Record<string, DeviceDto>;
  devicesLoaded: boolean;
  /** Set when the device list could not be loaded. */
  loadError: string | null;
  /** Per device, newest first. */
  commands: Record<string, CommandDto[]>;
  /** The live socket is connected and authenticated. */
  live: boolean;
  /**
   * Passcode unlocks per device: the token from the PC and when it expires (phone clock).
   * Memory only: a reload means unlocking again.
   */
  unlocks: Record<string, { token: string; expiresAt: number }>;
}

const EMPTY: StoreState = { devices: {}, devicesLoaded: false, loadError: null, commands: {}, live: false, unlocks: {} };
const HISTORY_LIMIT = 50;

const byNewest = (a: CommandDto, b: CommandDto) => Date.parse(b.createdAt) - Date.parse(a.createdAt);

function upsertCommandList(list: CommandDto[] | undefined, command: CommandDto): CommandDto[] {
  const without = (list ?? []).filter((c) => c.id !== command.id);
  return [command, ...without].sort(byNewest).slice(0, HISTORY_LIMIT);
}

export class Store {
  private state: StoreState = EMPTY;
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): StoreState => this.state;

  private set(next: Partial<StoreState>): void {
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) listener();
  }

  reset(): void {
    this.set(EMPTY);
  }

  setUnlock(deviceId: string, token: string, expiresAt: number): void {
    this.set({ unlocks: { ...this.state.unlocks, [deviceId]: { token, expiresAt } } });
  }

  clearUnlock(deviceId: string): void {
    if (!this.state.unlocks[deviceId]) return;
    const { [deviceId]: _removed, ...unlocks } = this.state.unlocks;
    this.set({ unlocks });
  }

  setLive(live: boolean): void {
    if (this.state.live !== live) this.set({ live });
  }

  setDevices(devices: DeviceDto[]): void {
    this.set({ devices: Object.fromEntries(devices.map((d) => [d.id, d])), devicesLoaded: true, loadError: null });
  }

  setLoadError(message: string): void {
    this.set({ loadError: message });
  }

  upsertDevice(device: DeviceDto): void {
    this.set({ devices: { ...this.state.devices, [device.id]: device } });
  }

  removeDevice(deviceId: string): void {
    const { [deviceId]: _removed, ...devices } = this.state.devices;
    const { [deviceId]: _history, ...commands } = this.state.commands;
    const { [deviceId]: _unlock, ...unlocks } = this.state.unlocks;
    this.set({ devices, commands, unlocks });
  }

  setCommands(deviceId: string, commands: CommandDto[]): void {
    // Merge, so that live updates received while the history was loading are kept.
    const merged = new Map((this.state.commands[deviceId] ?? []).map((c) => [c.id, c]));
    for (const command of commands) {
      const current = merged.get(command.id);
      if (!current || !isNewer(current, command)) merged.set(command.id, command);
    }
    const list = [...merged.values()].sort(byNewest).slice(0, HISTORY_LIMIT);
    this.set({ commands: { ...this.state.commands, [deviceId]: list } });
  }

  upsertCommand(command: CommandDto): void {
    const existing = this.state.commands[command.deviceId]?.find((c) => c.id === command.id);
    if (existing && isNewer(existing, command)) return;
    this.set({
      commands: { ...this.state.commands, [command.deviceId]: upsertCommandList(this.state.commands[command.deviceId], command) },
    });
  }

  apply(message: ServerToClientMessage): void {
    switch (message.type) {
      case 'auth_ok':
        return;
      case 'device_status': {
        const device = this.state.devices[message.deviceId];
        if (!device) return;
        this.upsertDevice({
          ...device,
          online: message.online,
          paused: message.paused,
          dryRun: message.dryRun,
          lastSeenAt: message.lastSeenAt,
          stats: message.stats ?? device.stats,
          ...(message.features ? { features: message.features.filter(isFeature) } : {}),
          ...(message.keepAwake !== undefined ? { keepAwake: message.keepAwake } : {}),
          ...(message.scheduled !== undefined ? { scheduled: message.scheduled } : {}),
          ...(message.passcode !== undefined ? { passcode: message.passcode } : {}),
          ...(message.unlockKey !== undefined ? { unlockKey: message.unlockKey } : {}),
          ...(message.tabsSharing !== undefined ? { tabsSharing: message.tabsSharing } : {}),
          // Nothing plays on a PC that went offline.
          ...(message.online ? {} : { nowPlaying: null }),
        });
        return;
      }
      case 'device_media': {
        const device = this.state.devices[message.deviceId];
        if (device) this.upsertDevice({ ...device, nowPlaying: message.nowPlaying });
        return;
      }
      case 'device_updated':
        this.upsertDevice(message.device);
        return;
      case 'device_removed':
        this.removeDevice(message.deviceId);
        return;
      case 'command_update':
        this.upsertCommand(message.command);
        return;
    }
  }
}

const STATUS_RANK = { pending: 0, delivered: 1, succeeded: 2, failed: 2, expired: 2 } as const;

/** true when `current` is further along its lifecycle than `incoming` (out-of-order events). */
function isNewer(current: CommandDto, incoming: CommandDto): boolean {
  return STATUS_RANK[current.status] > STATUS_RANK[incoming.status];
}
