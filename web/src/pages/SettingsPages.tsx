import { DEVICE_NAME_MAX_LENGTH, type DeviceDto, deviceNameSchema, firstIssueMessage } from '@pc-remote/shared';
import { type FormEvent, useCallback, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorMessage, StatusDot, TopBar } from '../components/common.tsx';
import { errorText } from '../lib/errors.ts';
import { platformLabel, relativeTime } from '../lib/format.ts';
import { useAuth, useNow, useServices, useStore } from '../state/app.tsx';
import { DeviceMissing } from './DevicePage.tsx';

function formatDate(iso: string | null): string {
  return iso ? new Date(iso).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) : '–';
}

// ----- Settings for one PC: rename, details, unpair -------------------------------------

export function DeviceSettingsPage() {
  const { id = '' } = useParams();
  const device = useStore((s) => s.devices[id]);
  if (!device) return <DeviceMissing />;
  return <DeviceSettings key={device.id} device={device} />;
}

function DeviceSettings({ device }: { device: DeviceDto }) {
  const { api, store } = useServices();
  const navigate = useNavigate();
  const now = useNow();
  const [name, setName] = useState(device.name);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmUnpair, setConfirmUnpair] = useState(false);
  const [unpairing, setUnpairing] = useState(false);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSaved(false);
    const parsed = deviceNameSchema.safeParse(name);
    if (!parsed.success) {
      setError(firstIssueMessage(parsed.error));
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const updated = await api.renameDevice(device.id, parsed.data);
      store.upsertDevice(updated);
      setName(updated.name);
      setSaved(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const unpair = async () => {
    setUnpairing(true);
    try {
      await api.unpairDevice(device.id);
      void navigate('/', { replace: true });
      store.removeDevice(device.id);
    } catch (err) {
      setError(errorText(err));
      setUnpairing(false);
      setConfirmUnpair(false);
    }
  };
  const cancelUnpair = useCallback(() => setConfirmUnpair(false), []);

  return (
    <>
      <TopBar title="PC settings" back={`/devices/${device.id}`} />
      <main className="page">
        <form className="card form" onSubmit={(event) => void save(event)} noValidate>
          <h2>Name</h2>
          <label className="field">
            <span>PC name</span>
            <input
              value={name}
              maxLength={DEVICE_NAME_MAX_LENGTH}
              onChange={(event) => {
                setName(event.target.value);
                setSaved(false);
              }}
            />
          </label>
          <ErrorMessage>{error}</ErrorMessage>
          {saved ? (
            <p className="success-text" role="status">
              Name saved.
            </p>
          ) : null}
          <button type="submit" className="btn primary wide" disabled={saving || name.trim() === device.name}>
            {saving ? 'Saving…' : 'Save name'}
          </button>
        </form>

        <section className="card">
          <h2>Details</h2>
          <dl className="details">
            <dt>Status</dt>
            <dd>
              <StatusDot online={device.online} paused={device.paused} />{' '}
              {device.online ? 'Online' : `Offline · last seen ${relativeTime(device.lastSeenAt, now)}`}
            </dd>
            <dt>System</dt>
            <dd>
              {platformLabel(device.platform)}
              {device.osVersion ? ` · ${device.osVersion}` : ''}
            </dd>
            <dt>Computer name</dt>
            <dd>{device.hostname}</dd>
            <dt>Agent version</dt>
            <dd>{device.agentVersion ?? '–'}</dd>
            <dt>Paired</dt>
            <dd>{formatDate(device.pairedAt)}</dd>
          </dl>
        </section>

        <section className="card danger-zone">
          <h2>Unpair this PC</h2>
          <p className="muted">
            The PC is disconnected and signed out of PC Remote right away, and its access is revoked. To control it again,
            sign in on the PC and pair it again.
          </p>
          <button type="button" className="btn danger wide" onClick={() => setConfirmUnpair(true)}>
            Unpair {device.name}
          </button>
        </section>
      </main>
      <ConfirmDialog
        open={confirmUnpair}
        title={`Unpair ${device.name}?`}
        description="It will be disconnected immediately and can no longer be controlled from this account until it is paired again."
        confirmLabel="Unpair"
        busy={unpairing}
        onConfirm={() => void unpair()}
        onCancel={cancelUnpair}
      />
    </>
  );
}

// ----- App settings: account and sessions -----------------------------------------------

export function SettingsPage() {
  const { api } = useServices();
  const { user } = useAuth();
  const navigate = useNavigate();
  const deviceMap = useStore((s) => s.devices);
  const devices = useMemo(() => Object.values(deviceMap).sort((a, b) => a.name.localeCompare(b.name)), [deviceMap]);
  const [busy, setBusy] = useState<'logout' | 'logout_all' | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const logout = async () => {
    setBusy('logout');
    try {
      await api.logout();
    } catch {
      // The local session is cleared even when the server cannot be reached.
    }
    void navigate('/login', { replace: true });
  };

  const logoutAll = async () => {
    setBusy('logout_all');
    try {
      await api.logoutAll();
      void navigate('/login', { replace: true });
    } catch (err) {
      setError(errorText(err));
      setBusy(null);
      setConfirmAll(false);
    }
  };
  const cancelAll = useCallback(() => setConfirmAll(false), []);

  return (
    <>
      <TopBar title="Settings" back="/" />
      <main className="page">
        <section className="card">
          <h2>Account</h2>
          <p className="muted">Signed in as</p>
          <p className="account-email">{user?.email}</p>
        </section>

        <section className="card">
          <h2>My PCs</h2>
          {devices.length === 0 ? (
            <p className="muted">No PCs paired yet.</p>
          ) : (
            <ul className="settings-list">
              {devices.map((device) => (
                <li key={device.id}>
                  <Link to={`/devices/${device.id}/settings`} className="settings-row">
                    <StatusDot online={device.online} paused={device.paused} />
                    <span>{device.name}</span>
                    <span className="muted small">Rename or unpair ›</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <Link to="/pair" className="btn secondary wide">
            Pair a PC
          </Link>
        </section>

        <section className="card">
          <h2>Sessions</h2>
          <ErrorMessage>{error}</ErrorMessage>
          <button type="button" className="btn secondary wide" onClick={() => void logout()} disabled={busy !== null}>
            {busy === 'logout' ? 'Logging out…' : 'Log out'}
          </button>
          <button type="button" className="btn danger-outline wide" onClick={() => setConfirmAll(true)} disabled={busy !== null}>
            Log out of all sessions
          </button>
          <p className="hint">
            Signs this account out on every phone and browser. Your PCs stay paired and connected.
          </p>
        </section>

        <section className="card">
          <h2>Install on your phone</h2>
          <p className="muted">
            Use your browser&apos;s <strong>Add to Home Screen</strong> or <strong>Install app</strong> option to open PC
            Remote like a regular app.
          </p>
        </section>
      </main>
      <ConfirmDialog
        open={confirmAll}
        title="Log out of all sessions?"
        description="Every phone and browser signed in to this account is signed out, including this one."
        confirmLabel="Log out everywhere"
        busy={busy === 'logout_all'}
        onConfirm={() => void logoutAll()}
        onCancel={cancelAll}
      />
    </>
  );
}
