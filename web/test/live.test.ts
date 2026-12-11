import { WS_CLOSE } from '@pc-remote/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../src/api/client.ts';
import { defaultSocketUrl, LiveClient } from '../src/api/live.ts';
import { FakeBackend } from './helpers.tsx';

class FakeSocket {
  static instances: FakeSocket[] = [];
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  closedWith: number | null = null;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code: number): void {
    this.closedWith = code;
  }

  open(): void {
    this.onopen?.();
  }

  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  drop(code: number): void {
    this.onclose?.({ code });
  }
}

async function flush() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe('LiveClient', () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function start() {
    const backend = new FakeBackend().signedIn();
    const api = new ApiClient('', backend.fetch);
    await api.restoreSession();
    const onMessage = vi.fn();
    const onConnectionChange = vi.fn();
    const live = new LiveClient(api, { onMessage, onConnectionChange }, 'ws://localhost/ws/client');
    live.start();
    await flush();
    return { backend, api, live, onMessage, onConnectionChange };
  }

  it('authenticates with the access token in the first frame, not the URL', async () => {
    const { onConnectionChange, onMessage } = await start();
    const socket = FakeSocket.instances[0];
    if (!socket) throw new Error('no socket');
    expect(socket.url).toBe('ws://localhost/ws/client');
    socket.open();
    expect(JSON.parse(socket.sent[0] ?? '{}')).toEqual({ type: 'auth', accessToken: 'access-1' });

    socket.receive({ type: 'auth_ok', userId: 'user-1' });
    expect(onConnectionChange).toHaveBeenLastCalledWith(true);
    socket.receive({ type: 'not_a_real_message' });
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it('reconnects with backoff after the connection drops', async () => {
    const { onConnectionChange } = await start();
    FakeSocket.instances[0]?.drop(1006);
    expect(onConnectionChange).toHaveBeenLastCalledWith(false);
    expect(FakeSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1300);
    await flush();
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('refreshes the access token when the server says it expired (4001)', async () => {
    const { backend } = await start();
    FakeSocket.instances[0]?.drop(WS_CLOSE.unauthorized);
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(backend.callsTo('POST', '/api/auth/refresh')).toHaveLength(2);
    const second = FakeSocket.instances[1];
    second?.open();
    expect(JSON.parse(second?.sent[0] ?? '{}')).toEqual({ type: 'auth', accessToken: 'access-2' });
  });

  it('stops for good when stopped', async () => {
    const { live } = await start();
    const socket = FakeSocket.instances[0];
    live.stop();
    expect(socket?.closedWith).toBe(WS_CLOSE.normal);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('derives the socket URL from the page or the API origin', () => {
    expect(defaultSocketUrl('https://api.example.com/')).toBe('wss://api.example.com/ws/client');
    expect(defaultSocketUrl('')).toBe(`ws://${window.location.host}/ws/client`);
  });
});
