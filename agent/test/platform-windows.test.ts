import { commandParamSchemas } from '@pc-remote/shared';
import { describe, expect, it } from 'vitest';
import {
  BATTERY_SCRIPT,
  createWindowsDriver,
  parseWindowsBattery,
  parseWindowsVolume,
  SLEEP_SCRIPT,
  VOLUME_SCRIPT,
  windowsPaths,
} from '../src/core/platform/windows.ts';
import { decodePowerShell, exitError, liveExec, mockRunner } from './helpers.ts';

const paths = windowsPaths('C:\\Windows');
const SHUTDOWN = 'C:\\Windows\\System32\\shutdown.exe';
const RUNDLL32 = 'C:\\Windows\\System32\\rundll32.exe';
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const PS_PREFIX = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand'];

function setup(stdout = '') {
  const { runner, calls } = mockRunner(() => ({ stdout, stderr: '' }));
  return { driver: createWindowsDriver(liveExec(runner), paths), calls };
}

describe('Windows command mapping', () => {
  it('maps power actions to shutdown.exe / rundll32 with fixed arguments', async () => {
    const { driver, calls } = setup();
    await driver.shutdown();
    await driver.restart();
    await driver.logOff();
    await driver.lock();
    expect(calls.map(({ file, args }) => ({ file, args }))).toEqual([
      { file: SHUTDOWN, args: ['/s', '/t', '0'] },
      { file: SHUTDOWN, args: ['/r', '/t', '0'] },
      { file: SHUTDOWN, args: ['/l'] },
      { file: RUNDLL32, args: ['user32.dll,LockWorkStation'] },
    ]);
  });

  it('puts the PC to sleep with a fixed, encoded PowerShell script', async () => {
    const { driver, calls } = setup();
    await driver.sleep();
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.file).toBe(POWERSHELL);
    expect(call?.args.slice(0, 5)).toEqual(PS_PREFIX);
    expect(call?.args).toHaveLength(6);
    const script = decodePowerShell(call?.args[5] ?? '');
    expect(script).toContain(SLEEP_SCRIPT);
    expect(script).toContain('SetSuspendState');
  });

  it('passes volume values through environment variables, never inside the script', async () => {
    const { driver, calls } = setup('{"level":30,"muted":false}');
    expect(await driver.volume({ kind: 'set', level: 30 })).toEqual({ level: 30, muted: false });
    await driver.volume({ kind: 'up', step: 5 });
    await driver.volume({ kind: 'down', step: 15 });
    await driver.volume({ kind: 'mute', mode: 'toggle' });
    await driver.volume({ kind: 'mute', mode: 'unmute' });
    expect(calls.map((c) => c.options?.env)).toEqual([
      { PCREMOTE_VOLUME_OP: 'set', PCREMOTE_VOLUME_VALUE: '30' },
      { PCREMOTE_VOLUME_OP: 'up', PCREMOTE_VOLUME_VALUE: '5' },
      { PCREMOTE_VOLUME_OP: 'down', PCREMOTE_VOLUME_VALUE: '15' },
      { PCREMOTE_VOLUME_OP: 'toggle', PCREMOTE_VOLUME_VALUE: '0' },
      { PCREMOTE_VOLUME_OP: 'unmute', PCREMOTE_VOLUME_VALUE: '0' },
    ]);
    // Every call runs the identical constant script: user input can never alter the code.
    const scripts = new Set(calls.map((c) => c.args[5]));
    expect(scripts.size).toBe(1);
    expect(decodePowerShell(calls[0]?.args[5] ?? '')).toContain(VOLUME_SCRIPT);
    for (const call of calls) expect(call.args.slice(0, 5)).toEqual(PS_PREFIX);
  });

  it('opens validated URLs as a single argument (no shell, no splitting)', async () => {
    const { driver, calls } = setup();
    const parsed = commandParamSchemas.open_url.parse({ url: 'https://example.com/search?q=a&b=$(calc)|whoami' });
    await driver.openUrl(parsed.url);
    expect(calls).toEqual([
      expect.objectContaining({
        file: RUNDLL32,
        args: ['url.dll,FileProtocolHandler', 'https://example.com/search?q=a&b=$(calc)|whoami'],
      }),
    ]);
  });

  it('aborts an OS-level shutdown with shutdown /a and ignores "nothing to abort"', async () => {
    const { runner, calls } = mockRunner(() => {
      throw exitError(1116, 'Unable to abort the system shutdown because no shutdown was in progress.');
    });
    const driver = createWindowsDriver(liveExec(runner), paths);
    await expect(driver.abortOsShutdown()).resolves.toBeUndefined();
    expect(calls).toEqual([expect.objectContaining({ file: SHUTDOWN, args: ['/a'] })]);
  });

  it('reads the battery with a read-only probe', async () => {
    const { driver, calls } = setup('{"EstimatedChargeRemaining":76,"BatteryStatus":2}');
    expect(await driver.battery()).toEqual({ percent: 76, charging: true });
    expect(decodePowerShell(calls[0]?.args[5] ?? '')).toContain(BATTERY_SCRIPT);
  });
});

describe('Windows output parsers', () => {
  it('parses volume JSON', () => {
    expect(parseWindowsVolume('{"level":42,"muted":true}\r\n')).toEqual({ level: 42, muted: true });
    expect(parseWindowsVolume('garbage')).toBeNull();
    expect(parseWindowsVolume('{"level":"x"}')).toBeNull();
  });

  it('parses battery JSON (desktop PCs have none)', () => {
    expect(parseWindowsBattery('')).toBeNull();
    expect(parseWindowsBattery('{"EstimatedChargeRemaining":55,"BatteryStatus":1}')).toEqual({
      percent: 55,
      charging: false,
    });
    expect(parseWindowsBattery('{"BatteryStatus":1}')).toBeNull();
  });
});
