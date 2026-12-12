import { describe, expect, it, vi } from 'vitest';
import { Store } from '../src/state/store.ts';
import { makeCommand, makeDevice } from './helpers.tsx';

describe('Store', () => {
  it('notifies subscribers and returns stable state between changes', () => {
    const store = new Store();
    const listener = vi.fn();
    store.subscribe(listener);
    const before = store.getState();
    expect(store.getState()).toBe(before);
    store.setDevices([makeDevice()]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getState()).not.toBe(before);
    expect(store.getState().devicesLoaded).toBe(true);
  });

  it('applies live device status without losing the last known stats', () => {
    const store = new Store();
    store.setDevices([makeDevice()]);
    store.apply({
      type: 'device_status',
      deviceId: 'dev-1',
      online: false,
      paused: false,
      dryRun: false,
      lastSeenAt: '2026-12-01T10:00:00.000Z',
      stats: null,
    });
    const device = store.getState().devices['dev-1'];
    expect(device?.online).toBe(false);
    expect(device?.lastSeenAt).toBe('2026-12-01T10:00:00.000Z');
    expect(device?.stats?.cpuPercent).toBe(23);
  });

  it('applies v2 state (features, keep awake, schedule) and live media', () => {
    const store = new Store();
    store.setDevices([makeDevice()]);
    store.apply({
      type: 'device_status',
      deviceId: 'dev-1',
      online: true,
      paused: false,
      dryRun: false,
      lastSeenAt: null,
      stats: null,
      features: ['media', 'apps', 'from_the_future'],
      keepAwake: true,
      scheduled: { action: 'restart', at: '2026-12-24T22:00:00.000Z' },
    });
    store.apply({
      type: 'device_media',
      deviceId: 'dev-1',
      nowPlaying: { title: 'Song', artist: 'Band', app: 'Spotify', status: 'playing', art: null },
    });
    let device = store.getState().devices['dev-1'];
    expect(device?.features).toEqual(['media', 'apps']);
    expect(device?.keepAwake).toBe(true);
    expect(device?.scheduled).toEqual({ action: 'restart', at: '2026-12-24T22:00:00.000Z' });
    expect(device?.nowPlaying?.title).toBe('Song');

    // A v1 server sends none of the v2 fields: the known state stays; going offline stops the music.
    store.apply({ type: 'device_status', deviceId: 'dev-1', online: false, paused: false, dryRun: false, lastSeenAt: null, stats: null });
    device = store.getState().devices['dev-1'];
    expect(device?.keepAwake).toBe(true);
    expect(device?.scheduled?.action).toBe('restart');
    expect(device?.nowPlaying).toBeNull();
  });

  it('ignores status for PCs it does not know (never invents devices)', () => {
    const store = new Store();
    store.setDevices([]);
    store.apply({ type: 'device_status', deviceId: 'other', online: true, paused: false, dryRun: false, lastSeenAt: null, stats: null });
    expect(store.getState().devices).toEqual({});
  });

  it('never moves a command back to an earlier status (out-of-order events)', () => {
    const store = new Store();
    const pending = makeCommand({ id: 'c1', type: 'lock' });
    const succeeded = { ...pending, status: 'succeeded' as const, completedAt: new Date().toISOString() };
    store.upsertCommand(succeeded);
    store.upsertCommand({ ...pending, status: 'delivered' });
    expect(store.getState().commands['dev-1']?.[0]?.status).toBe('succeeded');

    // A history response that is older than a live update does not overwrite it either.
    store.setCommands('dev-1', [pending]);
    expect(store.getState().commands['dev-1']?.[0]?.status).toBe('succeeded');
  });

  it('keeps the history newest first and merges live updates', () => {
    const store = new Store();
    const older = makeCommand({ id: 'old', type: 'lock', createdAt: '2026-12-01T10:00:00.000Z' });
    const newer = makeCommand({ id: 'new', type: 'sleep', createdAt: '2026-12-01T11:00:00.000Z' });
    store.upsertCommand(older);
    store.setCommands('dev-1', [newer]);
    expect(store.getState().commands['dev-1']?.map((c) => c.id)).toEqual(['new', 'old']);
  });

  it('forgets a removed PC and its history', () => {
    const store = new Store();
    store.setDevices([makeDevice()]);
    store.upsertCommand(makeCommand({ type: 'lock' }));
    store.apply({ type: 'device_removed', deviceId: 'dev-1' });
    expect(store.getState().devices['dev-1']).toBeUndefined();
    expect(store.getState().commands['dev-1']).toBeUndefined();
  });

  it('reset() clears everything (used on sign-out)', () => {
    const store = new Store();
    store.setDevices([makeDevice()]);
    store.setLive(true);
    store.setUnlock('dev-1', 'token', Date.now() + 60_000);
    store.reset();
    // Unlock tokens go too: signing out must lock every PC again.
    expect(store.getState()).toEqual({ devices: {}, devicesLoaded: false, loadError: null, commands: {}, live: false, unlocks: {} });
  });
});
