import {
  COMMAND_TTL_SECONDS,
  type CommandDto,
  type CommandRequest,
  type DeviceDto,
  firstIssueMessage,
  httpUrlSchema,
  isFinalStatus,
  MESSAGE_MAX_LENGTH,
  messageTextSchema,
  SHUTDOWN_DELAYS_SECONDS,
  type ShutdownDelaySeconds,
  type SystemStats,
  type SystemStatus,
  VOLUME_STEP_DEFAULT,
} from '@pc-remote/shared';
import { type FormEvent, type ReactNode, useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { CommandStatusBadge, ErrorMessage, LiveIndicator, Spinner, StatusDot, TopBar } from '../components/common.tsx';
import { Icon, type IconName } from '../components/Icon.tsx';
import { errorText } from '../lib/errors.ts';
import {
  commandLabel,
  commandOutcome,
  formatBytes,
  formatPercent,
  formatUptime,
  platformLabel,
  relativeTime,
  timeOfDay,
} from '../lib/format.ts';
import { useNow, useServices, useStore } from '../state/app.tsx';

const NO_COMMANDS: CommandDto[] = [];
const HISTORY_SIZE = 20;

type Send = (request: CommandRequest) => Promise<boolean>;

/** The newest system_status result in the history (newest first), if any. */
function latestStatusOf(commands: CommandDto[]): { at: string; status: SystemStatus } | null {
  for (const command of commands) {
    const result = command.result;
    if (command.status === 'succeeded' && result?.kind === 'status') {
      return { at: command.completedAt ?? command.createdAt, status: result.status };
    }
  }
  return null;
}

/** The newest volume reported by the PC, if any. */
function lastVolumeOf(commands: CommandDto[]): { level: number | null; muted: boolean | null } | null {
  for (const command of commands) {
    const result = command.result;
    if (command.status === 'succeeded' && result?.kind === 'volume') return { level: result.level, muted: result.muted };
  }
  return null;
}
type PowerDialog = 'shutdown' | 'restart' | 'log_off' | null;

/** Wrapper that resolves the device from the URL; the control panel needs a device. */
export function DevicePage() {
  const { id = '' } = useParams();
  const device = useStore((s) => s.devices[id]);
  if (!device) return <DeviceMissing />;
  return <DeviceControl key={device.id} device={device} />;
}

export function DeviceMissing() {
  const loaded = useStore((s) => s.devicesLoaded);
  const loadError = useStore((s) => s.loadError);
  return (
    <>
      <TopBar title="PC" back="/" />
      <main className="page">
        {loaded ? (
          <section className="card">
            <h2>PC not found</h2>
            <p className="muted">It may have been unpaired.</p>
            <Link to="/" className="btn primary wide">
              Back to my PCs
            </Link>
          </section>
        ) : loadError ? (
          <ErrorMessage>{loadError}</ErrorMessage>
        ) : (
          <div className="center-block">
            <Spinner />
          </div>
        )}
      </main>
    </>
  );
}

function ActionButton({
  icon,
  label,
  onClick,
  disabled,
  tone = 'default',
  ariaLabel,
}: {
  icon: IconName;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  tone?: 'default' | 'danger';
  ariaLabel?: string;
}) {
  return (
    <button type="button" className={`action ${tone}`} onClick={onClick} disabled={disabled} aria-label={ariaLabel}>
      <Icon name={icon} size={28} />
      <span>{label}</span>
    </button>
  );
}

function Bar({ percent }: { percent: number | null }) {
  const value = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  const level = value >= 90 ? 'high' : value >= 70 ? 'mid' : 'low';
  return (
    <div className="bar" aria-hidden="true">
      <span className={`bar-fill ${level}`} style={{ width: `${value}%` }} />
    </div>
  );
}

function Stat({ label, value, sub, percent }: { label: string; value: string; sub?: string; percent?: number | null }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <strong className="stat-value">{value}</strong>
      {percent !== undefined ? <Bar percent={percent} /> : null}
      {sub ? <span className="stat-sub">{sub}</span> : null}
    </div>
  );
}

function batteryText(stats: SystemStats | null): { value: string; sub?: string } {
  if (!stats) return { value: '–' };
  if (!stats.battery) return { value: 'None', sub: 'No battery' };
  const sub = stats.battery.charging === null ? undefined : stats.battery.charging ? 'Charging' : 'On battery';
  return { value: formatPercent(stats.battery.percent), ...(sub ? { sub } : {}) };
}

function StatsGrid({ stats, online }: { stats: SystemStats | null; online: boolean }) {
  const battery = batteryText(stats);
  return (
    <div className={`stats${online ? '' : ' stale'}`} aria-label={online ? 'Live status' : 'Last known status'}>
      <Stat label="CPU" value={formatPercent(stats?.cpuPercent)} percent={stats?.cpuPercent ?? null} />
      <Stat
        label="RAM"
        value={formatPercent(stats?.memoryPercent)}
        percent={stats?.memoryPercent ?? null}
        {...(stats ? { sub: `${formatBytes(stats.memoryUsedBytes)} of ${formatBytes(stats.memoryTotalBytes)}` } : {})}
      />
      <Stat label="Battery" value={battery.value} {...(battery.sub ? { sub: battery.sub } : {})} />
      <Stat label="Uptime" value={stats ? formatUptime(stats.uptimeSeconds) : '–'} />
    </div>
  );
}

function SystemDetails({ status, at }: { status: SystemStatus; at: string }) {
  const battery = batteryText(status);
  return (
    <section className="card">
      <div className="card-head">
        <h2>System details</h2>
        <span className="muted small">as of {timeOfDay(at)}</span>
      </div>
      <dl className="details">
        <dt>System</dt>
        <dd>
          {status.osName} {status.osVersion}
        </dd>
        <dt>Computer name</dt>
        <dd>{status.hostname}</dd>
        <dt>Processor</dt>
        <dd>
          {status.cpuModel} · {status.cpuCores} cores · {status.arch}
        </dd>
        <dt>Memory</dt>
        <dd>
          {formatBytes(status.memoryUsedBytes)} of {formatBytes(status.memoryTotalBytes)} used
        </dd>
        <dt>Battery</dt>
        <dd>
          {battery.value}
          {battery.sub && battery.value !== 'None' ? ` · ${battery.sub}` : ''}
        </dd>
        <dt>Uptime</dt>
        <dd>{formatUptime(status.uptimeSeconds)}</dd>
        <dt>Agent</dt>
        <dd>
          {status.agentVersion}
          {status.dryRun ? ' · dry run' : ''}
        </dd>
      </dl>
      {status.disks.length > 0 ? (
        <ul className="disks" aria-label="Disks">
          {status.disks.map((disk) => {
            const used = disk.totalBytes > 0 ? ((disk.totalBytes - disk.freeBytes) / disk.totalBytes) * 100 : 0;
            return (
              <li key={disk.mount}>
                <div className="disk-head">
                  <span>{disk.mount}</span>
                  <span className="muted small">
                    {formatBytes(disk.freeBytes)} free of {formatBytes(disk.totalBytes)}
                  </span>
                </div>
                <Bar percent={used} />
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

function ScreenshotView({ command }: { command: CommandDto }) {
  const { api } = useServices();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ready = command.status === 'succeeded';

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    api.getScreenshot(command.id).then(
      (blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      },
      (err: unknown) => {
        if (!cancelled) setError(errorText(err));
      },
    );
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [api, command.id, ready]);

  if (command.status === 'pending' || command.status === 'delivered') {
    return (
      <div className="shot-placeholder">
        <Spinner label="Capturing the screen" /> Capturing the screen…
      </div>
    );
  }
  if (command.status !== 'succeeded') {
    return <ErrorMessage>{command.error ?? 'The screenshot could not be taken.'}</ErrorMessage>;
  }
  if (error) return <ErrorMessage>{error}</ErrorMessage>;
  if (!url) {
    return (
      <div className="shot-placeholder">
        <Spinner label="Loading the screenshot" /> Loading…
      </div>
    );
  }
  const extension = command.result?.kind === 'screenshot' && command.result.mime === 'image/png' ? 'png' : 'jpg';
  return (
    <figure className="shot">
      <a href={url} target="_blank" rel="noopener noreferrer">
        <img src={url} alt={`Screenshot taken at ${timeOfDay(command.createdAt)}`} />
      </a>
      <figcaption>
        <span className="muted small">Taken at {timeOfDay(command.createdAt)}</span>
        <a href={url} download={`screenshot-${command.createdAt.slice(0, 19).replace(/[:T]/g, '-')}.${extension}`}>
          Save
        </a>
      </figcaption>
    </figure>
  );
}

function CommandFeedback({ command, online, onClose }: { command: CommandDto; online: boolean; onClose: () => void }) {
  const now = useNow(1000);
  const label = commandLabel(command);
  let tone: 'info' | 'success' | 'error' | 'warn';
  let text: string;
  switch (command.status) {
    case 'pending': {
      const left = Math.max(0, Math.ceil((Date.parse(command.expiresAt) - now) / 1000));
      tone = online ? 'info' : 'warn';
      text = online
        ? `${label}: sending to the PC…`
        : `${label}: the PC is offline. Waiting ${left} s for it to come online, then the command expires.`;
      break;
    }
    case 'delivered':
      tone = 'info';
      text = `${label}: running on the PC…`;
      break;
    case 'succeeded':
      tone = 'success';
      text = command.result?.kind === 'status' ? 'System status updated.' : commandOutcome(command);
      break;
    case 'failed':
      tone = 'error';
      text = `${label} failed: ${command.error ?? 'unknown error'}`;
      break;
    case 'expired':
      tone = 'warn';
      text = `${label} expired: ${command.error ?? `the PC did not come online within ${COMMAND_TTL_SECONDS} seconds.`} Nothing was done.`;
      break;
  }
  return (
    <div className={`toast ${tone}`} role="status" aria-live="polite">
      <span>{text}</span>
      <button type="button" className="toast-close" onClick={onClose} aria-label="Dismiss">
        ×
      </button>
    </div>
  );
}

function MessageForm({ disabled, send }: { disabled: boolean; send: Send }) {
  const inputId = useId();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = messageTextSchema.safeParse(text);
    if (!parsed.success) {
      setError(firstIssueMessage(parsed.error));
      return;
    }
    setError(null);
    if (await send({ type: 'show_message', params: { text: parsed.data } })) setText('');
  };
  return (
    <form className="form compact" onSubmit={(event) => void submit(event)} noValidate>
      <label className="field" htmlFor={inputId}>
        <span>Show a message on the PC</span>
      </label>
      <textarea
        id={inputId}
        rows={2}
        maxLength={MESSAGE_MAX_LENGTH}
        value={text}
        placeholder="Dinner is ready!"
        onChange={(event) => setText(event.target.value)}
      />
      <div className="form-row">
        <span className="muted small">
          {text.length}/{MESSAGE_MAX_LENGTH}
        </span>
        <button type="submit" className="btn secondary" disabled={disabled || text.trim().length === 0}>
          <Icon name="message" size={18} /> Send
        </button>
      </div>
      <ErrorMessage>{error}</ErrorMessage>
    </form>
  );
}

/** Adds https:// when no scheme was typed ("example.com"); validation still rejects non-http(s). */
export function withDefaultScheme(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '' || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function UrlForm({ disabled, send }: { disabled: boolean; send: Send }) {
  const inputId = useId();
  const [url, setUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = httpUrlSchema.safeParse(withDefaultScheme(url));
    if (!parsed.success) {
      setError(firstIssueMessage(parsed.error));
      return;
    }
    setError(null);
    if (await send({ type: 'open_url', params: { url: parsed.data } })) setUrl('');
  };
  return (
    <form className="form compact" onSubmit={(event) => void submit(event)} noValidate>
      <label className="field" htmlFor={inputId}>
        <span>Open a web page on the PC</span>
      </label>
      <div className="form-row">
        <input
          id={inputId}
          type="url"
          inputMode="url"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="https://example.com"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
        />
        <button type="submit" className="btn secondary" disabled={disabled || url.trim().length === 0}>
          <Icon name="link" size={18} /> Open
        </button>
      </div>
      <ErrorMessage>{error}</ErrorMessage>
    </form>
  );
}

function VolumeControls({ disabled, send, commands }: { disabled: boolean; send: Send; commands: CommandDto[] }) {
  const sliderId = useId();
  const lastVolume = useMemo(() => lastVolumeOf(commands), [commands]);
  const [level, setLevel] = useState(50);
  return (
    <section className="card">
      <div className="card-head">
        <h2>Volume</h2>
        {lastVolume && lastVolume.level !== null ? (
          <span className="muted small">
            Now {lastVolume.level}%{lastVolume.muted ? ' · muted' : ''}
          </span>
        ) : null}
      </div>
      <div className="action-row">
        <ActionButton
          icon="volumeDown"
          label="Down"
          ariaLabel="Volume down"
          disabled={disabled}
          onClick={() => void send({ type: 'volume_down', params: { step: VOLUME_STEP_DEFAULT } })}
        />
        <ActionButton
          icon="mute"
          label="Mute"
          ariaLabel="Mute or unmute"
          disabled={disabled}
          onClick={() => void send({ type: 'volume_mute', params: { mode: 'toggle' } })}
        />
        <ActionButton
          icon="volumeUp"
          label="Up"
          ariaLabel="Volume up"
          disabled={disabled}
          onClick={() => void send({ type: 'volume_up', params: { step: VOLUME_STEP_DEFAULT } })}
        />
      </div>
      <form
        className="slider-row"
        onSubmit={(event) => {
          event.preventDefault();
          void send({ type: 'volume_set', params: { level } });
        }}
      >
        <label htmlFor={sliderId} className="sr-only">
          Volume level
        </label>
        <input
          id={sliderId}
          type="range"
          min={0}
          max={100}
          step={5}
          value={level}
          aria-valuetext={`${level}%`}
          onChange={(event) => setLevel(Number(event.target.value))}
        />
        <output htmlFor={sliderId}>{level}%</output>
        <button type="submit" className="btn secondary" disabled={disabled}>
          Set
        </button>
      </form>
    </section>
  );
}

function History({
  commands,
  error,
  onView,
}: {
  commands: CommandDto[];
  error: string | null;
  onView: (commandId: string) => void;
}) {
  return (
    <section className="card">
      <h2>Recent commands</h2>
      <ErrorMessage>{error}</ErrorMessage>
      {commands.length === 0 ? (
        <p className="muted">No commands yet.</p>
      ) : (
        <ul className="history" aria-label="Recent commands">
          {commands.map((command) => (
            <li key={command.id} className="history-item">
              <div className="history-main">
                <span className="history-label">{commandLabel(command)}</span>
                <CommandStatusBadge status={command.status} />
              </div>
              <div className="history-sub">
                <time dateTime={command.createdAt}>{timeOfDay(command.createdAt)}</time>
                <span className="history-outcome">{commandOutcome(command)}</span>
                {command.status === 'succeeded' && command.type === 'screenshot' ? (
                  <button type="button" className="link-btn" onClick={() => onView(command.id)}>
                    View
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const POWER_TEXT: Record<Exclude<PowerDialog, null | 'shutdown'>, { title: string; body: string; confirm: string }> = {
  restart: {
    title: 'Restart',
    body: 'The PC shows a 10-second warning with a Cancel button, then restarts. Unsaved work may be lost.',
    confirm: 'Restart',
  },
  log_off: {
    title: 'Log off',
    body: 'The PC shows a 10-second warning with a Cancel button, then signs the current user out. Unsaved work may be lost.',
    confirm: 'Log off',
  },
};

function delayLabel(seconds: ShutdownDelaySeconds): string {
  return seconds === 0 ? 'Now' : `In ${seconds / 60} min`;
}

function DeviceControl({ device }: { device: DeviceDto }) {
  const { api, store } = useServices();
  const deviceId = device.id;
  const commands = useStore((s) => s.commands[deviceId] ?? NO_COMMANDS);
  const live = useStore((s) => s.live);
  const now = useNow();
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [lastSentId, setLastSentId] = useState<string | null>(null);
  const [toastOpen, setToastOpen] = useState(false);
  const [dialog, setDialog] = useState<PowerDialog>(null);
  const [delay, setDelay] = useState<ShutdownDelaySeconds>(0);
  const [shotId, setShotId] = useState<string | null>(null);
  const hasActive = commands.some((command) => !isFinalStatus(command.status));

  // Load the history when the page opens and again whenever the live socket (re)connects,
  // so that nothing that happened while disconnected is missed.
  useEffect(() => {
    let cancelled = false;
    api.listCommands(deviceId, HISTORY_SIZE).then(
      (list) => {
        if (cancelled) return;
        store.setCommands(deviceId, list);
        setHistoryError(null);
      },
      (err: unknown) => {
        if (!cancelled) setHistoryError(errorText(err, 'Could not load the command history.'));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, store, deviceId, live]);

  // Without the live socket, poll while a command is still in flight.
  useEffect(() => {
    if (live || !hasActive) return;
    const timer = window.setInterval(() => {
      api.listCommands(deviceId, HISTORY_SIZE).then(
        (list) => store.setCommands(deviceId, list),
        () => undefined,
      );
    }, 4000);
    return () => window.clearInterval(timer);
  }, [api, store, deviceId, live, hasActive]);

  const send = useCallback<Send>(
    async (request) => {
      setSending(true);
      setSendError(null);
      setToastOpen(true);
      try {
        const command = await api.sendCommand(deviceId, request);
        store.upsertCommand(command);
        setLastSentId(command.id);
        if (request.type === 'screenshot') setShotId(command.id);
        return true;
      } catch (err) {
        setSendError(errorText(err));
        return false;
      } finally {
        setSending(false);
      }
    },
    [api, store, deviceId],
  );

  const confirmPower = (request: CommandRequest) => {
    setDialog(null);
    void send(request);
  };
  const closeDialog = useCallback(() => setDialog(null), []);

  const latestStatus = useMemo(() => latestStatusOf(commands), [commands]);

  const lastSent = lastSentId ? (commands.find((c) => c.id === lastSentId) ?? null) : null;
  const shot = shotId ? (commands.find((c) => c.id === shotId) ?? null) : null;
  const paused = device.online && device.paused;
  const disabled = sending || paused;

  let toast: ReactNode = null;
  if (toastOpen && sendError) {
    toast = (
      <div className="toast error" role="alert">
        <span>{sendError}</span>
        <button type="button" className="toast-close" onClick={() => setToastOpen(false)} aria-label="Dismiss">
          ×
        </button>
      </div>
    );
  } else if (toastOpen && lastSent) {
    toast = <CommandFeedback command={lastSent} online={device.online} onClose={() => setToastOpen(false)} />;
  }

  return (
    <>
      <TopBar
        title={device.name}
        back="/"
        actions={
          <>
            <LiveIndicator live={live} />
            <Link to={`/devices/${deviceId}/settings`} className="icon-btn" aria-label="PC settings">
              <Icon name="settings" />
            </Link>
          </>
        }
      />
      <main className="page with-toast">
        <section className="card device-status">
          <div className="device-status-head">
            <StatusDot online={device.online} paused={device.paused} />
            <div>
              <strong>{device.online ? (device.paused ? 'Online · remote control paused' : 'Online') : 'Offline'}</strong>
              <p className="muted small">
                {platformLabel(device.platform)}
                {device.osVersion ? ` · ${device.osVersion}` : ''} ·{' '}
                {device.online ? 'connected' : `last seen ${relativeTime(device.lastSeenAt, now)}`}
              </p>
            </div>
          </div>
          <StatsGrid stats={device.stats} online={device.online} />
          {!device.online ? (
            <p className="notice warn">
              This PC is offline. A command waits up to {COMMAND_TTL_SECONDS} seconds for it to come online; after that it
              expires and never runs.
            </p>
          ) : null}
          {paused ? (
            <p className="notice warn">
              Remote control is paused on this PC. It can be resumed from the PC Remote window or tray icon on the PC.
            </p>
          ) : null}
          {device.dryRun ? (
            <p className="notice info">
              Dry-run mode: this PC logs what it would do instead of doing it (development build).
            </p>
          ) : null}
        </section>

        <section className="card">
          <h2>Power</h2>
          <div className="action-grid">
            <ActionButton
              icon="power"
              label="Shut down"
              tone="danger"
              disabled={disabled}
              onClick={() => {
                setDelay(0);
                setDialog('shutdown');
              }}
            />
            <ActionButton icon="restart" label="Restart" tone="danger" disabled={disabled} onClick={() => setDialog('restart')} />
            <ActionButton icon="logOff" label="Log off" tone="danger" disabled={disabled} onClick={() => setDialog('log_off')} />
            <ActionButton
              icon="sleep"
              label="Sleep"
              disabled={disabled}
              onClick={() => void send({ type: 'sleep', params: {} })}
            />
            <ActionButton icon="lock" label="Lock" disabled={disabled} onClick={() => void send({ type: 'lock', params: {} })} />
            <ActionButton
              icon="cancel"
              label="Cancel shutdown"
              disabled={disabled}
              onClick={() => void send({ type: 'cancel_shutdown', params: {} })}
            />
          </div>
        </section>

        <VolumeControls disabled={disabled} send={send} commands={commands} />

        <section className="card">
          <h2>Screen</h2>
          <div className="action-row">
            <ActionButton
              icon="camera"
              label="Screenshot"
              disabled={disabled}
              onClick={() => void send({ type: 'screenshot', params: {} })}
            />
            <ActionButton
              icon="refresh"
              label="System status"
              disabled={disabled}
              onClick={() => void send({ type: 'system_status', params: {} })}
            />
          </div>
          {shot ? <ScreenshotView key={shot.id} command={shot} /> : null}
          <MessageForm disabled={disabled} send={send} />
          <UrlForm disabled={disabled} send={send} />
        </section>

        {latestStatus ? <SystemDetails status={latestStatus.status} at={latestStatus.at} /> : null}

        <History commands={commands} error={historyError} onView={setShotId} />
      </main>

      {toast}

      <ConfirmDialog
        open={dialog === 'shutdown'}
        title={`Shut down ${device.name}?`}
        description={
          delay === 0
            ? 'The PC shows a 10-second warning with a Cancel button, then shuts down. Unsaved work may be lost.'
            : `The PC shuts down in ${delay / 60} minute${delay === 60 ? '' : 's'}. You can cancel it from here or on the PC.`
        }
        confirmLabel={delay === 0 ? 'Shut down' : `Shut down in ${delay / 60} min`}
        onConfirm={() => confirmPower({ type: 'shutdown', params: { delaySeconds: delay } })}
        onCancel={closeDialog}
      >
        <fieldset className="delay-picker">
          <legend>When</legend>
          {SHUTDOWN_DELAYS_SECONDS.map((seconds) => (
            <label key={seconds} className={`chip${delay === seconds ? ' selected' : ''}`}>
              <input
                type="radio"
                name="shutdown-delay"
                value={seconds}
                checked={delay === seconds}
                onChange={() => setDelay(seconds)}
              />
              {delayLabel(seconds)}
            </label>
          ))}
        </fieldset>
        {!device.online ? <p className="notice warn">The PC is offline. If it does not come online within {COMMAND_TTL_SECONDS} seconds, nothing happens.</p> : null}
      </ConfirmDialog>

      {dialog === 'restart' || dialog === 'log_off' ? (
        <ConfirmDialog
          open
          title={`${POWER_TEXT[dialog].title} ${device.name}?`}
          description={POWER_TEXT[dialog].body}
          confirmLabel={POWER_TEXT[dialog].confirm}
          onConfirm={() => confirmPower({ type: dialog, params: {} })}
          onCancel={closeDialog}
        >
          {!device.online ? (
            <p className="notice warn">The PC is offline. If it does not come online within {COMMAND_TTL_SECONDS} seconds, nothing happens.</p>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </>
  );
}
