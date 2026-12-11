import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { apiError, FakeBackend, makeDevice, renderApp, TEST_PASSWORD, TEST_USER } from './helpers.tsx';

function backendWithCode(code = '123456') {
  const backend = new FakeBackend().signedIn();
  backend.pairingCodes.set(code, makeDevice({ id: 'dev-new', name: 'Gaming PC' }));
  return backend;
}

describe('pairing', () => {
  it('pairs a PC with the 6-digit code', async () => {
    const backend = backendWithCode();
    const { user } = renderApp('/pair', backend);
    await user.type(await screen.findByLabelText('6-digit code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Pair' }));

    expect(await screen.findByRole('heading', { name: 'Paired with Gaming PC' })).toBeInTheDocument();
    expect(backend.callsTo('POST', '/api/pairing/confirm')[0]?.body).toEqual({ code: '123456' });

    await user.click(screen.getByRole('button', { name: 'Open Gaming PC' }));
    expect(await screen.findByRole('heading', { name: 'Power' })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/devices/dev-new');
  });

  it('only accepts digits and enables Pair once six are entered', async () => {
    const { user } = renderApp('/pair', backendWithCode());
    const input = await screen.findByLabelText('6-digit code');
    const pair = screen.getByRole('button', { name: 'Pair' });
    await user.type(input, 'a1b2c3');
    expect(input).toHaveValue('123');
    expect(pair).toBeDisabled();
    await user.type(input, '4567');
    expect(input).toHaveValue('123456');
    expect(pair).toBeEnabled();
  });

  it('explains a wrong or expired code', async () => {
    const { user } = renderApp('/pair', backendWithCode());
    await user.type(await screen.findByLabelText('6-digit code'), '000000');
    await user.click(screen.getByRole('button', { name: 'Pair' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That code is wrong or has expired');
  });

  it('tells the user to wait when pairing attempts are rate limited', async () => {
    const backend = backendWithCode();
    backend.overrides.set('POST /api/pairing/confirm', () => apiError(429, 'rate_limited', 'Too many requests'));
    const { user } = renderApp('/pair', backend);
    await user.type(await screen.findByLabelText('6-digit code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Pair' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many attempts');
  });

  it('pairs straight away from the QR link and removes the code from the address', async () => {
    const backend = backendWithCode('654321');
    renderApp('/pair#code=654321', backend);
    expect(await screen.findByRole('heading', { name: 'Paired with Gaming PC' })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/pair$/);
    expect(backend.callsTo('POST', '/api/pairing/confirm')).toHaveLength(1);
  });

  it('keeps the QR code through sign-in, then pairs', async () => {
    const backend = new FakeBackend();
    backend.pairingCodes.set('112233', makeDevice({ id: 'dev-new', name: 'Gaming PC' }));
    const { user } = renderApp('/pair#code=112233', backend);

    await screen.findByRole('heading', { name: 'Sign in' });
    await user.type(screen.getByLabelText('Email'), TEST_USER.email);
    await user.type(screen.getByLabelText('Password'), TEST_PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('heading', { name: 'Paired with Gaming PC' })).toBeInTheDocument();
  });

  it('extracts the code from a pasted pairing link', async () => {
    const { user } = renderApp('/pair', backendWithCode());
    const input = await screen.findByLabelText('6-digit code');
    await user.click(input);
    await user.paste('https://remote.example.com/pair#code=987654');
    expect(input).toHaveValue('987654');
  });

  it('falls back to typing the code when the camera is unavailable', async () => {
    const { user } = renderApp('/pair', backendWithCode());
    await user.click(await screen.findByRole('button', { name: 'Scan QR code' }));
    // jsdom has no camera (and is not a secure context), like a phone browser on plain http.
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Type the code instead'));
    expect(screen.getByLabelText('6-digit code')).toBeInTheDocument();
  });

  it('shows the new PC on the dashboard after pairing', async () => {
    const { user } = renderApp('/pair', backendWithCode());
    await user.type(await screen.findByLabelText('6-digit code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Pair' }));
    await user.click(await screen.findByRole('link', { name: 'Back to my PCs' }));
    expect(await screen.findByText('Gaming PC')).toBeInTheDocument();
  });
});
