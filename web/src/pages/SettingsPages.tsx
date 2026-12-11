import { DEVICE_NAME_MAX_LENGTH, type DeviceDto, deviceNameSchema, firstIssueMessage } from '@pc-remote/shared';
import { ChevronRight, Info, Laptop, LogOut, Palette, PencilLine, Plus, Smartphone, Unlink, UserRound } from 'lucide-react';
import { type FormEvent, useCallback, useId, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorMessage, OsIcon, Section, StatusDot, TopBar } from '../components/common.tsx';
import { errorText } from '../lib/errors.ts';
import { platformLabel, relativeTime } from '../lib/format.ts';
import { haptics } from '../lib/haptics.ts';
import { type Theme, useTheme } from '../lib/theme.ts';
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
      haptics.success();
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
          <div className="section-head">
            <span className="section-icon" aria-hidden="true">
              <PencilLine size={18} />
            </span>
            <h2>Name</h2>
          </div>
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
          <button type="submit" className="btn primary wide" disabled={saving || name.trim() === device.name} data-haptic>
            {saving ? 'Saving…' : 'Save name'}
          </button>
        </form>

        <Section icon={<Info size={18} />} title="Details">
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
        </Section>

        <Section icon={<Unlink size={18} />} title="Unpair this PC" className="danger-zone">
          <p className="muted">
            The PC is disconnected and signed out of PC Remote right away, and its access is revoked. To control it again,
            sign in on the PC and pair it again.
          </p>
          <button type="button" className="btn danger wide" onClick={() => setConfirmUnpair(true)} data-haptic>
            Unpair {device.name}
          </button>
        </Section>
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

// ----- App settings: account, appearance and sessions ----------------------------------

const THEMES: { value: Theme; label: string }[] = [
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
];

function AppearanceSection() {
  const [theme, setTheme] = useTheme();
  const name = useId();
  return (
    <Section icon={<Palette size={18} />} title="Appearance">
      <fieldset className="segmented" aria-label="Theme">
        {THEMES.map((option) => (
          <label key={option.value} className={theme === option.value ? 'selected' : ''}>
            <input type="radio" name={name} value={option.value} checked={theme === option.value} onChange={() => setTheme(option.value)} />
            {option.label}
          </label>
        ))}
      </fieldset>
    </Section>
  );
}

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
        <Section icon={<UserRound size={18} />} title="Account">
          <div>
            <p className="muted small">Signed in as</p>
            <p className="account-email">{user?.email}</p>
          </div>
        </Section>

        <AppearanceSection />

        <Section icon={<Laptop size={18} />} title="My PCs">
          {devices.length === 0 ? (
            <p className="muted">No PCs paired yet.</p>
          ) : (
            <ul className="settings-list">
              {devices.map((device) => (
                <li key={device.id}>
                  <Link to={`/devices/${device.id}/settings`} className="settings-row" data-haptic>
                    <OsIcon platform={device.platform} size={18} />
                    <span className="grow">{device.name}</span>
                    <StatusDot online={device.online} paused={device.paused} />
                    <span className="muted small">Rename or unpair</span>
                    <ChevronRight size={16} className="chevron" aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <Link to="/pair" className="btn secondary wide" data-haptic>
            <Plus size={18} aria-hidden="true" /> Pair a PC
          </Link>
        </Section>

        <Section icon={<LogOut size={18} />} title="Sessions">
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
        </Section>

        <Section icon={<Smartphone size={18} />} title="Install on your phone">
          <p className="muted">
            Use your browser&apos;s <strong>Add to Home Screen</strong> or <strong>Install app</strong> option to open PC
            Remote like a regular app.
          </p>
        </Section>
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
