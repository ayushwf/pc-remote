import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { FakeBackend, FakeLive, makeDevice, renderApp } from './helpers.tsx';

describe('dashboard', () => {
  it('shows pairing instructions when no PC is paired yet', async () => {
    renderApp('/', new FakeBackend().signedIn());
    expect(await screen.findByRole('heading', { name: 'Pair a PC' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Pair a PC' })).toHaveAttribute('href', '/pair');
  });

  it('lists every PC with its status, last seen time and badges', async () => {
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60_000).toISOString();
    const backend = new FakeBackend()
      .signedIn()
      .withDevices(
        makeDevice({ id: 'a', name: 'Office PC', dryRun: true }),
        makeDevice({ id: 'b', name: 'Laptop', platform: 'darwin', online: false, lastSeenAt: fiveMinutesAgo }),
        makeDevice({ id: 'c', name: 'Den PC', platform: 'linux', paused: true }),
      );
    renderApp('/', backend);

    const office = await screen.findByRole('link', { name: 'Office PC, online' });
    expect(within(office).getByText('Dry run')).toBeInTheDocument();
    expect(within(office).getByText(/CPU 23% · RAM 61% · Battery 80%/)).toBeInTheDocument();

    const laptop = screen.getByRole('link', { name: 'Laptop, offline' });
    expect(within(laptop).getByText('macOS · Offline · last seen 5 min ago')).toBeInTheDocument();

    const den = screen.getByRole('link', { name: 'Den PC, online' });
    expect(within(den).getByText('Paused')).toBeInTheDocument();
    expect(den).toHaveAttribute('href', '/devices/c');

    // Online PCs first.
    const names = screen.getAllByRole('link', { name: /, (online|offline)$/ }).map((link) => link.getAttribute('aria-label'));
    expect(names).toEqual(['Den PC, online', 'Office PC, online', 'Laptop, offline']);
  });

  it('updates live when a PC goes offline or comes back', async () => {
    const live = new FakeLive();
    renderApp('/', new FakeBackend().signedIn().withDevices(makeDevice()), live);
    await screen.findByRole('link', { name: 'Office PC, online' });
    await waitFor(() => expect(live.active).toBe(true));

    const lastSeenAt = new Date().toISOString();
    live.emit({ type: 'device_status', deviceId: 'dev-1', online: false, paused: false, dryRun: false, lastSeenAt, stats: null });
    expect(await screen.findByRole('link', { name: 'Office PC, offline' })).toBeInTheDocument();
    expect(screen.getByText(/Offline · last seen just now/)).toBeInTheDocument();

    live.emit({ type: 'device_status', deviceId: 'dev-1', online: true, paused: true, dryRun: false, lastSeenAt, stats: null });
    expect(await screen.findByRole('link', { name: 'Office PC, online' })).toBeInTheDocument();
    expect(screen.getByText('Paused')).toBeInTheDocument();
  });

  it('drops a PC that was unpaired elsewhere and shows renames', async () => {
    const live = new FakeLive();
    renderApp('/', new FakeBackend().signedIn().withDevices(makeDevice(), makeDevice({ id: 'dev-2', name: 'Laptop' })), live);
    await screen.findByText('Laptop');
    await waitFor(() => expect(live.active).toBe(true));

    live.emit({ type: 'device_removed', deviceId: 'dev-2' });
    await waitFor(() => expect(screen.queryByText('Laptop')).not.toBeInTheDocument());

    live.emit({ type: 'device_updated', device: makeDevice({ name: 'Work PC' }) });
    expect(await screen.findByText('Work PC')).toBeInTheDocument();
  });

  it('shows whether live updates are connected', async () => {
    const live = new FakeLive();
    renderApp('/', new FakeBackend().signedIn().withDevices(makeDevice()), live);
    expect(await screen.findByTitle('Reconnecting…')).toBeInTheDocument();
    await waitFor(() => expect(live.active).toBe(true));
    live.connect();
    expect(await screen.findByTitle('Live updates connected')).toBeInTheDocument();
  });
});
