import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { FakeBackend, renderApp, TEST_PASSWORD, TEST_USER } from './helpers.tsx';

describe('authentication', () => {
  it('sends visitors without a session to the sign-in page', async () => {
    renderApp('/');
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/login');
  });

  it('validates the signup form before contacting the server', async () => {
    const { user, backend } = renderApp('/signup');
    await screen.findByRole('heading', { name: 'Create your account' });

    await user.type(screen.getByLabelText('Email'), 'new@example.com');
    await user.type(screen.getByLabelText('Password'), 'short');
    await user.type(screen.getByLabelText('Confirm password'), 'short');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('at least 8 characters');

    await user.clear(screen.getByLabelText('Password'));
    await user.type(screen.getByLabelText('Password'), 'long enough 1');
    await user.clear(screen.getByLabelText('Confirm password'));
    await user.type(screen.getByLabelText('Confirm password'), 'long enough 2');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The passwords do not match.');

    await user.clear(screen.getByLabelText('Email'));
    await user.type(screen.getByLabelText('Email'), 'not-an-email');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('valid email');

    expect(backend.callsTo('POST', '/api/auth/signup')).toHaveLength(0);
  });

  it('signs up and lands on the dashboard with pairing instructions', async () => {
    const { user, backend } = renderApp('/signup');
    await screen.findByRole('heading', { name: 'Create your account' });

    await user.type(screen.getByLabelText('Email'), '  New@Example.com ');
    await user.type(screen.getByLabelText('Password'), 'a strong password');
    await user.type(screen.getByLabelText('Confirm password'), 'a strong password');
    await user.click(screen.getByRole('button', { name: 'Create account' }));

    expect(await screen.findByRole('heading', { name: 'Pair a PC' })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/$/);
    const [signup] = backend.callsTo('POST', '/api/auth/signup');
    expect(signup?.body).toEqual({ email: 'new@example.com', password: 'a strong password' });
    // Tokens never touch web storage: the access token lives in memory, the refresh token in an HttpOnly cookie.
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it('shows the server error for a wrong password', async () => {
    const { user } = renderApp('/login');
    await screen.findByRole('heading', { name: 'Sign in' });
    await user.type(screen.getByLabelText('Email'), TEST_USER.email);
    await user.type(screen.getByLabelText('Password'), 'wrong password');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid email or password.');
    expect(screen.getByTestId('location')).toHaveTextContent('/login');
  });

  it('signs in and returns to the page that was asked for', async () => {
    const { user } = renderApp('/settings');
    await screen.findByRole('heading', { name: 'Sign in' });
    await user.type(screen.getByLabelText('Email'), TEST_USER.email);
    await user.type(screen.getByLabelText('Password'), TEST_PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText(TEST_USER.email)).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/settings');
  });

  it('restores the session from the refresh cookie on start-up', async () => {
    const backend = new FakeBackend().signedIn();
    renderApp('/', backend);
    expect(await screen.findByRole('heading', { name: 'My PCs' })).toBeInTheDocument();
    const [refresh] = backend.callsTo('POST', '/api/auth/refresh');
    expect(refresh?.headers['x-pc-remote-client']).toBe('web');
  });

  it('offers a retry when the server cannot be reached', async () => {
    const backend = new FakeBackend();
    backend.overrides.set('POST /api/auth/refresh', () => Promise.reject(new TypeError('Failed to fetch')));
    const { user } = renderApp('/', backend);
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot reach the server');

    backend.overrides.delete('POST /api/auth/refresh');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('signs out locally when the session is revoked elsewhere', async () => {
    const backend = new FakeBackend().signedIn();
    const { user } = renderApp('/pair', backend);
    const input = await screen.findByLabelText('6-digit code');

    // "Log out of all sessions" on another phone: the access token and the refresh cookie stop working.
    backend.expireAccessTokens();
    backend.sessionUser = null;
    await user.type(input, '123456');
    await user.click(screen.getByRole('button', { name: 'Pair' }));

    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/login'));
    // One retry after refreshing, never a loop.
    expect(backend.callsTo('POST', '/api/pairing/confirm')).toHaveLength(1);
  });
});
