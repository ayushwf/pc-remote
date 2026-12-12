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
  UNLOCK_REQUIRED_MESSAGE,
  VOLUME_STEP_DEFAULT,
} from '@pc-remote/shared';
import {
  AppWindow,
  Camera,
  CircleCheck,
  Coffee,
  KeyRound,
  CircleExclamationPoint,
  CircleX,
  Clock,
  ExternalLink,
  Headphones,
  Info,
  Lock,
  LogOut,
  Moon,
  Power,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
  ShieldCheck,
  TriangleExclamationPoint,
  Volume1,
  Volume2,
  VolumeX,
  Wrench,
  X,
} from 'lucide-react';
import { type FormEvent, type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { ApiError } from '../api/client.ts';
import {
  CommandStatusBadge,
  EmptyState,
  ErrorMessage,
  LiveIndicator,
  OsIcon,
  Section,
  Spinner,
  StatusPill,
  TopBar,
} from '../components/common.tsx';
import { batteryTone, Gauge, loadTone } from '../components/Gauge.tsx';
import { HoldButton } from '../components/HoldButton.tsx';
import { errorText } from '../lib/errors.ts';
import {
  commandLabel,
  commandOutcome,
  formatBytes,
  formatPercent,
  formatUptime,
  formatUsage,
  platformLabel,
  relativeTime,
  timeOfDay,
} from '../lib/format.ts';
import { haptics } from '../lib/haptics.ts';
import { useNow, useServices, useStore } from '../state/app.tsx';
import {
  ActivityTimeline,
  Brightness,
  BrowserTabsLink,
  ClipboardForm,
  FindPcTile,
  isOldAgent,
  KeepAwakeSwitch,
  NowPlaying,
  OpenApps,
  ScheduledBanner,
  ScheduleForm,
} from './deviceFeatures.tsx';
import { lockStateOf, PasscodeGate, PasscodeSetupNeeded, UnlockedChip } from './passcode.tsx';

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
          <EmptyState
            icon={<CircleX size={38} />}
            title="PC not found"
            action={
              <Link to="/" className="btn primary wide">
                Back to my PCs
              </Link>
            }
          >
            <p className="muted">It may have been unpaired.</p>
          </EmptyState>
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

/** A simple tap action (sleep, lock, volume, …). */
function Tile({
  icon,
  label,
  sub,
  onClick,
  disabled,
  ariaLabel,
}: {
  icon: ReactNode;
  label: string;
  sub?: string;
  onClick: () => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      className="tile"
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel ?? (sub ? label : undefined)}
      data-haptic
    >
      {icon}
      <span>{label}</span>
      {sub ? <span className="tile-sub">{sub}</span> : null}
    </button>
  );
}

/** A large tap tile in the Power section (sleep, lock). */
function PowerTapTile({ icon, label, sub, onClick, disabled }: { icon: ReactNode; label: string; sub: string; onClick: () => void; disabled: boolean }) {
  return (
    <button type="button" className="power-tile" onClick={onClick} disabled={disabled} aria-label={label} data-haptic>
      <span className="tile-icon">{icon}</span>
      <span className="tile-label">{label}</span>
      <span className="tile-sub">{sub}</span>
    </button>
  );
}

function batteryText(stats: SystemStats | null): { value: string; sub?: string } {
  if (!stats) return { value: '–' };
  if (!stats.battery) return { value: 'None', sub: 'No battery' };
  const sub = stats.battery.charging === null ? undefined : stats.battery.charging ? 'Charging' : 'On battery';
  return { value: formatPercent(stats.battery.percent), ...(sub ? { sub } : {}) };
}

function StatsGauges({ stats, online, keepAwake }: { stats: SystemStats | null; online: boolean; keepAwake: boolean }) {
  const battery = batteryText(stats);
  return (
    <div className={online ? 'stats' : 'stats stale'} aria-label={online ? 'Live status' : 'Last known status'}>
      <div className="gauges">
        <Gauge label="CPU" percent={stats?.cpuPercent ?? null} display={formatPercent(stats?.cpuPercent)} tone={loadTone(stats?.cpuPercent)} />
        <Gauge
          label="RAM"
          percent={stats?.memoryPercent ?? null}
          display={formatPercent(stats?.memoryPercent)}
          sub={stats ? formatUsage(stats.memoryUsedBytes, stats.memoryTotalBytes) : undefined}
          tone={loadTone(stats?.memoryPercent)}
        />
        <Gauge
          label="Battery"
          percent={stats?.battery?.percent ?? null}
          display={battery.value}
          sub={battery.sub}
          tone={batteryTone(stats?.battery?.percent, stats?.battery?.charging)}
        />
      </div>
      <div className="hero-strip">
        <span className="uptime-chip">
          <Clock size={14} aria-hidden="true" /> Up <span>{stats ? formatUptime(stats.uptimeSeconds) : '–'}</span>
        </span>
        {keepAwake ? (
          <span className="uptime-chip awake">
            <Coffee size={14} aria-hidden="true" /> Kept awake
          </span>
        ) : null}
      </div>
    </div>
  );
}

function DeviceHero({ device, now, disabled, send }: { device: DeviceDto; now: number; disabled: boolean; send: Send }) {
  const paused = device.online && device.paused;
  return (
    <section className="card device-hero span-all" aria-label="Status">
      <div className="hero-top">
        <span className="os-badge">
          <OsIcon platform={device.platform} size={26} />
        </span>
        <div className="hero-title">
          <strong>{device.name}</strong>
          <span className="hero-meta">
            {platformLabel(device.platform)}
            {device.osVersion ? ` · ${device.osVersion}` : ''}
          </span>
        </div>
        <StatusPill online={device.online} paused={device.paused}>
          {device.online ? (device.paused ? 'Paused' : 'Online') : `Seen ${relativeTime(device.lastSeenAt, now)}`}
        </StatusPill>
      </div>
      <StatsGauges stats={device.stats} online={device.online} keepAwake={device.online && device.keepAwake} />
      <ScheduledBanner device={device} disabled={disabled} send={send} />
      {!device.online ? (
        <p className="notice warn">
          <TriangleExclamationPoint size={16} aria-hidden="true" />
          <span>
            This PC is offline. A command waits up to {COMMAND_TTL_SECONDS} seconds for it to come online; after that it
            expires and never runs.
          </span>
        </p>
      ) : null}
      {paused ? (
        <p className="notice warn">
          <TriangleExclamationPoint size={16} aria-hidden="true" />
          <span>Remote control is paused on this PC. It can be resumed from the PC Remote window or tray icon on the PC.</span>
        </p>
      ) : null}
      {device.dryRun ? (
        <p className="notice info">
          <Info size={16} aria-hidden="true" />
          <span>Dry-run mode: this PC logs what it would do instead of doing it (development build).</span>
        </p>
      ) : null}
      {device.features.includes('passcode') && device.passcode && !device.passcode.set && !device.passcode.required ? (
        <p className="notice info">
          <KeyRound size={16} aria-hidden="true" />
          <span>
            Tip: set a passcode in PC Remote on this PC. Then a stolen phone or password alone is not enough to control it.
          </span>
        </p>
      ) : null}
      {device.online && isOldAgent(device) ? (
        <p className="notice info">
          <Info size={16} aria-hidden="true" />
          <span>
            This PC runs an older PC Remote. Install the new version on the PC to get media controls, open apps, Find my
            PC, scheduling and the activity timeline.
          </span>
        </p>
      ) : null}
    </section>
  );
}

function delayLabel(seconds: ShutdownDelaySeconds): string {
  return seconds === 0 ? 'Now' : `In ${seconds / 60} min`;
}

function PowerSection({ device, disabled, send }: { device: DeviceDto; disabled: boolean; send: Send }) {
  const [delay, setDelay] = useState<ShutdownDelaySeconds>(0);
  const groupName = useId();
  return (
    <Section icon={<Power size={18} />} title="Power" className="power-card span-all">
      <fieldset className="segmented" aria-label="When to shut down">
        {SHUTDOWN_DELAYS_SECONDS.map((seconds) => (
          <label key={seconds} className={delay === seconds ? 'selected' : ''}>
            <input type="radio" name={groupName} value={seconds} checked={delay === seconds} onChange={() => setDelay(seconds)} />
            {delayLabel(seconds)}
          </label>
        ))}
      </fieldset>
      <div className="power-grid">
        <HoldButton
          label="Shut down"
          sublabel={delay === 0 ? 'Hold to confirm' : `Hold · in ${delay / 60} min`}
          icon={<Power size={26} aria-hidden="true" />}
          disabled={disabled}
          onConfirm={() => void send({ type: 'shutdown', params: { delaySeconds: delay } })}
        />
        <HoldButton
          label="Restart"
          icon={<RotateCcw size={26} aria-hidden="true" />}
          disabled={disabled}
          onConfirm={() => void send({ type: 'restart', params: {} })}
        />
        <PowerTapTile
          label="Sleep"
          sub="Tap"
          icon={<Moon size={26} aria-hidden="true" />}
          disabled={disabled}
          onClick={() => void send({ type: 'sleep', params: {} })}
        />
        <PowerTapTile
          label="Lock"
          sub="Tap"
          icon={<Lock size={26} aria-hidden="true" />}
          disabled={disabled}
          onClick={() => void send({ type: 'lock', params: {} })}
        />
      </div>
      <div className="power-secondary">
        <HoldButton
          compact
          label="Log off"
          icon={<LogOut size={20} aria-hidden="true" />}
          disabled={disabled}
          onConfirm={() => void send({ type: 'log_off', params: {} })}
        />
        <button
          type="button"
          className="power-tile"
          disabled={disabled}
          aria-label="Cancel shutdown"
          onClick={() => void send({ type: 'cancel_shutdown', params: {} })}
          data-haptic
        >
          <span className="tile-icon">
            <CircleX size={20} aria-hidden="true" />
          </span>
          <span className="tile-text">
            <span className="tile-label">Cancel shutdown</span>
            <span className="tile-sub">Or a scheduled action</span>
          </span>
        </button>
      </div>
      <ScheduleForm device={device} disabled={disabled} send={send} />
      <p className="hint">
        Shut down, restart and log off show a 10-second warning with a Cancel button on the PC first.
      </p>
    </Section>
  );
}

function SystemDetails({ status, at }: { status: SystemStatus; at: string }) {
  const battery = batteryText(status);
  return (
    <div className="stack">
      <div className="card-head">
        <h3 className="label">System details</h3>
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
        <ul className="history" aria-label="Disks">
          {status.disks.map((disk) => {
            const used = disk.totalBytes > 0 ? ((disk.totalBytes - disk.freeBytes) / disk.totalBytes) * 100 : 0;
            return (
              <li key={disk.mount} className="history-item">
                <div className="history-main">
                  <span>{disk.mount}</span>
                  <span className="muted small">
                    {formatBytes(disk.freeBytes)} free of {formatBytes(disk.totalBytes)}
                  </span>
                </div>
                <span className="bar" aria-hidden="true">
                  <span className={`bar-fill ${used >= 90 ? 'high' : used >= 75 ? 'mid' : 'low'}`} style={{ width: `${used}%` }} />
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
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

type Tone = 'info' | 'success' | 'error' | 'warn';

const TONE_ICON: Record<Tone, ReactNode> = {
  info: <RefreshCw size={16} className="spin" aria-hidden="true" />,
  success: <CircleCheck size={18} aria-hidden="true" />,
  error: <CircleExclamationPoint size={18} aria-hidden="true" />,
  warn: <TriangleExclamationPoint size={18} aria-hidden="true" />,
};

function Toast({ tone, role, onClose, children }: { tone: Tone; role: 'status' | 'alert'; onClose: () => void; children: ReactNode }) {
  return (
    <div className={`toast ${tone}`} role={role} aria-live={role === 'alert' ? 'assertive' : 'polite'}>
      <span className="toast-icon">{TONE_ICON[tone]}</span>
      <span className="toast-text">{children}</span>
      <button type="button" className="toast-close" onClick={onClose} aria-label="Dismiss">
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

function CommandFeedback({ command, online, onClose }: { command: CommandDto; online: boolean; onClose: () => void }) {
  const now = useNow(1000);
  const label = commandLabel(command);
  const announced = useRef<string | null>(null);
  useEffect(() => {
    // One haptic per final result.
    if (!isFinalStatus(command.status) || announced.current === command.status) return;
    announced.current = command.status;
    if (command.status === 'succeeded') haptics.success();
    else if (command.status === 'failed') haptics.error();
    else haptics.warning();
  }, [command.status]);

  let tone: Tone;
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
    <Toast tone={tone} role="status" onClose={onClose}>
      {text}
    </Toast>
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
    <form className="form" onSubmit={(event) => void submit(event)} noValidate>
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
        <span className="muted tiny mono">
          {text.length}/{MESSAGE_MAX_LENGTH}
        </span>
        <span className="spacer" />
        <button type="submit" className="btn secondary small" disabled={disabled || text.trim().length === 0} data-haptic>
          <Send size={16} aria-hidden="true" /> Send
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
    <form className="form" onSubmit={(event) => void submit(event)} noValidate>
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
        <button type="submit" className="btn secondary" disabled={disabled || url.trim().length === 0} data-haptic>
          <ExternalLink size={16} aria-hidden="true" /> Open
        </button>
      </div>
      <ErrorMessage>{error}</ErrorMessage>
    </form>
  );
}

function MediaSection({ device, disabled, send, commands }: { device: DeviceDto; disabled: boolean; send: Send; commands: CommandDto[] }) {
  const sliderId = useId();
  const lastVolume = useMemo(() => lastVolumeOf(commands), [commands]);
  const [level, setLevel] = useState(50);
  return (
    <Section
      icon={<Headphones size={18} />}
      title="Media"
      aside={
        lastVolume && lastVolume.level !== null ? (
          <span>
            Now {lastVolume.level}%{lastVolume.muted ? ' · muted' : ''}
          </span>
        ) : null
      }
    >
      <NowPlaying device={device} disabled={disabled} send={send} />
      <div className="tile-grid">
        <Tile
          icon={<Volume1 size={24} aria-hidden="true" />}
          label="Down"
          ariaLabel="Volume down"
          disabled={disabled}
          onClick={() => void send({ type: 'volume_down', params: { step: VOLUME_STEP_DEFAULT } })}
        />
        <Tile
          icon={<VolumeX size={24} aria-hidden="true" />}
          label="Mute"
          ariaLabel="Mute or unmute"
          disabled={disabled}
          onClick={() => void send({ type: 'volume_mute', params: { mode: 'toggle' } })}
        />
        <Tile
          icon={<Volume2 size={24} aria-hidden="true" />}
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
        <button type="submit" className="btn secondary small" disabled={disabled} data-haptic>
          Set
        </button>
      </form>
    </Section>
  );
}

function History({ commands, error, onView }: { commands: CommandDto[]; error: string | null; onView: (commandId: string) => void }) {
  return (
    <div className="stack">
      <h3 className="label">Recent commands</h3>
      <ErrorMessage>{error}</ErrorMessage>
      {commands.length === 0 ? (
        <p className="muted small">No commands yet.</p>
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
    </div>
  );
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
  const [shotId, setShotId] = useState<string | null>(null);
  const hasActive = commands.some((command) => !isFinalStatus(command.status));
  const unlock = useStore((s) => s.unlocks[deviceId]);
  const lockState = lockStateOf(device, unlock, now);

  // The unlock ends after 5 minutes: show the keypad again right then.
  useEffect(() => {
    if (!unlock) return;
    const timer = window.setTimeout(() => store.clearUnlock(deviceId), Math.max(0, unlock.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [unlock, store, deviceId]);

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
        const command = await api.sendCommand(deviceId, request, store.getState().unlocks[deviceId]?.token);
        store.upsertCommand(command);
        setLastSentId(command.id);
        if (request.type === 'screenshot') setShotId(command.id);
        return true;
      } catch (err) {
        haptics.error();
        if (err instanceof ApiError && err.code === 'unlock_required') store.clearUnlock(deviceId);
        setSendError(errorText(err));
        return false;
      } finally {
        setSending(false);
      }
    },
    [api, store, deviceId],
  );

  const latestStatus = useMemo(() => latestStatusOf(commands), [commands]);
  const lastSent = lastSentId ? (commands.find((c) => c.id === lastSentId) ?? null) : null;
  // The PC refused the token (e.g. PC Remote restarted there): ask for the passcode again.
  const refusedByPc = lastSent?.status === 'failed' && lastSent.error === UNLOCK_REQUIRED_MESSAGE;
  useEffect(() => {
    if (refusedByPc) store.clearUnlock(deviceId);
  }, [refusedByPc, store, deviceId]);
  const shot = shotId ? (commands.find((c) => c.id === shotId) ?? null) : null;
  const paused = device.online && device.paused;
  const disabled = sending || paused;

  let toast: ReactNode = null;
  if (toastOpen && sendError) {
    toast = (
      <Toast tone="error" role="alert" onClose={() => setToastOpen(false)}>
        {sendError}
      </Toast>
    );
  } else if (toastOpen && lastSent) {
    toast = <CommandFeedback key={lastSent.id} command={lastSent} online={device.online} onClose={() => setToastOpen(false)} />;
  }

  return (
    <>
      <TopBar
        title={device.name}
        back="/"
        actions={
          <>
            {lockState === 'unlocked' && unlock ? <UnlockedChip deviceId={deviceId} expiresAt={unlock.expiresAt} /> : null}
            <LiveIndicator live={live} />
            <Link to={`/devices/${deviceId}/settings`} className="icon-btn" aria-label="PC settings" data-haptic>
              <Settings size={20} aria-hidden="true" />
            </Link>
          </>
        }
      />
      <main className="page device-page with-toast">
        <DeviceHero device={device} now={now} disabled={disabled || lockState === 'locked'} send={send} />
        {lockState === 'locked' ? <PasscodeGate device={device} /> : null}
        {lockState === 'setup_needed' ? <PasscodeSetupNeeded device={device} /> : null}
        {lockState === 'none' || lockState === 'unlocked' ? (
          <>
            <PowerSection device={device} disabled={disabled} send={send} />

            <MediaSection device={device} disabled={disabled} send={send} commands={commands} />

            <Section icon={<AppWindow size={18} />} title="Apps">
              <OpenApps device={device} disabled={disabled} send={send} commands={commands} />
              <BrowserTabsLink device={device} />
              <UrlForm disabled={disabled} send={send} />
            </Section>

            <Section icon={<Wrench size={18} />} title="Tools">
              <div className="tile-grid">
                <FindPcTile device={device} disabled={disabled} send={send} />
                <Tile
                  icon={<Camera size={24} aria-hidden="true" />}
                  label="Screenshot"
                  disabled={disabled}
                  onClick={() => void send({ type: 'screenshot', params: {} })}
                />
                <Tile
                  icon={<RefreshCw size={24} aria-hidden="true" />}
                  label="Status"
                  ariaLabel="System status"
                  disabled={disabled}
                  onClick={() => void send({ type: 'system_status', params: {} })}
                />
              </div>
              {shot ? <ScreenshotView key={shot.id} command={shot} /> : null}
              <KeepAwakeSwitch device={device} disabled={disabled} send={send} />
              <Brightness device={device} disabled={disabled} send={send} commands={commands} />
              <ClipboardForm device={device} disabled={disabled} send={send} />
              <MessageForm disabled={disabled} send={send} />
              {latestStatus ? <SystemDetails status={latestStatus.status} at={latestStatus.at} /> : null}
            </Section>
          </>
        ) : null}

        <Section icon={<ShieldCheck size={18} />} title="Security">
          <ActivityTimeline device={device} />
          <History commands={commands} error={historyError} onView={setShotId} />
        </Section>
      </main>

      {toast ? <div className="toast-region">{toast}</div> : null}
    </>
  );
}
