import { describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError } from '../src/api/client.ts';
import { FakeBackend, json, TEST_PASSWORD, TEST_USER } from './helpers.tsx';

describe('ApiClient', () => {
  it("learns the server's clock from the Date header of its answers", async () => {
    const backend = new FakeBackend().signedIn();
    // This phone's clock is 3 h 17 min behind the server's.
    const skew = (3 * 60 + 17) * 60_000;
    backend.overrides.set('GET /api/devices', () => {
      const response = json(200, { devices: [] });
      response.headers.set('date', new Date(Date.now() + skew).toUTCString());
      return response;
    });
    const api = new ApiClient('', backend.fetch);
    await api.restoreSession();
    expect(Math.abs(api.serverNow() - Date.now())).toBeLessThan(2_000);
    await api.listDevices();
    expect(Math.abs(api.serverNow() - (Date.now() + skew))).toBeLessThan(2_000);
  });

  it('shares one refresh between concurrent requests', async () => {
    const backend = new FakeBackend().signedIn();
    const api = new ApiClient('', backend.fetch);
    await api.restoreSession();
    backend.expireAccessTokens();

    await Promise.all([api.listDevices(), api.listDevices(), api.listDevices()]);
    // One refresh at start-up and one shared by the three requests that got 401.
    expect(backend.callsTo('POST', '/api/auth/refresh')).toHaveLength(2);
    expect(backend.callsTo('GET', '/api/devices')).toHaveLength(6);
  });

  it('refreshes before the access token expires', async () => {
    const backend = new FakeBackend().signedIn();
    let issued = 0;
    backend.overrides.set('POST /api/auth/refresh', () => {
      issued += 1;
      // Expires in 10 s: inside the 30 s safety margin, so the next request refreshes first.
      return json(200, { user: TEST_USER, accessToken: `short-${issued}`, accessTokenExpiresAt: new Date(Date.now() + 10_000).toISOString() });
    });
    const api = new ApiClient('', backend.fetch);
    await api.restoreSession();
    expect(await api.getAccessToken()).toBe('short-2');
  });

  it('clears the session when the refresh token is rejected', async () => {
    const backend = new FakeBackend();
    const api = new ApiClient('', backend.fetch);
    const changes = vi.fn();
    api.onAuthChange(changes);
    await api.login(TEST_USER.email, TEST_PASSWORD);
    expect(changes).toHaveBeenLastCalledWith(TEST_USER);

    backend.expireAccessTokens();
    backend.sessionUser = null;
    await expect(api.listDevices()).rejects.toMatchObject({ status: 401 });
    expect(api.user).toBeNull();
    expect(changes).toHaveBeenLastCalledWith(null);
    expect(await api.getAccessToken()).toBeNull();
  });

  it('sends the CSRF header and cookies with every request', async () => {
    const calls: RequestInit[] = [];
    const api = new ApiClient('https://api.example.com', (_input, init) => {
      calls.push(init ?? {});
      return Promise.resolve(json(401, { error: { code: 'unauthorized', message: 'nope' } }));
    });
    expect(await api.restoreSession()).toBeNull();
    expect(calls[0]?.credentials).toBe('include');
    expect(new Headers(calls[0]?.headers).get('x-pc-remote-client')).toBe('web');
  });

  it('turns network failures into a friendly error', async () => {
    const api = new ApiClient('', () => Promise.reject(new TypeError('Failed to fetch')));
    await expect(api.login('a@example.com', 'whatever1')).rejects.toEqual(
      new ApiError(0, 'network_error', 'Cannot reach the server. Check your internet connection.'),
    );
  });

  it('rejects responses that do not match the contract', async () => {
    const backend = new FakeBackend().signedIn();
    backend.overrides.set('GET /api/devices', () => json(200, { devices: [{ id: 1 }] }));
    const api = new ApiClient('', backend.fetch);
    await api.restoreSession();
    await expect(api.listDevices()).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('logs out on the server and locally even when the server is unreachable', async () => {
    const backend = new FakeBackend().signedIn();
    const api = new ApiClient('', backend.fetch);
    await api.restoreSession();
    backend.overrides.set('POST /api/auth/logout', () => Promise.reject(new TypeError('offline')));
    await expect(api.logout()).rejects.toBeInstanceOf(ApiError);
    expect(api.user).toBeNull();
  });
});
