import { describe, expect, it } from 'vitest';
import {
  buildPairUrl,
  COMMAND_FEATURE,
  COMMAND_META,
  COMMAND_TYPES,
  commandParamSchemas,
  extractPairingCode,
  isSafeHttpUrl,
  needsPowerNotice,
  featureListSchema,
  parseCommandRequest,
  scheduleTimeError,
} from '../src/index.ts';

describe('command whitelist', () => {
  it('has metadata and a param schema for every command type', () => {
    for (const type of COMMAND_TYPES) {
      expect(COMMAND_META[type]).toBeDefined();
      expect(commandParamSchemas[type]).toBeDefined();
    }
  });

  it('marks exactly shutdown, restart, log off and scheduling them as destructive', () => {
    const destructive = COMMAND_TYPES.filter((t) => COMMAND_META[t].destructive).sort();
    expect(destructive).toEqual(['log_off', 'restart', 'schedule_action', 'shutdown']);
  });

  it('rejects unknown command types (no arbitrary execution)', () => {
    for (const type of ['exec', 'shell', 'run', 'powershell', '', 'SHUTDOWN']) {
      expect(parseCommandRequest({ type, params: {} }).ok).toBe(false);
    }
    expect(parseCommandRequest({ type: 'lock', params: { cmd: 'rm -rf /' } }).ok).toBe(false);
    expect(parseCommandRequest(null).ok).toBe(false);
    expect(parseCommandRequest('shutdown').ok).toBe(false);
  });

  it('applies defaults', () => {
    expect(parseCommandRequest({ type: 'shutdown' })).toEqual({
      ok: true,
      value: { type: 'shutdown', params: { delaySeconds: 0 } },
    });
    expect(parseCommandRequest({ type: 'volume_up', params: {} })).toEqual({
      ok: true,
      value: { type: 'volume_up', params: { step: 10 } },
    });
    expect(parseCommandRequest({ type: 'volume_mute' })).toEqual({
      ok: true,
      value: { type: 'volume_mute', params: { mode: 'toggle' } },
    });
  });

  it('validates shutdown delays against the fixed options', () => {
    for (const delaySeconds of [0, 60, 300, 1800]) {
      expect(parseCommandRequest({ type: 'shutdown', params: { delaySeconds } }).ok).toBe(true);
    }
    for (const delaySeconds of [-1, 1, 59, 3600, 1.5, '60', null]) {
      expect(parseCommandRequest({ type: 'shutdown', params: { delaySeconds } }).ok).toBe(false);
    }
  });

  it('validates volume levels and steps', () => {
    expect(parseCommandRequest({ type: 'volume_set', params: { level: 0 } }).ok).toBe(true);
    expect(parseCommandRequest({ type: 'volume_set', params: { level: 100 } }).ok).toBe(true);
    for (const level of [-1, 101, 50.5, '50', undefined]) {
      expect(parseCommandRequest({ type: 'volume_set', params: { level } }).ok).toBe(false);
    }
    expect(parseCommandRequest({ type: 'volume_up', params: { step: 0 } }).ok).toBe(false);
    expect(parseCommandRequest({ type: 'volume_down', params: { step: 51 } }).ok).toBe(false);
    expect(parseCommandRequest({ type: 'volume_mute', params: { mode: 'loud' } }).ok).toBe(false);
  });

  it('validates message text', () => {
    expect(parseCommandRequest({ type: 'show_message', params: { text: 'Dinner is ready!' } })).toEqual({
      ok: true,
      value: { type: 'show_message', params: { text: 'Dinner is ready!' } },
    });
    expect(parseCommandRequest({ type: 'show_message', params: { text: '   ' } }).ok).toBe(false);
    expect(parseCommandRequest({ type: 'show_message', params: { text: 'x'.repeat(501) } }).ok).toBe(false);
    expect(parseCommandRequest({ type: 'show_message', params: { text: 'bell\u0007' } }).ok).toBe(false);
    expect(parseCommandRequest({ type: 'show_message', params: { text: 'line 1\nline 2' } }).ok).toBe(true);
  });

  it('only allows http(s) URLs and normalises them', () => {
    const ok = parseCommandRequest({ type: 'open_url', params: { url: 'https://example.com/a b?q="x"' } });
    expect(ok.ok).toBe(false); // whitespace is rejected outright

    const normalised = parseCommandRequest({ type: 'open_url', params: { url: 'HTTPS://Example.com/path?q="x"' } });
    expect(normalised).toEqual({
      ok: true,
      value: { type: 'open_url', params: { url: 'https://example.com/path?q=%22x%22' } },
    });

    for (const url of [
      'javascript:alert(1)',
      'file:///C:/Windows/System32/cmd.exe',
      'data:text/html,<script>alert(1)</script>',
      'ms-settings:privacy',
      'vbscript:msgbox(1)',
      '\\\\attacker\\share',
      'https://user:pass@example.com',
      'http://',
      'example.com',
      'https://example.com/\u0000',
      `https://example.com/${'a'.repeat(2100)}`,
    ]) {
      expect(parseCommandRequest({ type: 'open_url', params: { url } }).ok, url).toBe(false);
    }
  });

  it('decides which commands need the on-PC notice', () => {
    expect(needsPowerNotice({ type: 'shutdown', params: { delaySeconds: 0 } })).toBe(true);
    expect(needsPowerNotice({ type: 'shutdown', params: { delaySeconds: 60 } })).toBe(false);
    expect(needsPowerNotice({ type: 'restart', params: {} })).toBe(true);
    expect(needsPowerNotice({ type: 'log_off', params: {} })).toBe(true);
    expect(needsPowerNotice({ type: 'lock', params: {} })).toBe(false);
    expect(needsPowerNotice({ type: 'sleep', params: {} })).toBe(false);
  });
});

describe('isSafeHttpUrl', () => {
  it('accepts normal web URLs', () => {
    expect(isSafeHttpUrl('https://example.com')).toBe(true);
    expect(isSafeHttpUrl('http://192.168.1.10:8080/x?y=1#z')).toBe(true);
  });
});

describe('pairing URLs', () => {
  it('builds a URL with the code in the fragment', () => {
    expect(buildPairUrl('https://remote.example.com/', '123456')).toBe(
      'https://remote.example.com/pair#code=123456',
    );
  });

  it('extracts codes from bare text and URLs', () => {
    expect(extractPairingCode(' 123456 ')).toBe('123456');
    expect(extractPairingCode('https://x.example/pair#code=654321')).toBe('654321');
    expect(extractPairingCode('https://x.example/pair?code=111222')).toBe('111222');
    expect(extractPairingCode('https://x.example/pair#code=1234567')).toBeNull();
    expect(extractPairingCode('12345')).toBeNull();
    expect(extractPairingCode('hello')).toBeNull();
  });
});

describe('v2 command parameters', () => {
  it('accepts only valid parameters for the new commands', () => {
    const ok = (type: string, params: unknown) => parseCommandRequest({ type, params }).ok;
    expect(ok('close_app', { pid: 42, name: 'notepad' })).toBe(true);
    expect(ok('close_app', { pid: 0, name: 'notepad' })).toBe(false);
    expect(ok('close_app', { pid: 42, name: '' })).toBe(false);
    expect(ok('close_app', { pid: 42, name: 'notepad', force: true })).toBe(false);
    expect(ok('brightness_set', { level: 0 })).toBe(true);
    expect(ok('brightness_set', { level: 100.5 })).toBe(false);
    expect(ok('keep_awake', { enabled: true })).toBe(true);
    expect(ok('keep_awake', {})).toBe(false);
    expect(ok('clipboard_set', { text: 'x'.repeat(10_000) })).toBe(true);
    expect(ok('clipboard_set', { text: 'x'.repeat(10_001) })).toBe(false);
    expect(ok('clipboard_set', { text: 'a\u0000b' })).toBe(false);
    expect(ok('schedule_action', { action: 'sleep', at: '2026-12-24T22:00:00.000Z' })).toBe(true);
    expect(ok('schedule_action', { action: 'sleep', at: '2026-12-24T23:00:00+01:00' })).toBe(true);
    expect(ok('schedule_action', { action: 'sleep', at: 'tomorrow' })).toBe(false);
    expect(ok('schedule_action', { action: 'log_off', at: '2026-12-24T22:00:00.000Z' })).toBe(false);
    expect(ok('find_pc', { seconds: 600 })).toBe(false);
  });

  it('checks the schedule window against a clock', () => {
    const now = Date.parse('2026-12-12T10:00:00Z');
    expect(scheduleTimeError(now + 30_000, now)).toBe('Pick a time at least a minute from now.');
    expect(scheduleTimeError(now + 61_000, now)).toBeNull();
    expect(scheduleTimeError(now + 7 * 86_400_000, now)).toBeNull();
    expect(scheduleTimeError(now + 7 * 86_400_000 + 1, now)).toBe('Pick a time within the next 7 days.');
    expect(scheduleTimeError(Number.NaN, now)).toBe('Enter a valid time.');
  });

  it('maps every v2 command to the feature it needs, and v1 commands to none', () => {
    expect(COMMAND_FEATURE.lock).toBeUndefined();
    expect(COMMAND_FEATURE.close_app).toBe('apps');
    expect(COMMAND_FEATURE.schedule_action).toBe('schedule');
    const v2 = COMMAND_TYPES.slice(COMMAND_TYPES.indexOf('media_play_pause'));
    expect(v2.every((type) => COMMAND_FEATURE[type] !== undefined)).toBe(true);
  });

  it('drops unknown feature names instead of rejecting the list', () => {
    expect(featureListSchema.parse(['apps', 'warp_drive', 'apps', 'media'])).toEqual(['apps', 'media']);
  });
});
