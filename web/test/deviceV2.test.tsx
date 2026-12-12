/** The v2 controls on the PC page, against the fake backend and live socket. */
import type { DeviceDto, Feature, NowPlaying } from '@pc-remote/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { holdSettings } from '../src/components/HoldButton.tsx';
import { toLocalInput } from '../src/pages/deviceFeatures.tsx';
import { FakeBackend, FakeLive, makeCommand, makeDevice, renderApp } from './helpers.tsx';

const ALL: Feature[] = ['media', 'now_playing', 'apps', 'find_pc', 'brightness', 'keep_awake', 'clipboard', 'schedule', 'activity'];
const TRACK: NowPlaying = { title: 'Blue Monday', artist: 'New Order', app: 'Spotify', status: 'playing', art: null };

async function openDevice(device: Partial<DeviceDto> = {}, prepare?: (backend: FakeBackend) => void) {
  const backend = new FakeBackend().signedIn().withDevices(makeDevice({ features: ALL, ...device }));
  prepare?.(backend);
  const live = new FakeLive();
  const view = renderApp('/devices/dev-1', backend, live);
  await screen.findByRole('heading', { name: 'Power' });
  await waitFor(() => expect(live.active).toBe(true));
  live.connect();
  return view;
}

const sent = (backend: FakeBackend) => backend.callsTo('POST', '/api/devices/dev-1/commands').map((call) => call.body);

describe('v2 controls', () => {
  beforeEach(() => {
    holdSettings.durationMs = 150;
  });

  it('explains that a PC running v1 needs the newest PC Remote', async () => {
    await openDevice({ features: [], agentVersion: '1.0.0' });
    expect(screen.getByText(/This PC runs an older PC Remote/)).toBeInTheDocument();
    expect(screen.getByText('Play/pause and track controls needs the newest PC Remote on this PC.')).toBeInTheDocument();
    expect(screen.getByText('Open apps needs the newest PC Remote on this PC.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Find my PC' })).toBeDisabled();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    // v1 controls are all still there.
    expect(screen.getByRole('button', { name: 'Shut down' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Volume up' })).toBeEnabled();
  });

  it('says "not supported" for what this PC cannot do (brightness on a desktop)', async () => {
    await openDevice({ features: ALL.filter((f) => f !== 'brightness') });
    expect(screen.getByText(/Brightness: not supported on this PC/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Brightness up' })).not.toBeInTheDocument();
    expect(screen.queryByText(/older PC Remote/)).not.toBeInTheDocument();
  });

  it('shows what is playing, controls it and follows live updates', async () => {
    const { user, backend, live } = await openDevice({ nowPlaying: TRACK });
    expect(screen.getByText('Blue Monday')).toBeInTheDocument();
    expect(screen.getByText('New Order · Spotify')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Pause' }));
    await user.click(screen.getByRole('button', { name: 'Next track' }));
    await user.click(screen.getByRole('button', { name: 'Previous track' }));
    await waitFor(() =>
      expect(sent(backend)).toEqual([
        { type: 'media_play_pause', params: {} },
        { type: 'media_next', params: {} },
        { type: 'media_previous', params: {} },
      ]),
    );
    live.emit({ type: 'device_media', deviceId: 'dev-1', nowPlaying: { ...TRACK, title: 'True Faith', status: 'paused' } });
    expect(await screen.findByText('True Faith')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
    live.emit({ type: 'device_media', deviceId: 'dev-1', nowPlaying: null });
    expect(await screen.findByText('Nothing playing')).toBeInTheDocument();
  });

  it('lists open apps and closes one only after confirming', async () => {
    const apps = [
      { pid: 4242, name: 'notepad', label: 'Notepad', title: 'todo.txt - Notepad', icon: null },
      { pid: 5151, name: 'chrome', label: 'Google Chrome', title: 'News', icon: 'data:image/png;base64,AAAA' },
    ];
    const { user, backend } = await openDevice({}, (b) => {
      b.commands = [makeCommand({ type: 'list_apps', status: 'succeeded', result: { kind: 'apps', apps } })];
    });
    const list = await screen.findByRole('list', { name: 'Open apps' });
    expect(within(list).getByText('Notepad')).toBeInTheDocument();
    expect(within(list).getByText('todo.txt - Notepad')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Close Notepad' }));
    const dialog = screen.getByRole('dialog', { name: 'Close Notepad?' });
    expect(dialog).toHaveTextContent('It may ask to save your work first');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(sent(backend)).toEqual([]);

    await user.click(screen.getByRole('button', { name: 'Close Notepad' }));
    await user.click(screen.getByRole('button', { name: 'Close app' }));
    await waitFor(() => expect(sent(backend)).toEqual([{ type: 'close_app', params: { pid: 4242, name: 'notepad' } }]));

    await user.click(screen.getByRole('button', { name: 'Refresh open apps' }));
    await waitFor(() => expect(sent(backend).at(-1)).toEqual({ type: 'list_apps', params: {} }));
  });

  it('shows a scheduled action with a Cancel button', async () => {
    const at = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const { user, backend } = await openDevice({ scheduled: { action: 'restart', at } });
    const banner = screen.getByRole('status', { name: 'Scheduled on this PC' });
    expect(banner).toHaveTextContent(/Restart at/);
    expect(banner).toHaveTextContent(/in 2 h/);
    await user.click(within(banner).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(sent(backend)).toEqual([{ type: 'cancel_shutdown', params: {} }]));
  });

  it('schedules an action for a set time after a hold', async () => {
    const { user, backend } = await openDevice();
    await user.click(screen.getByLabelText('Sleep', { selector: 'input' }));
    const when = Date.now() + 3 * 3_600_000;
    fireEvent.change(screen.getByLabelText('Date and time'), { target: { value: toLocalInput(when) } });
    const button = screen.getByRole('button', { name: 'Schedule' });
    await user.pointer({ keys: '[MouseLeft>]', target: button });
    await waitFor(() => expect(sent(backend)).toHaveLength(1));
    await user.pointer({ keys: '[/MouseLeft]', target: button });
    const [command] = sent(backend) as Array<{ type: string; params: { action: string; at: string } }>;
    expect(command?.type).toBe('schedule_action');
    expect(command?.params.action).toBe('sleep');
    // Minute precision, in the phone's local time, sent as an absolute ISO time.
    expect(Math.abs(Date.parse(command?.params.at ?? '') - when)).toBeLessThan(60_000);
  });

  it('refuses a time in the past without sending anything', async () => {
    const { user, backend } = await openDevice();
    fireEvent.change(screen.getByLabelText('Date and time'), { target: { value: toLocalInput(Date.now() - 3_600_000) } });
    const button = screen.getByRole('button', { name: 'Schedule' });
    await user.pointer({ keys: '[MouseLeft>]', target: button });
    expect(await screen.findByText('Pick a time at least a minute from now.')).toBeInTheDocument();
    await user.pointer({ keys: '[/MouseLeft]', target: button });
    expect(sent(backend)).toEqual([]);
  });

  it('turns keep awake on and shows the state the PC reports', async () => {
    const { user, backend, live } = await openDevice();
    const toggle = screen.getByRole('switch', { name: 'Keep awake' });
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAccessibleDescription('Stop this PC from going to sleep.');
    await user.click(toggle);
    await waitFor(() => expect(sent(backend)).toEqual([{ type: 'keep_awake', params: { enabled: true } }]));
    live.emit({
      type: 'device_status',
      deviceId: 'dev-1',
      online: true,
      paused: false,
      dryRun: false,
      lastSeenAt: null,
      stats: null,
      keepAwake: true,
    });
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Keep awake' })).toBeChecked());
    expect(screen.getByText('Kept awake')).toBeInTheDocument();
  });

  it('starts Find my PC and changes the brightness', async () => {
    const { user, backend } = await openDevice();
    await user.click(screen.getByRole('button', { name: 'Find my PC' }));
    await user.click(screen.getByRole('button', { name: 'Brightness up' }));
    await waitFor(() =>
      expect(sent(backend)).toEqual([
        { type: 'find_pc', params: {} },
        { type: 'brightness_up', params: { step: 10 } },
      ]),
    );
  });

  it('sends text to the clipboard and checks its length first', async () => {
    const { user, backend } = await openDevice();
    const box = screen.getByLabelText("Send text to the PC's clipboard");
    fireEvent.change(box, { target: { value: 'x'.repeat(10_001) } });
    await user.click(screen.getByRole('button', { name: 'Copy to PC' }));
    expect(await screen.findByText('Use at most 10000 characters.')).toBeInTheDocument();
    expect(sent(backend)).toEqual([]);

    fireEvent.change(box, { target: { value: 'Door code: 4711' } });
    await user.click(screen.getByRole('button', { name: 'Copy to PC' }));
    await waitFor(() => expect(sent(backend)).toEqual([{ type: 'clipboard_set', params: { text: 'Door code: 4711' } }]));
    await waitFor(() => expect(box).toHaveValue(''));
  });

  it('shows the activity timeline, grouped by day', async () => {
    const now = Date.now();
    await openDevice({}, (b) => {
      b.activity = [
        { deviceId: 'dev-1', id: 'a3', type: 'unlock', at: new Date(now - 60_000).toISOString() },
        { deviceId: 'dev-1', id: 'a2', type: 'passcode_failed', at: new Date(now - 120_000).toISOString() },
        { deviceId: 'dev-1', id: 'a1', type: 'boot', at: new Date(now - 3 * 86_400_000).toISOString() },
        { deviceId: 'other', id: 'x1', type: 'lock', at: new Date(now).toISOString() },
      ];
    });
    const today = await screen.findByRole('region', { name: 'Today' });
    expect(within(today).getAllByRole('listitem').map((item) => item.textContent?.replace(/\d{1,2}:\d{2}.*$/, ''))).toEqual([
      'Unlocked',
      'Wrong passcode entered',
    ]);
    expect(screen.getByText('PC started')).toBeInTheDocument();
    expect(screen.queryByText('Locked')).not.toBeInTheDocument(); // another PC's event
  });
});
