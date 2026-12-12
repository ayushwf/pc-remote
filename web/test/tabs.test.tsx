/** The read-only "Browser tabs" view: opt-in on the PC only, passcode, live-only results. */
import { type DeviceDto, TABS_OFF_MESSAGE } from '@pc-remote/shared';
import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { FakeBackend, FakeLive, makeCommand, makeDevice, renderApp } from './helpers.tsx';

const TOKEN = 'T'.repeat(43);

function pcWithTabs(overrides: Partial<DeviceDto> = {}): DeviceDto {
  return makeDevice({
    features: ['passcode', 'browser_tabs', 'apps', 'schedule', 'activity'],
    passcode: { set: true, required: true, lockedUntil: null },
    unlockKey: 'A'.repeat(87),
    tabsSharing: true,
    ...overrides,
  });
}

async function openTabs(device: DeviceDto, options: { unlocked?: boolean } = {}) {
  const backend = new FakeBackend().signedIn().withDevices(device);
  const live = new FakeLive();
  const view = renderApp('/devices/dev-1/tabs', backend, live);
  await screen.findByRole('heading', { name: 'Browser tabs' });
  await waitFor(() => expect(live.active).toBe(true));
  live.connect();
  if (options.unlocked) act(() => view.services.store.setUnlock('dev-1', TOKEN, Date.now() + 240_000));
  return view;
}

describe('browser tabs on the phone', () => {
  it('cannot be switched on from the phone: while off it only explains where to turn it on', async () => {
    await openTabs(pcWithTabs({ tabsSharing: false }), { unlocked: true });
    expect(screen.getByText(TABS_OFF_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Show open tabs/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('asks for the passcode first', async () => {
    await openTabs(pcWithTabs());
    expect(screen.getByRole('heading', { name: 'Enter the passcode' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Show open tabs/ })).not.toBeInTheDocument();
  });

  it('shows the tabs grouped by window, from the live result', async () => {
    const { user, backend, live } = await openTabs(pcWithTabs(), { unlocked: true });
    await user.click(screen.getByRole('button', { name: /Show open tabs/ }));
    await waitFor(() =>
      expect(backend.callsTo('POST', '/api/devices/dev-1/commands').map((call) => call.body)).toEqual([
        { type: 'list_tabs', params: {}, unlockToken: TOKEN },
      ]),
    );
    const sent = backend.commands[0];
    if (!sent) throw new Error('no command');
    live.update(sent, 'succeeded', {
      result: {
        kind: 'tabs',
        method: 'uia',
        count: 3,
        windows: [
          { browser: 'Chrome', title: 'Mail - Google Chrome', tabs: [{ title: 'Mail', active: true }, { title: 'Calendar' }] },
          { browser: 'Firefox', title: 'Docs - Mozilla Firefox', tabs: [{ title: 'Docs', active: true }] },
        ],
      },
    });
    const list = await screen.findByRole('region', { name: 'Open tabs' });
    expect(within(list).getByRole('heading', { name: '3 open tabs' })).toBeInTheDocument();
    expect(within(list).getByText('Chrome')).toBeInTheDocument();
    expect(within(list).getByText('Calendar')).toBeInTheDocument();
    expect(within(list).getAllByText('Showing')).toHaveLength(2);
  });

  it('explains that a stored result is not kept', async () => {
    const { user, backend, live } = await openTabs(pcWithTabs(), { unlocked: true });
    await user.click(screen.getByRole('button', { name: /Show open tabs/ }));
    await waitFor(() => expect(backend.commands).toHaveLength(1));
    live.update(backend.commands[0] ?? makeCommand({ type: 'list_tabs' }), 'succeeded', {
      result: { kind: 'tabs', method: 'uia', count: 5, windows: [], redacted: true },
    });
    expect(await screen.findByText(/The list is not kept after it was shown/)).toBeInTheDocument();
  });

  it('is linked from the PC page with its state', async () => {
    const backend = new FakeBackend().signedIn().withDevices(pcWithTabs({ tabsSharing: false, passcode: null }));
    renderApp('/devices/dev-1', backend, new FakeLive());
    const link = await screen.findByRole('link', { name: /Browser tabs/ });
    expect(link).toHaveAttribute('href', '/devices/dev-1/tabs');
    expect(link).toHaveTextContent('It can only be turned on in PC Remote on the PC.');
  });
});
