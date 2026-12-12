import { Menu, nativeImage, type NativeImage, Tray } from 'electron';
import type { AgentSnapshot } from '../contract.ts';
import { paths } from './paths.ts';

export interface TrayActions {
  open(): void;
  setPaused(paused: boolean): void;
  setKeepAwake(enabled: boolean): void;
  cancelShutdown(): void;
  signOut(): void;
  quit(): void;
}

type TrayStatus = 'online' | 'offline' | 'paused';

export function statusLabel(snapshot: AgentSnapshot): string {
  if (snapshot.phase !== 'ready') return 'Not signed in';
  if (snapshot.paused) return 'Paused: remote control is off';
  switch (snapshot.connection) {
    case 'online':
      return snapshot.paired ? 'Online: ready' : 'Online: waiting for your phone';
    case 'connecting':
      return 'Connecting…';
    case 'offline':
      return 'Offline: reconnecting…';
    case 'stopped':
      return 'Offline';
  }
}

function trayStatus(snapshot: AgentSnapshot): TrayStatus {
  if (snapshot.phase === 'ready' && snapshot.paused) return 'paused';
  return snapshot.phase === 'ready' && snapshot.connection === 'online' ? 'online' : 'offline';
}

function minutesLeft(at: number): string {
  const minutes = Math.max(0, Math.ceil((at - Date.now()) / 60_000));
  if (minutes > 120) return `at ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  return minutes <= 1 ? 'in under a minute' : `in ${minutes} min`;
}

const SCHEDULED_LABEL = { shutdown: 'shutdown', restart: 'restart', sleep: 'sleep' } as const;

export class AppTray {
  private readonly tray: Tray;
  private readonly icons: Record<TrayStatus, NativeImage>;
  private last: AgentSnapshot | null = null;

  constructor(private readonly actions: TrayActions) {
    if (process.platform === 'darwin') {
      // Template images adapt to the light/dark menu bar automatically.
      const template = nativeImage.createFromPath(paths.trayIcon('trayTemplate.png'));
      template.setTemplateImage(true);
      this.icons = { online: template, offline: template, paused: template };
    } else {
      this.icons = {
        online: nativeImage.createFromPath(paths.trayIcon('tray-online.png')),
        offline: nativeImage.createFromPath(paths.trayIcon('tray-offline.png')),
        paused: nativeImage.createFromPath(paths.trayIcon('tray-paused.png')),
      };
    }
    this.tray = new Tray(this.icons.offline);
    this.tray.setToolTip('PC Remote');
    if (process.platform === 'win32') this.tray.on('click', () => actions.open());
  }

  /** Re-renders the menu (cheap; also refreshes the "cancel in N min" label). */
  update(next?: AgentSnapshot): void {
    const snapshot = next ?? this.last;
    if (!snapshot) return;
    this.last = snapshot;
    const status = statusLabel(snapshot);
    this.tray.setImage(this.icons[trayStatus(snapshot)]);
    this.tray.setToolTip(`PC Remote: ${status}`);
    const ready = snapshot.phase === 'ready';
    const menu = Menu.buildFromTemplate([
      { label: `PC Remote: ${status}`, enabled: false },
      ...(snapshot.deviceName ? [{ label: snapshot.deviceName, enabled: false }] : []),
      ...(snapshot.dryRun ? [{ label: 'Dry-run mode: commands are only logged', enabled: false }] : []),
      { type: 'separator' },
      { label: 'Open PC Remote', click: () => this.actions.open() },
      {
        label: 'Pause remote control',
        type: 'checkbox',
        checked: snapshot.paused,
        enabled: ready,
        click: (item) => this.actions.setPaused(item.checked),
      },
      ...(snapshot.features.includes('keep_awake')
        ? [
            {
              label: 'Keep this PC awake',
              type: 'checkbox' as const,
              checked: snapshot.keepAwake,
              click: (item: Electron.MenuItem) => this.actions.setKeepAwake(item.checked),
            },
          ]
        : []),
      ...(snapshot.scheduled !== null
        ? [
            {
              label: `Cancel scheduled ${SCHEDULED_LABEL[snapshot.scheduled.action]} (${minutesLeft(snapshot.scheduled.at)})`,
              click: () => this.actions.cancelShutdown(),
            },
          ]
        : []),
      { type: 'separator' },
      { label: 'Log out of this PC…', enabled: ready, click: () => this.actions.signOut() },
      { label: 'Quit PC Remote', click: () => this.actions.quit() },
    ]);
    this.tray.setContextMenu(menu);
  }

  destroy(): void {
    this.tray.destroy();
  }
}
