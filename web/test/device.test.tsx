import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdSettings } from '../src/components/HoldButton.tsx';
import { FakeBackend, FakeLive, makeCommand, makeDevice, renderApp } from './helpers.tsx';

const HOLD_MS = 150;
const longerThanTheHold = () => new Promise((resolve) => setTimeout(resolve, HOLD_MS + 150));

async function openDevice(options: { device?: Parameters<typeof makeDevice>[0] } = {}) {
  const backend = new FakeBackend().signedIn().withDevices(makeDevice(options.device));
  const live = new FakeLive();
  const view = renderApp('/devices/dev-1', backend, live);
  await screen.findByRole('heading', { name: 'Power' });
  await waitFor(() => expect(live.active).toBe(true));
  live.connect();
  return view;
}

function sentCommands(backend: FakeBackend) {
  return backend.callsTo('POST', '/api/devices/dev-1/commands').map((call) => call.body);
}

describe('device control panel', () => {
  beforeEach(() => {
    holdSettings.durationMs = HOLD_MS;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows live status: CPU, RAM, battery and uptime', async () => {
    await openDevice();
    const status = screen.getByLabelText('Live status');
    expect(within(status).getByText('23%')).toBeInTheDocument();
    expect(within(status).getByText('61%')).toBeInTheDocument();
    expect(within(status).getByText('80%')).toBeInTheDocument();
    expect(within(status).getByText('Charging')).toBeInTheDocument();
    expect(within(status).getByText('3 h 25 min')).toBeInTheDocument();
  });

  it('a quick tap on Shut down sends nothing and asks to hold instead', async () => {
    const { user, backend } = await openDevice();
    const button = screen.getByRole('button', { name: 'Shut down' });
    expect(button).toHaveAccessibleDescription('Press and hold to shut down.');
    await user.click(button);

    expect(await screen.findByText('Keep holding to shut down')).toBeInTheDocument();
    await longerThanTheHold();
    expect(sentCommands(backend)).toEqual([]);
  });

  it('shuts down immediately only after a full hold, with a warning on the PC first', async () => {
    const { user, backend } = await openDevice();
    expect(screen.getByText(/10-second warning with a Cancel button on the PC/)).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Shut down' });

    await user.pointer({ keys: '[MouseLeft>]', target: button });
    await waitFor(() => expect(sentCommands(backend)).toEqual([{ type: 'shutdown', params: { delaySeconds: 0 } }]));
    await user.pointer({ keys: '[/MouseLeft]', target: button });
    expect(sentCommands(backend)).toHaveLength(1);
  });

  it('can be held from the keyboard too (Space)', async () => {
    const { user, backend } = await openDevice();
    screen.getByRole('button', { name: 'Restart' }).focus();
    await user.keyboard('[Space>]');
    await waitFor(() => expect(sentCommands(backend)).toEqual([{ type: 'restart', params: {} }]));
    await user.keyboard('[/Space]');
  });

  it('sends a delayed shutdown picked before holding', async () => {
    const { user, backend } = await openDevice();
    await user.click(screen.getByLabelText('In 5 min'));
    const button = screen.getByRole('button', { name: 'Shut down' });
    expect(button).toHaveTextContent('in 5 min');

    await user.pointer({ keys: '[MouseLeft>]', target: button });
    await waitFor(() => expect(sentCommands(backend)).toEqual([{ type: 'shutdown', params: { delaySeconds: 300 } }]));
    await user.pointer({ keys: '[/MouseLeft]', target: button });
  });

  it.each([
    ['Restart', 'restart'],
    ['Log off', 'log_off'],
  ])('needs a hold for "%s"; a tap does nothing', async (label, type) => {
    const { user, backend } = await openDevice();
    const button = screen.getByRole('button', { name: label });
    await user.click(button);
    await longerThanTheHold();
    expect(sentCommands(backend)).toEqual([]);

    await user.pointer({ keys: '[MouseLeft>]', target: button });
    await waitFor(() => expect(sentCommands(backend)).toEqual([{ type, params: {} }]));
    await user.pointer({ keys: '[/MouseLeft]', target: button });
  });

  it('locks, sleeps and cancels a shutdown with a single tap', async () => {
    const { user, backend } = await openDevice();
    await user.click(screen.getByRole('button', { name: 'Lock' }));
    await user.click(screen.getByRole('button', { name: 'Sleep' }));
    await user.click(screen.getByRole('button', { name: 'Cancel shutdown' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(sentCommands(backend)).toEqual([
        { type: 'lock', params: {} },
        { type: 'sleep', params: {} },
        { type: 'cancel_shutdown', params: {} },
      ]),
    );
  });

  it('follows a command live until the PC reports the result', async () => {
    const { user, backend, live } = await openDevice();
    await user.click(screen.getByRole('button', { name: 'Lock' }));
    expect(await screen.findByText('Lock: sending to the PC…')).toBeInTheDocument();

    const sent = backend.commands[0];
    if (!sent) throw new Error('no command recorded');
    live.update(sent, 'delivered');
    expect(await screen.findByText('Lock: running on the PC…')).toBeInTheDocument();

    live.update(sent, 'succeeded', { result: { kind: 'message', message: 'Screen locked.' } });
    expect(await screen.findAllByText('Screen locked.')).not.toHaveLength(0);
    const history = screen.getByRole('list', { name: 'Recent commands' });
    expect(within(history).getByText('Done')).toBeInTheDocument();
  });

  it('warns that commands expire while the PC is offline, and shows the expiry', async () => {
    const { user, backend, live } = await openDevice({ device: { online: false, stats: null } });
    expect(screen.getByText(/This PC is offline/)).toHaveTextContent('60 seconds');

    await user.click(screen.getByRole('button', { name: 'Lock' }));
    expect(await screen.findByText(/Lock: the PC is offline\. Waiting \d+ s/)).toBeInTheDocument();

    const sent = backend.commands[0];
    if (!sent) throw new Error('no command recorded');
    live.update(sent, 'expired', { error: 'The PC did not come online within the time limit, so the command was not delivered.' });
    expect(await screen.findByText(/Lock expired: The PC did not come online/)).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Recent commands' })).getByText('Expired')).toBeInTheDocument();
  });

  it('shows the command history with each result', async () => {
    const backend = new FakeBackend().signedIn().withDevices(makeDevice());
    backend.commands = [
      makeCommand({ type: 'volume_set', params: { level: 30 }, status: 'succeeded', result: { kind: 'volume', level: 30, muted: false, message: 'Volume 30%' } }),
      makeCommand({ type: 'restart', status: 'failed', error: 'Restart was cancelled by someone at the PC.' }),
      makeCommand({ type: 'shutdown', params: { delaySeconds: 0 }, status: 'expired', error: 'The PC did not come online.' }),
    ];
    renderApp('/devices/dev-1', backend);
    const history = await screen.findByRole('list', { name: 'Recent commands' });
    expect(within(history).getByText('Set volume to 30%')).toBeInTheDocument();
    expect(within(history).getByText('Volume 30%')).toBeInTheDocument();
    expect(within(history).getByText('Restart was cancelled by someone at the PC.')).toBeInTheDocument();
    expect(within(history).getByText('Failed')).toBeInTheDocument();
    expect(within(history).getByText('Expired')).toBeInTheDocument();
    expect(screen.getByText('Now 30%')).toBeInTheDocument();
  });

  it('rejects non-web URLs before anything is sent', async () => {
    const { user, backend } = await openDevice();
    const input = screen.getByLabelText('Open a web page on the PC');
    await user.type(input, 'javascript:alert(1)');
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByText(/Only http:\/\/ and https:\/\/ web addresses are allowed/)).toBeInTheDocument();

    await user.clear(input);
    await user.type(input, 'file:///C:/Windows/System32/cmd.exe');
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByText(/Only http:\/\/ and https:\/\/ web addresses are allowed/)).toBeInTheDocument();
    expect(sentCommands(backend)).toEqual([]);
  });

  it('opens a URL, adding https:// to a bare address', async () => {
    const { user, backend } = await openDevice();
    await user.type(screen.getByLabelText('Open a web page on the PC'), 'example.com/news');
    await user.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(sentCommands(backend)).toEqual([{ type: 'open_url', params: { url: 'https://example.com/news' } }]));
    expect(screen.getByLabelText('Open a web page on the PC')).toHaveValue('');
  });

  it('sends a message to show on the PC', async () => {
    const { user, backend } = await openDevice();
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeDisabled();
    await user.type(screen.getByLabelText('Show a message on the PC'), '  Dinner is ready!  ');
    await user.click(send);
    await waitFor(() => expect(sentCommands(backend)).toEqual([{ type: 'show_message', params: { text: 'Dinner is ready!' } }]));
  });

  it('controls the volume', async () => {
    const { user, backend } = await openDevice();
    await user.click(screen.getByRole('button', { name: 'Volume up' }));
    await user.click(screen.getByRole('button', { name: 'Mute or unmute' }));
    await user.click(screen.getByRole('button', { name: 'Volume down' }));
    fireEvent.change(screen.getByLabelText('Volume level'), { target: { value: '35' } });
    await user.click(screen.getByRole('button', { name: 'Set' }));
    await waitFor(() =>
      expect(sentCommands(backend)).toEqual([
        { type: 'volume_up', params: { step: 10 } },
        { type: 'volume_mute', params: { mode: 'toggle' } },
        { type: 'volume_down', params: { step: 10 } },
        { type: 'volume_set', params: { level: 35 } },
      ]),
    );
  });

  it('shows the screenshot once the PC has sent it', async () => {
    const createObjectURL = vi.fn(() => 'blob:screenshot');
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const { user, backend, live } = await openDevice();

    await user.click(screen.getByRole('button', { name: 'Screenshot' }));
    expect(await screen.findByText('Capturing the screen…')).toBeInTheDocument();

    const sent = backend.commands[0];
    if (!sent) throw new Error('no command recorded');
    live.update(sent, 'succeeded', { result: { kind: 'screenshot', mime: 'image/png', width: 1920, height: 1080, sizeBytes: 4 } });

    const image = await screen.findByRole('img', { name: /Screenshot taken at/ });
    expect(image).toHaveAttribute('src', 'blob:screenshot');
    expect(backend.callsTo('GET', `/api/commands/${sent.id}/screenshot`)).toHaveLength(1);
    expect(backend.callsTo('GET', `/api/commands/${sent.id}/screenshot`)[0]?.headers.authorization).toMatch(/^Bearer /);
  });

  it('disables the controls while remote control is paused on the PC', async () => {
    await openDevice({ device: { paused: true } });
    expect(screen.getByText(/Remote control is paused on this PC/)).toBeInTheDocument();
    for (const name of ['Shut down', 'Restart', 'Lock', 'Screenshot', 'Volume up']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
  });

  it('flags a PC running in dry-run mode', async () => {
    await openDevice({ device: { dryRun: true } });
    expect(screen.getByText(/Dry-run mode/)).toBeInTheDocument();
  });

  it('shows the server error when a command is rejected', async () => {
    const backend = new FakeBackend().signedIn().withDevices(makeDevice());
    backend.overrides.set('POST /api/devices/dev-1/commands', () =>
      new Response(JSON.stringify({ error: { code: 'rate_limited', message: 'Too many requests' } }), { status: 429 }),
    );
    const { user } = renderApp('/devices/dev-1', backend);
    await user.click(await screen.findByRole('button', { name: 'Lock' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many requests in a short time');
  });

  it('says so when the PC does not exist or is not yours', async () => {
    renderApp('/devices/someone-elses-pc', new FakeBackend().signedIn().withDevices(makeDevice()));
    expect(await screen.findByRole('heading', { name: 'PC not found' })).toBeInTheDocument();
  });
});
