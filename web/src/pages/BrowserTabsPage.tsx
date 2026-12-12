/**
 * "Browser tabs": a read-only list of the tabs open on the PC, grouped by window.
 *
 * Opt-in: it only works after the owner switched it on in PC Remote on the PC itself (this app
 * has no way to do that), it needs the passcode, and the PC shows a notification every time the
 * tabs are viewed. The titles are delivered live and never stored on the server.
 */
import { type BrowserWindow, type CommandDto, type DeviceDto, isFinalStatus, TABS_OFF_MESSAGE } from '@pc-remote/shared';
import { Eye, PanelsTopLeft, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { ApiError } from '../api/client.ts';
import { ErrorMessage, Spinner, TopBar } from '../components/common.tsx';
import { errorText } from '../lib/errors.ts';
import { haptics } from '../lib/haptics.ts';
import { useNow, useServices, useStore } from '../state/app.tsx';
import { DeviceMissing } from './DevicePage.tsx';
import { availability, FeatureNote } from './deviceFeatures.tsx';
import { lockStateOf, PasscodeGate, PasscodeSetupNeeded, UnlockedChip } from './passcode.tsx';

export function BrowserTabsPage() {
  const { id = '' } = useParams();
  const device = useStore((s) => s.devices[id]);
  if (!device) return <DeviceMissing />;
  return <BrowserTabs key={device.id} device={device} />;
}

const BROWSER_COLOR: Record<BrowserWindow['browser'], string> = {
  Chrome: 'chrome',
  Edge: 'edge',
  Brave: 'brave',
  Firefox: 'firefox',
};

function BrowserTabs({ device }: { device: DeviceDto }) {
  const { api, store } = useServices();
  const now = useNow(1000);
  const unlock = useStore((s) => s.unlocks[device.id]);
  const commands = useStore((s) => s.commands[device.id]);
  const [commandId, setCommandId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lockState = lockStateOf(device, unlock, now);
  const command: CommandDto | null = commandId ? (commands?.find((c) => c.id === commandId) ?? null) : null;

  // The unlock ends after 5 minutes: ask for the passcode again then.
  useEffect(() => {
    if (!unlock) return;
    const timer = window.setTimeout(() => store.clearUnlock(device.id), Math.max(0, unlock.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [unlock, store, device.id]);

  const load = async () => {
    setSending(true);
    setError(null);
    try {
      const created = await api.sendCommand(device.id, { type: 'list_tabs', params: {} }, store.getState().unlocks[device.id]?.token);
      store.upsertCommand(created);
      setCommandId(created.id);
    } catch (err) {
      haptics.error();
      if (err instanceof ApiError && err.code === 'unlock_required') store.clearUnlock(device.id);
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };

  const supported = availability(device, 'browser_tabs');
  let body: React.ReactNode;
  if (supported !== 'ok') {
    body = <FeatureNote state={supported} what="Browser tabs" />;
  } else if (!device.tabsSharing) {
    body = (
      <p className="notice info">
        <Eye size={16} aria-hidden="true" />
        <span>{TABS_OFF_MESSAGE}</span>
      </p>
    );
  } else if (lockState === 'locked') {
    body = <PasscodeGate device={device} />;
  } else if (lockState === 'setup_needed' || !device.passcode?.set) {
    body = <PasscodeSetupNeeded device={device} />;
  } else {
    body = <TabsResult command={command} sending={sending} disabled={!device.online} onLoad={() => void load()} />;
  }

  return (
    <>
      <TopBar
        title="Browser tabs"
        back={`/devices/${device.id}`}
        actions={lockState === 'unlocked' && unlock ? <UnlockedChip deviceId={device.id} expiresAt={unlock.expiresAt} /> : null}
      />
      <main className="page tabs-page">
        <section className="card stack">
          <div className="card-head">
            <h2 className="row-center">
              <PanelsTopLeft size={20} aria-hidden="true" /> {device.name}
            </h2>
          </div>
          <p className="muted small">
            A read-only list of the tabs open in Chrome, Edge, Brave and Firefox on this PC. It is read from the browser
            windows (best effort), so some tabs may be missing. The PC shows a notification every time you look, and the
            list is not kept anywhere.
          </p>
          <ErrorMessage>{error}</ErrorMessage>
        </section>
        {body}
      </main>
    </>
  );
}

function TabsResult({
  command,
  sending,
  disabled,
  onLoad,
}: {
  command: CommandDto | null;
  sending: boolean;
  disabled: boolean;
  onLoad: () => void;
}) {
  const waiting = sending || (command !== null && !isFinalStatus(command.status));
  const result = command?.status === 'succeeded' && command.result?.kind === 'tabs' ? command.result : null;
  return (
    <section className="card stack" aria-label="Open tabs">
      <div className="card-head">
        <h3 className="label">{result ? `${result.count} open tab${result.count === 1 ? '' : 's'}` : 'Open tabs'}</h3>
        <button type="button" className="btn primary small" onClick={onLoad} disabled={disabled || waiting} data-haptic>
          <RefreshCw size={15} aria-hidden="true" className={waiting ? 'spin' : undefined} /> {result ? 'Refresh' : 'Show open tabs'}
        </button>
      </div>
      {disabled ? <p className="muted small">The PC is offline.</p> : null}
      {waiting ? (
        <p className="muted small row-center">
          <Spinner label="Reading the tabs on the PC" /> Reading the tabs on the PC…
        </p>
      ) : null}
      {command?.status === 'failed' || command?.status === 'expired' ? <ErrorMessage>{command.error ?? 'Could not read the tabs.'}</ErrorMessage> : null}
      {result?.redacted ? <p className="muted small">The list is not kept after it was shown. Refresh to see it again.</p> : null}
      {result && !result.redacted && result.windows.length === 0 ? <p className="muted small">No browser windows are open on the PC.</p> : null}
      {result && result.method === 'titles' && result.windows.length > 0 ? (
        <p className="notice info small">Only the window titles could be read, so each window shows its current tab.</p>
      ) : null}
      {result?.windows.map((window, index) => (
        <div key={`${window.browser}-${index}`} className="tab-window">
          <div className="tab-window-head">
            <span className={`browser-dot ${BROWSER_COLOR[window.browser]}`} aria-hidden="true" />
            <strong>{window.browser}</strong>
            <span className="muted small">
              {window.tabs.length} tab{window.tabs.length === 1 ? '' : 's'}
            </span>
          </div>
          <ul className="tab-list">
            {window.tabs.map((tab, tabIndex) => (
              <li key={tabIndex} className={tab.active ? 'tab-item active' : 'tab-item'}>
                <span className="tab-title">{tab.title}</span>
                {tab.active ? <span className="badge">Showing</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
