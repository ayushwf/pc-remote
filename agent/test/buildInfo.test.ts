import { describe, expect, it } from 'vitest';
import { backoffDelay } from '../src/core/backoff.ts';
import { agentSocketUrl, IS_PRODUCTION_BUILD, normaliseServerUrl, resolveDryRun } from '../src/core/buildInfo.ts';
import { desktopExecQuote } from '../src/core/desktopEntry.ts';

describe('dry-run resolution', () => {
  it('tests run as a development build', () => {
    expect(IS_PRODUCTION_BUILD).toBe(false);
  });

  it('development builds are always dry-run, even if DRY_RUN=false', () => {
    expect(resolveDryRun(false, {})).toEqual({ dryRun: true, note: null });
    expect(resolveDryRun(false, { DRY_RUN: 'true' })).toEqual({ dryRun: true, note: null });
    const forced = resolveDryRun(false, { DRY_RUN: 'false' });
    expect(forced.dryRun).toBe(true);
    expect(forced.note).toMatch(/ignored/);
  });

  it('production builds execute for real unless DRY_RUN=true', () => {
    expect(resolveDryRun(true, {})).toEqual({ dryRun: false, note: null });
    expect(resolveDryRun(true, { DRY_RUN: 'false' })).toEqual({ dryRun: false, note: null });
    expect(resolveDryRun(true, { DRY_RUN: 'TRUE' })).toEqual({ dryRun: true, note: null });
    expect(resolveDryRun(true, { DRY_RUN: '1' })).toEqual({ dryRun: true, note: null });
  });
});

describe('server address', () => {
  it('normalises and validates', () => {
    expect(normaliseServerUrl(' https://remote.example.com/ ')).toBe('https://remote.example.com');
    expect(normaliseServerUrl('http://localhost:8080')).toBe('http://localhost:8080');
    expect(normaliseServerUrl('https://example.com/pc-remote/')).toBe('https://example.com/pc-remote');
    expect(normaliseServerUrl('ftp://example.com')).toBeNull();
    expect(normaliseServerUrl('https://user:pw@example.com')).toBeNull();
    expect(normaliseServerUrl('https://example.com/?x=1')).toBeNull();
    expect(normaliseServerUrl('not a url')).toBeNull();
  });

  it('derives the agent socket URL', () => {
    expect(agentSocketUrl('https://remote.example.com')).toBe('wss://remote.example.com/ws/agent');
    expect(agentSocketUrl('http://localhost:8080')).toBe('ws://localhost:8080/ws/agent');
  });
});

describe('reconnect backoff', () => {
  const noJitter = { baseMs: 1000, maxMs: 60_000, jitter: 0 };

  it('doubles each attempt up to the cap', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 30].map((n) => backoffDelay(n, noJitter))).toEqual([
      1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000,
    ]);
  });

  it('applies bounded jitter', () => {
    const options = { baseMs: 1000, maxMs: 60_000, jitter: 0.2 };
    expect(backoffDelay(0, options, () => 0)).toBe(800);
    expect(backoffDelay(0, options, () => 1)).toBe(1200);
    expect(backoffDelay(10, options, () => 1)).toBe(72_000);
  });
});

describe('Linux autostart entry', () => {
  it('quotes the executable path safely', () => {
    expect(desktopExecQuote('/opt/PC Remote/pc-remote')).toBe('"/opt/PC Remote/pc-remote"');
    expect(desktopExecQuote('/tmp/a"b$c`d')).toBe('"/tmp/a\\\\"b\\\\$c\\\\`d"');
    expect(() => desktopExecQuote('/tmp/a\nExec=evil')).toThrow();
  });
});
