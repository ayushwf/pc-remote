import { describe, expect, it } from 'vitest';
import {
  createDarwinDriver,
  MEDIA_JXA,
  parseDarwinApps,
  parseDarwinBattery,
  parseDarwinVolume,
  QUIT_APP_JXA,
  VOLUME_APPLESCRIPT,
} from '../src/core/platform/darwin.ts';
import { liveExec, mockRunner } from './helpers.ts';

function setup(stdout = '') {
  const { runner, calls } = mockRunner(() => ({ stdout, stderr: '' }));
  return { driver: createDarwinDriver(liveExec(runner)), calls };
}

const scriptArgs = VOLUME_APPLESCRIPT.flatMap((line) => ['-e', line]);

describe('macOS command mapping', () => {
  it('maps power actions to osascript / pmset with fixed arguments', async () => {
    const { driver, calls } = setup();
    await driver.shutdown();
    await driver.restart();
    await driver.logOff();
    await driver.sleep();
    await driver.lock();
    expect(calls.map(({ file, args }) => ({ file, args }))).toEqual([
      { file: '/usr/bin/osascript', args: ['-e', 'tell application "System Events" to shut down'] },
      { file: '/usr/bin/osascript', args: ['-e', 'tell application "System Events" to restart'] },
      { file: '/usr/bin/osascript', args: ['-e', 'tell application "loginwindow" to «event aevtrlgo»'] },
      { file: '/usr/bin/pmset', args: ['sleepnow'] },
      { file: '/usr/bin/pmset', args: ['displaysleepnow'] },
    ]);
  });

  it('passes volume values as separate argv items to a fixed AppleScript', async () => {
    const { driver, calls } = setup('35,false\n');
    expect(await driver.volume({ kind: 'set', level: 35 })).toEqual({ level: 35, muted: false });
    await driver.volume({ kind: 'up', step: 10 });
    await driver.volume({ kind: 'mute', mode: 'mute' });
    expect(calls.map((c) => c.args)).toEqual([
      [...scriptArgs, 'set', '35'],
      [...scriptArgs, 'up', '10'],
      [...scriptArgs, 'mute', '0'],
    ]);
    for (const call of calls) expect(call.file).toBe('/usr/bin/osascript');
  });

  it('opens URLs with /usr/bin/open as one argument', async () => {
    const { driver, calls } = setup();
    await driver.openUrl('https://example.com/a?b=1;rm%20-rf');
    expect(calls).toEqual([expect.objectContaining({ file: '/usr/bin/open', args: ['https://example.com/a?b=1;rm%20-rf'] })]);
  });

  it('has nothing to abort at OS level (shutdowns are scheduled by the agent)', async () => {
    const { driver, calls } = setup();
    await driver.abortOsShutdown();
    expect(calls).toHaveLength(0);
  });

  it('parses pmset and volume output', async () => {
    expect(parseDarwinVolume('100,true')).toEqual({ level: 100, muted: true });
    expect(parseDarwinVolume('missing value,false')).toBeNull();
    expect(parseDarwinBattery("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=123)\t81%; discharging; 4:01 remaining")).toEqual({
      percent: 81,
      charging: false,
    });
    expect(parseDarwinBattery(' -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining')).toEqual({
      percent: 100,
      charging: true,
    });
    expect(parseDarwinBattery("Now drawing from 'AC Power'")).toBeNull();
    const { driver } = setup(' -InternalBattery-0 (id=1)\t50%; charging; 1:00 remaining');
    expect(await driver.battery()).toEqual({ percent: 50, charging: true });
  });
});

describe('macOS v2', () => {
  it('passes media actions and app names as argv items to fixed JXA scripts', async () => {
    const { driver, calls } = setup('');
    await driver.mediaControl('next');
    await driver.closeApp({ pid: 10, name: 'TextEdit"; do shell script "x' });
    expect(calls[0]).toMatchObject({ file: '/usr/bin/osascript', args: ['-l', 'JavaScript', '-e', MEDIA_JXA, 'next'] });
    expect(calls[1]).toMatchObject({ file: '/usr/bin/osascript', args: ['-l', 'JavaScript', '-e', QUIT_APP_JXA, 'TextEdit"; do shell script "x'] });
  });

  it('offers media and apps, but not now playing or brightness', async () => {
    const { driver } = setup('');
    expect(await driver.probeFeatures()).toEqual(['media', 'apps']);
    expect(await driver.getBrightness()).toBeNull();
    await expect(driver.setBrightness(50)).rejects.toThrow('not supported');
  });

  it('parses the app list', () => {
    expect(parseDarwinApps('[{"pid":5,"name":"Safari"},{"pid":0,"name":"x"},{"name":"y"}]')).toEqual([
      { pid: 5, name: 'Safari', title: '', icon: null },
    ]);
    expect(parseDarwinApps('oops')).toEqual([]);
  });
});
