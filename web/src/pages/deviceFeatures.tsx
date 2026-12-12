/**
 * v2 controls on the PC page: now playing, open apps, Find my PC, brightness, keep awake,
 * clipboard, actions scheduled for a set time, and the security timeline.
 *
 * Every control checks the features the PC reported: a PC running v1 reports none ("needs the
 * newest PC Remote"), a v2 PC leaves out what its OS or hardware cannot do ("not supported").
 */
import {
  ACTIVITY_LABEL,
  type ActivityDto,
  type ActivityType,
  type AppInfo,
  BRIGHTNESS_STEP_DEFAULT,
  CLIPBOARD_MAX_LENGTH,
  clipboardTextSchema,
  type CommandDto,
  type CommandRequest,
  type DeviceDto,
  type Feature,
  FIND_PC_SECONDS,
  firstIssueMessage,
  isFinalStatus,
  SCHEDULE_ACTIONS,
  SCHEDULE_MAX_DAYS,
  type ScheduleAction,
  scheduleTimeError,
} from '@pc-remote/shared';
import {
  Activity,
  AlarmClock,
  AppWindow,
  CalendarClock,
  CalendarX,
  ChevronRight,
  ClipboardPaste,
  Coffee,
  Disc3,
  KeyRound,
  Lock,
  LockOpen,
  LogIn,
  LogOut,
  MapPin,
  Moon,
  PanelsTopLeft,
  Pause,
  Play,
  Power,
  PowerOff,
  RefreshCw,
  RotateCcw,
  SkipBack,
  SkipForward,
  Sun,
  SunDim,
  X,
} from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorMessage, Spinner } from '../components/common.tsx';
import { HoldButton } from '../components/HoldButton.tsx';
import { errorText } from '../lib/errors.ts';
import { dayLabel, formatClock, timeUntil } from '../lib/format.ts';
import { useNow, useServices, useStore } from '../state/app.tsx';

export type Send = (request: CommandRequest) => Promise<boolean>;

// ----- feature availability ------------------------------------------------------------------

export type Availability = 'ok' | 'update' | 'unsupported';

/** A PC that reports no v2 features at all runs PC Remote 1.x (or has not connected since). */
export function isOldAgent(device: DeviceDto): boolean {
  return device.features.length === 0;
}

export function availability(device: DeviceDto, feature: Feature): Availability {
  if (device.features.includes(feature)) return 'ok';
  return isOldAgent(device) ? 'update' : 'unsupported';
}

/** Shown instead of a control the PC cannot offer. */
export function FeatureNote({ state, what }: { state: Availability; what: string }) {
  if (state === 'ok') return null;
  return (
    <p className="feature-note">
      {state === 'update' ? `${what} needs the newest PC Remote on this PC.` : `${what}: not supported on this PC.`}
    </p>
  );
}

// ----- scheduled action banner ----------------------------------------------------------------

const SCHEDULE_TEXT: Record<ScheduleAction, { label: string; icon: ReactNode }> = {
  shutdown: { label: 'Shut down', icon: <Power size={18} aria-hidden="true" /> },
  restart: { label: 'Restart', icon: <RotateCcw size={18} aria-hidden="true" /> },
  sleep: { label: 'Sleep', icon: <Moon size={18} aria-hidden="true" /> },
};

/** "Restart at 22:30 · in 2 h 5 min", with Cancel. Kept on the PC, so it runs even offline. */
export function ScheduledBanner({ device, disabled, send }: { device: DeviceDto; disabled: boolean; send: Send }) {
  const now = useNow(15_000);
  const scheduled = device.scheduled;
  if (!scheduled) return null;
  const at = Date.parse(scheduled.at);
  const text = SCHEDULE_TEXT[scheduled.action];
  return (
    <div className="scheduled-banner" role="status" aria-label="Scheduled on this PC">
      <span className="scheduled-icon">{text.icon}</span>
      <span className="scheduled-text">
        <strong>
          {text.label} at {formatClock(at, now)}
        </strong>
        <span>
          {at > now ? timeUntil(at, now) : 'any moment now'}
          {device.online ? '' : ' · last known'}
        </span>
      </span>
      <button
        type="button"
        className="btn light small"
        disabled={disabled}
        onClick={() => void send({ type: 'cancel_shutdown', params: {} })}
        data-haptic
      >
        <X size={16} aria-hidden="true" /> Cancel
      </button>
    </div>
  );
}

// ----- schedule form (Power section) ------------------------------------------------------------

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** Value for <input type="datetime-local"> (local time, minutes). */
export function toLocalInput(epochMs: number): string {
  const d = new Date(epochMs);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** One hour from now, rounded up to the next 5 minutes. */
function defaultScheduleTime(now: number): number {
  const step = 5 * 60_000;
  return Math.ceil((now + 3_600_000) / step) * step;
}

/** Checked when the hold completes (an event, so reading the clock here is fine). */
function scheduleProblem(at: number): string | null {
  return scheduleTimeError(at, Date.now());
}

export function ScheduleForm({ device, disabled, send }: { device: DeviceDto; disabled: boolean; send: Send }) {
  const state = availability(device, 'schedule');
  const [action, setAction] = useState<ScheduleAction>('shutdown');
  const [value, setValue] = useState(() => toLocalInput(defaultScheduleTime(Date.now())));
  const [error, setError] = useState<string | null>(null);
  const groupName = useId();
  const inputId = useId();
  const now = useNow(30_000);
  if (state !== 'ok') return <FeatureNote state={state} what="Scheduling" />;

  const at = new Date(value).getTime(); // datetime-local values are local time
  const submit = async () => {
    const problem = scheduleProblem(at);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    await send({ type: 'schedule_action', params: { action, at: new Date(at).toISOString() } });
  };
  return (
    <div className="schedule-form">
      <h3 className="label">
        <CalendarClock size={16} aria-hidden="true" /> Schedule for later
      </h3>
      <fieldset className="segmented" aria-label="Action to schedule">
        {SCHEDULE_ACTIONS.map((option) => (
          <label key={option} className={action === option ? 'selected' : ''}>
            <input type="radio" name={groupName} value={option} checked={action === option} onChange={() => setAction(option)} />
            {SCHEDULE_TEXT[option].label}
          </label>
        ))}
      </fieldset>
      <div className="schedule-row">
        <label className="sr-only" htmlFor={inputId}>
          Date and time
        </label>
        <input
          id={inputId}
          type="datetime-local"
          value={value}
          min={toLocalInput(now + 60_000)}
          max={toLocalInput(now + SCHEDULE_MAX_DAYS * 86_400_000)}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
          }}
        />
        <HoldButton
          compact
          label="Schedule"
          sublabel={Number.isFinite(at) && at > now ? timeUntil(at, now) : undefined}
          icon={<AlarmClock size={20} aria-hidden="true" />}
          disabled={disabled}
          onConfirm={() => void submit()}
        />
      </div>
      <ErrorMessage>{error}</ErrorMessage>
      <p className="hint">The PC keeps the schedule itself, so it runs even if the PC loses its connection.</p>
    </div>
  );
}

// ----- now playing (Media section) ---------------------------------------------------------------

export function NowPlaying({ device, disabled, send }: { device: DeviceDto; disabled: boolean; send: Send }) {
  const state = availability(device, 'media');
  if (state !== 'ok') return <FeatureNote state={state} what="Play/pause and track controls" />;
  const track = device.online ? device.nowPlaying : null;
  const live = device.features.includes('now_playing');
  const playing = track?.status === 'playing';
  let title = 'Media';
  let sub = 'Controls whatever is playing on the PC';
  if (track) {
    title = track.title;
    sub = [track.artist, track.app].filter(Boolean).join(' · ');
  } else if (live) {
    title = 'Nothing playing';
    sub = device.online ? 'Start music or a video on the PC' : 'The PC is offline';
  }
  return (
    <div className={`now-playing${playing ? ' playing' : ''}`}>
      <div className="np-art" aria-hidden="true">
        {track?.art ? <img src={track.art} alt="" /> : <Disc3 size={30} />}
      </div>
      <div className="np-text">
        <span className="np-eyebrow">{track ? (playing ? 'Now playing' : track.status === 'paused' ? 'Paused' : 'Stopped') : 'Media'}</span>
        <strong className="np-title">{title}</strong>
        <span className="np-sub">{sub}</span>
      </div>
      <div className="np-controls">
        <button
          type="button"
          className="np-btn"
          aria-label="Previous track"
          disabled={disabled}
          onClick={() => void send({ type: 'media_previous', params: {} })}
          data-haptic
        >
          <SkipBack size={20} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="np-btn np-play"
          aria-label={playing ? 'Pause' : 'Play'}
          disabled={disabled}
          onClick={() => void send({ type: 'media_play_pause', params: {} })}
          data-haptic
        >
          {playing ? <Pause size={22} aria-hidden="true" /> : <Play size={22} aria-hidden="true" />}
        </button>
        <button
          type="button"
          className="np-btn"
          aria-label="Next track"
          disabled={disabled}
          onClick={() => void send({ type: 'media_next', params: {} })}
          data-haptic
        >
          <SkipForward size={20} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

// ----- open apps (Apps section) ------------------------------------------------------------------

/** The newest app list request and, once it finished, its apps. */
function latestAppList(commands: CommandDto[]): { command: CommandDto; apps: AppInfo[] | null } | null {
  for (const command of commands) {
    if (command.type !== 'list_apps') continue;
    return { command, apps: command.status === 'succeeded' && command.result?.kind === 'apps' ? command.result.apps : null };
  }
  return null;
}

export function OpenApps({
  device,
  disabled,
  send,
  commands,
}: {
  device: DeviceDto;
  disabled: boolean;
  send: Send;
  commands: CommandDto[];
}) {
  const state = availability(device, 'apps');
  const [confirm, setConfirm] = useState<AppInfo | null>(null);
  const latest = useMemo(() => latestAppList(commands), [commands]);
  // Close requests sent after the list was fetched: hide apps that closed, mark the rest.
  const closing = useMemo(() => {
    const map = new Map<number, CommandDto['status']>();
    if (!latest) return map;
    const since = Date.parse(latest.command.createdAt);
    for (const command of commands) {
      if (command.type !== 'close_app' || Date.parse(command.createdAt) < since) continue;
      const pid = command.params.pid;
      if (typeof pid === 'number' && !map.has(pid)) map.set(pid, command.status);
    }
    return map;
  }, [commands, latest]);

  if (state !== 'ok') return <FeatureNote state={state} what="Open apps" />;
  const loading = latest !== null && !isFinalStatus(latest.command.status);
  const apps = latest?.apps?.filter((app) => closing.get(app.pid) !== 'succeeded') ?? null;
  const name = (app: AppInfo) => app.label ?? app.name;

  return (
    <div className="stack">
      <div className="card-head">
        <h3 className="label">Open apps</h3>
        <button
          type="button"
          className="btn secondary small"
          disabled={disabled || loading}
          onClick={() => void send({ type: 'list_apps', params: {} })}
          aria-label={latest ? 'Refresh open apps' : 'Show open apps'}
          data-haptic
        >
          <RefreshCw size={15} aria-hidden="true" className={loading ? 'spin' : undefined} /> {latest ? 'Refresh' : 'Show'}
        </button>
      </div>
      {loading ? (
        <p className="muted small row-center">
          <Spinner label="Asking the PC" /> Asking the PC…
        </p>
      ) : null}
      {apps === null ? (
        latest && !loading ? null : <p className="muted small">See which apps have a window open on the PC, and close them.</p>
      ) : apps.length === 0 ? (
        <p className="muted small">No apps with an open window.</p>
      ) : (
        <ul className="app-list" aria-label="Open apps">
          {apps.map((app) => {
            const status = closing.get(app.pid);
            const busy = status === 'pending' || status === 'delivered';
            return (
              <li key={app.pid} className="app-row">
                <span className="app-icon" aria-hidden="true">
                  {app.icon ? <img src={app.icon} alt="" width={24} height={24} /> : <AppWindow size={20} />}
                </span>
                <span className="app-text">
                  <strong>{name(app)}</strong>
                  {app.title && app.title !== name(app) ? <span>{app.title}</span> : null}
                </span>
                <button
                  type="button"
                  className="btn ghost small app-close"
                  disabled={disabled || busy}
                  onClick={() => setConfirm(app)}
                  aria-label={`Close ${name(app)}`}
                >
                  {busy ? 'Closing…' : 'Close'}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <ConfirmDialog
        open={confirm !== null}
        title={confirm ? `Close ${name(confirm)}?` : ''}
        description="PC Remote asks the app to close, just like clicking its X button. It may ask to save your work first."
        confirmLabel="Close app"
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (confirm) void send({ type: 'close_app', params: { pid: confirm.pid, name: confirm.name } });
          setConfirm(null);
        }}
      />
    </div>
  );
}

/** Link to the read-only "Browser tabs" view, with its state. */
export function BrowserTabsLink({ device }: { device: DeviceDto }) {
  const state = availability(device, 'browser_tabs');
  if (state !== 'ok') return <FeatureNote state={state} what="Browser tabs" />;
  return (
    <Link to={`/devices/${device.id}/tabs`} className="link-row" data-haptic>
      <span className="switch-icon" aria-hidden="true">
        <PanelsTopLeft size={20} />
      </span>
      <span className="switch-text">
        <strong>Browser tabs</strong>
        <span>
          {device.tabsSharing
            ? 'See the tabs open on this PC (read-only, needs the passcode).'
            : 'Off. It can only be turned on in PC Remote on the PC.'}
        </span>
      </span>
      <ChevronRight size={18} aria-hidden="true" className="muted" />
    </Link>
  );
}

// ----- tools: Find my PC, keep awake, brightness, clipboard ----------------------------------------

export function FindPcTile({ device, disabled, send }: { device: DeviceDto; disabled: boolean; send: Send }) {
  const state = availability(device, 'find_pc');
  return (
    <button
      type="button"
      className="tile"
      disabled={disabled || state !== 'ok'}
      onClick={() => void send({ type: 'find_pc', params: {} })}
      aria-label="Find my PC"
      data-haptic
    >
      <MapPin size={24} aria-hidden="true" />
      <span>Find my PC</span>
      <span className="tile-sub">{state === 'ok' ? `Loud alert, ${FIND_PC_SECONDS} s` : state === 'update' ? 'Update the PC app' : 'Not supported'}</span>
    </button>
  );
}

export function KeepAwakeSwitch({ device, disabled, send }: { device: DeviceDto; disabled: boolean; send: Send }) {
  const state = availability(device, 'keep_awake');
  const id = useId();
  const descriptionId = useId();
  if (state !== 'ok') return <FeatureNote state={state} what="Keep awake" />;
  return (
    <div className="switch-row">
      <span className="switch-icon" aria-hidden="true">
        <Coffee size={20} />
      </span>
      <span className="switch-text">
        <label htmlFor={id}>
          <strong>Keep awake</strong>
        </label>
        <span id={descriptionId}>
          {device.keepAwake ? 'This PC will not go to sleep until you turn this off.' : 'Stop this PC from going to sleep.'}
        </span>
      </span>
      <input
        id={id}
        type="checkbox"
        role="switch"
        className="switch"
        aria-describedby={descriptionId}
        checked={device.keepAwake}
        disabled={disabled}
        onChange={(event) => void send({ type: 'keep_awake', params: { enabled: event.target.checked } })}
        data-haptic
      />
    </div>
  );
}

function lastBrightnessOf(commands: CommandDto[]): number | null {
  for (const command of commands) {
    if (command.status === 'succeeded' && command.result?.kind === 'brightness') return command.result.level;
  }
  return null;
}

export function Brightness({ device, disabled, send, commands }: { device: DeviceDto; disabled: boolean; send: Send; commands: CommandDto[] }) {
  const state = availability(device, 'brightness');
  const sliderId = useId();
  const last = useMemo(() => lastBrightnessOf(commands), [commands]);
  const [level, setLevel] = useState(70);
  if (state !== 'ok') {
    return (
      <p className="feature-note">
        {state === 'update'
          ? 'Brightness needs the newest PC Remote on this PC.'
          : 'Brightness: not supported on this PC (usually only built-in laptop screens can be dimmed).'}
      </p>
    );
  }
  return (
    <div className="stack">
      <div className="card-head">
        <h3 className="label">Brightness</h3>
        {last !== null ? <span className="muted small">Now {last}%</span> : null}
      </div>
      <div className="tile-grid two">
        <button
          type="button"
          className="tile compact"
          aria-label="Brightness down"
          disabled={disabled}
          onClick={() => void send({ type: 'brightness_down', params: { step: BRIGHTNESS_STEP_DEFAULT } })}
          data-haptic
        >
          <SunDim size={22} aria-hidden="true" />
          <span>Dimmer</span>
        </button>
        <button
          type="button"
          className="tile compact"
          aria-label="Brightness up"
          disabled={disabled}
          onClick={() => void send({ type: 'brightness_up', params: { step: BRIGHTNESS_STEP_DEFAULT } })}
          data-haptic
        >
          <Sun size={22} aria-hidden="true" />
          <span>Brighter</span>
        </button>
      </div>
      <form
        className="slider-row"
        onSubmit={(event) => {
          event.preventDefault();
          void send({ type: 'brightness_set', params: { level } });
        }}
      >
        <label htmlFor={sliderId} className="sr-only">
          Brightness level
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
    </div>
  );
}

export function ClipboardForm({ device, disabled, send }: { device: DeviceDto; disabled: boolean; send: Send }) {
  const state = availability(device, 'clipboard');
  const inputId = useId();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  if (state !== 'ok') return <FeatureNote state={state} what="Send to clipboard" />;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = clipboardTextSchema.safeParse(text);
    if (!parsed.success) {
      setError(firstIssueMessage(parsed.error));
      return;
    }
    setError(null);
    if (await send({ type: 'clipboard_set', params: { text: parsed.data } })) setText('');
  };
  return (
    <form className="form" onSubmit={(event) => void submit(event)} noValidate>
      <label className="field" htmlFor={inputId}>
        <span>Send text to the PC's clipboard</span>
      </label>
      <textarea
        id={inputId}
        rows={2}
        value={text}
        placeholder="A link, an address, a code…"
        onChange={(event) => setText(event.target.value)}
      />
      <div className="form-row">
        <span className={`muted tiny mono${text.length > CLIPBOARD_MAX_LENGTH ? ' over' : ''}`}>
          {text.length.toLocaleString()}/{CLIPBOARD_MAX_LENGTH.toLocaleString()}
        </span>
        <span className="spacer" />
        <button type="submit" className="btn secondary small" disabled={disabled || text.length === 0} data-haptic>
          <ClipboardPaste size={16} aria-hidden="true" /> Copy to PC
        </button>
      </div>
      <p className="hint">Paste it on the PC with Ctrl+V. The text is not kept in the command history.</p>
      <ErrorMessage>{error}</ErrorMessage>
    </form>
  );
}

// ----- activity timeline (Security section) ----------------------------------------------------------

const ACTIVITY_ICON: Record<ActivityType, ReactNode> = {
  boot: <Power size={16} />,
  sign_in: <LogIn size={16} />,
  session_end: <LogOut size={16} />,
  lock: <Lock size={16} />,
  unlock: <LockOpen size={16} />,
  sleep: <Moon size={16} />,
  wake: <Sun size={16} />,
  shutdown: <PowerOff size={16} />,
  schedule_skipped: <CalendarX size={16} />,
  passcode_failed: <KeyRound size={16} />,
  passcode_locked: <KeyRound size={16} />,
  passcode_changed: <KeyRound size={16} />,
  passcode_reset: <KeyRound size={16} />,
  tabs_viewed: <PanelsTopLeft size={16} />,
  tabs_enabled: <PanelsTopLeft size={16} />,
  tabs_disabled: <PanelsTopLeft size={16} />,
};

const WARNING_TYPES = new Set<ActivityType>(['passcode_failed', 'passcode_locked', 'passcode_reset', 'schedule_skipped', 'tabs_viewed']);
const PAGE = 25;

export function ActivityTimeline({ device }: { device: DeviceDto }) {
  const { api } = useServices();
  const live = useStore((s) => s.live);
  const [events, setEvents] = useState<ActivityDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [shown, setShown] = useState(PAGE);
  const loadedOnce = useRef(false);
  const state = availability(device, 'activity');

  // Load when the page opens, when the live connection returns and when the PC comes online.
  // After it comes online, wait a moment: it first sends what it recorded while offline.
  useEffect(() => {
    let cancelled = false;
    const delay = loadedOnce.current && device.online ? 1500 : 0;
    loadedOnce.current = true;
    const timer = window.setTimeout(
      () => {
        api.getActivity(device.id).then(
          (list) => {
            if (cancelled) return;
            setEvents(list);
            setError(null);
          },
          (err: unknown) => {
            if (!cancelled) setError(errorText(err, 'Could not load the activity.'));
          },
        );
      },
      delay,
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [api, device.id, device.online, live, reload]);

  const groups = useMemo(() => {
    const result: Array<{ day: string; items: ActivityDto[] }> = [];
    for (const event of (events ?? []).slice(0, shown)) {
      const day = dayLabel(Date.parse(event.at));
      const last = result.at(-1);
      if (last && last.day === day) last.items.push(event);
      else result.push({ day, items: [event] });
    }
    return result;
  }, [events, shown]);

  return (
    <div className="stack">
      <div className="card-head">
        <h3 className="label">
          <Activity size={16} aria-hidden="true" /> Activity on the PC
        </h3>
        <button
          type="button"
          className="link-btn"
          onClick={() => setReload((n) => n + 1)}
          aria-label="Refresh activity"
        >
          Refresh
        </button>
      </div>
      <ErrorMessage>{error}</ErrorMessage>
      {events === null && !error ? (
        <p className="muted small row-center">
          <Spinner label="Loading the activity" /> Loading…
        </p>
      ) : null}
      {events !== null && events.length === 0 ? (
        state === 'ok' ? (
          <p className="muted small">Nothing yet. Start-ups, sign-ins, locks and sleep show up here for 30 days.</p>
        ) : (
          <FeatureNote state={state} what="The activity timeline" />
        )
      ) : null}
      {groups.map((group) => (
        <section key={group.day} className="timeline-day" aria-label={group.day}>
          <h4 className="timeline-day-label">{group.day}</h4>
          <ol className="timeline">
            {group.items.map((event) => (
              <li key={event.id} className={`timeline-item${WARNING_TYPES.has(event.type) ? ' warn' : ''}`}>
                <span className="timeline-icon" aria-hidden="true">
                  {ACTIVITY_ICON[event.type]}
                </span>
                <span className="timeline-label">{ACTIVITY_LABEL[event.type]}</span>
                <time className="timeline-time" dateTime={event.at}>
                  {new Date(event.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </time>
              </li>
            ))}
          </ol>
        </section>
      ))}
      {events !== null && events.length > shown ? (
        <button type="button" className="btn ghost small" onClick={() => setShown((n) => n + PAGE)}>
          Show more
        </button>
      ) : null}
    </div>
  );
}
