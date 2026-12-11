import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { FakeBackend, makeDevice, renderApp, TEST_USER } from './helpers.tsx';

describe('settings', () => {
  it('renames a PC', async () => {
    const backend = new FakeBackend().signedIn().withDevices(makeDevice());
    const { user } = renderApp('/devices/dev-1/settings', backend);
    const input = await screen.findByLabelText('PC name');
    await user.clear(input);
    await user.type(input, '  Study PC ');
    await user.click(screen.getByRole('button', { name: 'Save name' }));

    expect(await screen.findByText('Name saved.')).toBeInTheDocument();
    expect(backend.callsTo('PATCH', '/api/devices/dev-1')[0]?.body).toEqual({ name: 'Study PC' });
    expect(input).toHaveValue('Study PC');
  });

  it('validates the new name', async () => {
    const backend = new FakeBackend().signedIn().withDevices(makeDevice());
    const { user } = renderApp('/devices/dev-1/settings', backend);
    const input = await screen.findByLabelText('PC name');
    await user.clear(input);
    await user.type(input, '   ');
    await user.click(screen.getByRole('button', { name: 'Save name' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Name is required');
    expect(backend.callsTo('PATCH', '/api/devices/dev-1')).toHaveLength(0);
  });

  it('unpairs a PC only after confirmation', async () => {
    const backend = new FakeBackend().signedIn().withDevices(makeDevice(), makeDevice({ id: 'dev-2', name: 'Laptop' }));
    const { user } = renderApp('/devices/dev-1/settings', backend);
    await user.click(await screen.findByRole('button', { name: 'Unpair Office PC' }));

    const dialog = screen.getByRole('dialog', { name: 'Unpair Office PC?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(backend.callsTo('DELETE', '/api/devices/dev-1')).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Unpair Office PC' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Unpair' }));

    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/$/));
    expect(backend.callsTo('DELETE', '/api/devices/dev-1')).toHaveLength(1);
    expect(await screen.findByText('Laptop')).toBeInTheDocument();
    expect(screen.queryByText('Office PC')).not.toBeInTheDocument();
  });

  it('shows the account and logs out', async () => {
    const backend = new FakeBackend().signedIn();
    const { user } = renderApp('/settings', backend);
    expect(await screen.findByText(TEST_USER.email)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Log out' }));

    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    const [logout] = backend.callsTo('POST', '/api/auth/logout');
    expect(logout?.headers['x-pc-remote-client']).toBe('web');
    expect(backend.sessionUser).toBeNull();
  });

  it('logs out of all sessions after confirmation', async () => {
    const backend = new FakeBackend().signedIn();
    const { user } = renderApp('/settings', backend);
    await user.click(await screen.findByRole('button', { name: 'Log out of all sessions' }));
    const dialog = screen.getByRole('dialog', { name: 'Log out of all sessions?' });
    expect(backend.callsTo('POST', '/api/auth/logout-all')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Log out everywhere' }));

    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(backend.callsTo('POST', '/api/auth/logout-all')[0]?.headers.authorization).toMatch(/^Bearer /);
  });
});
