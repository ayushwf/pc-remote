import { describe, expect, it } from 'vitest';
import {
  createLinuxDriver,
  type LinuxEnvironment,
  type LinuxFs,
  parseBrightnessctl,
  parsePlayerctlLine,
  parseWmctrl,
  readLinuxBattery,
} from '../src/core/platform/linux.ts';
import { enoent, liveExec, mockRunner, type RunHandler } from './helpers.ts';

const env: LinuxEnvironment = { sessionId: 'c2', username: 'alice' };

function setup(handler?: RunHandler, linuxEnv: LinuxEnvironment = env) {
  const { runner, calls } = mockRunner(handler);
  return { driver: createLinuxDriver(liveExec(runner), linuxEnv), calls };
}

describe('Linux command mapping', () => {
  it('maps power actions to systemctl / loginctl with fixed arguments', async () => {
    const { driver, calls } = setup();
    await driver.shutdown();
    await driver.restart();
    await driver.sleep();
    await driver.logOff();
    await driver.lock();
    expect(calls.map(({ file, args }) => ({ file, args }))).toEqual([
      { file: 'systemctl', args: ['poweroff'] },
      { file: 'systemctl', args: ['reboot'] },
      { file: 'systemctl', args: ['suspend'] },
      { file: 'loginctl', args: ['terminate-session', 'c2'] },
      { file: 'loginctl', args: ['lock-session'] },
    ]);
  });

  it('falls back through screen lockers that are not installed', async () => {
    const { driver, calls } = setup(({ file }) => {
      if (file === 'loginctl' || file === 'xdg-screensaver') throw enoent(file);
      return { stdout: '', stderr: '' };
    });
    await driver.lock();
    expect(calls.map((c) => [c.file, ...c.args])).toEqual([
      ['loginctl', 'lock-session'],
      ['xdg-screensaver', 'lock'],
      ['gnome-screensaver-command', '-l'],
    ]);
  });

  it('reports a clear error when no screen locker exists', async () => {
    const { driver } = setup(({ file }) => {
      throw enoent(file);
    });
    await expect(driver.lock()).rejects.toThrow('No supported tool found to lock the screen');
  });

  it('does not fall back when a locker exists but fails', async () => {
    const { driver, calls } = setup(() => {
      throw Object.assign(new Error('failed'), { code: 1 });
    });
    await expect(driver.lock()).rejects.toThrow('failed');
    expect(calls).toHaveLength(1);
  });

  it('logs off by user name when the session id is unknown or unsafe', async () => {
    const a = setup(undefined, { sessionId: undefined, username: 'alice' });
    await a.driver.logOff();
    expect(a.calls[0]?.args).toEqual(['terminate-user', 'alice']);

    const b = setup(undefined, { sessionId: '2; reboot', username: 'bob' });
    await b.driver.logOff();
    expect(b.calls[0]?.args).toEqual(['terminate-user', 'bob']);

    const c = setup(undefined, { sessionId: '$(x)', username: '-rf' });
    await expect(c.driver.logOff()).rejects.toThrow('Cannot determine the session');
    expect(c.calls).toHaveLength(0);
  });

  it('changes the volume with wpctl (read, compute, set absolute)', async () => {
    let level = 0.4;
    let muted = true;
    const { driver, calls } = setup(({ file, args }) => {
      if (file !== 'wpctl') throw enoent(file);
      if (args[0] === 'get-volume') return { stdout: `Volume: ${level.toFixed(2)}${muted ? ' [MUTED]' : ''}\n`, stderr: '' };
      if (args[0] === 'set-volume') level = Number.parseInt(args[2] ?? '0', 10) / 100;
      if (args[0] === 'set-mute') muted = args[2] === '1' || (args[2] === 'toggle' && !muted);
      return { stdout: '', stderr: '' };
    });
    expect(await driver.volume({ kind: 'up', step: 15 })).toEqual({ level: 55, muted: false });
    expect(calls.map((c) => c.args)).toEqual([
      ['get-volume', '@DEFAULT_AUDIO_SINK@'],
      ['set-volume', '@DEFAULT_AUDIO_SINK@', '55%'],
      ['set-mute', '@DEFAULT_AUDIO_SINK@', '0'],
      ['get-volume', '@DEFAULT_AUDIO_SINK@'],
    ]);
    expect(await driver.volume({ kind: 'down', step: 80 })).toEqual({ level: 0, muted: false });
    expect(await driver.volume({ kind: 'mute', mode: 'toggle' })).toEqual({ level: 0, muted: true });
  });

  it('falls back to pactl when wpctl is not installed', async () => {
    const { driver, calls } = setup(({ file, args }) => {
      if (file === 'wpctl') throw enoent(file);
      if (args[0] === 'get-sink-volume') return { stdout: 'Volume: front-left: 26214 /  40% / -23.88 dB', stderr: '' };
      if (args[0] === 'get-sink-mute') return { stdout: 'Mute: no', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    await driver.volume({ kind: 'set', level: 70 });
    expect(calls.filter((c) => c.file === 'pactl').map((c) => c.args)).toContainEqual([
      'set-sink-volume',
      '@DEFAULT_SINK@',
      '70%',
    ]);
  });

  it('opens URLs with xdg-open as one argument', async () => {
    const { driver, calls } = setup();
    await driver.openUrl('https://example.com/?q=`id`');
    expect(calls).toEqual([expect.objectContaining({ file: 'xdg-open', args: ['https://example.com/?q=`id`'] })]);
  });

  it('reads the battery from sysfs', async () => {
    const files: Record<string, string> = {
      '/sys/class/power_supply/BAT0/capacity': '64\n',
      '/sys/class/power_supply/BAT0/status': 'Discharging\n',
    };
    const fs: LinuxFs = {
      readdir: async () => ['AC', 'BAT0'],
      readFile: async (file) => {
        const content = files[file];
        if (content === undefined) throw enoent(file);
        return content;
      },
    };
    expect(await readLinuxBattery(fs)).toEqual({ percent: 64, charging: false });
    const noBattery: LinuxFs = { readdir: async () => ['AC'], readFile: fs.readFile };
    expect(await readLinuxBattery(noBattery)).toBeNull();
  });
});

describe('Linux v2', () => {
  it('controls media with playerctl and reads the track from a fixed format', async () => {
    const { driver, calls } = setup();
    await driver.mediaControl('play_pause');
    await driver.mediaControl('next');
    expect(calls.map(({ file, args }) => [file, ...args])).toEqual([
      ['playerctl', 'play-pause'],
      ['playerctl', 'next'],
    ]);
    expect(parsePlayerctlLine('Playing\tspotify\tSong\tBand\tAlbum\n')).toEqual({
      title: 'Song',
      artist: 'Band',
      album: 'Album',
      app: 'Spotify',
      status: 'playing',
      art: null,
    });
    expect(parsePlayerctlLine('Stopped\tvlc\t\t\t')).toBeNull();
  });

  it('only offers what the installed tools support', async () => {
    const none = setup(({ file }) => {
      throw enoent(file);
    });
    expect(await none.driver.probeFeatures()).toEqual([]);
    const all = setup(({ file }) => ({ stdout: file === 'brightnessctl' ? 'intel_backlight,backlight,400,40%,1000\n' : 'ok\n', stderr: '' }));
    expect(await all.driver.probeFeatures()).toEqual(['media', 'now_playing', 'apps', 'brightness']);
  });

  it('lists windows with wmctrl and closes only the windows of the given process', async () => {
    const fs: LinuxFs = {
      readdir: async () => [],
      readFile: async (path) => (path === '/proc/4242/comm' ? 'gedit\n' : 'firefox\n'),
    };
    const wmctrl = '0x03a00003  0 4242   host notes.txt - gedit\n0x04000007 -1 900 host Top panel\n0x05000001  1 5151   host News - Firefox\n';
    const { runner, calls } = mockRunner(() => ({ stdout: wmctrl, stderr: '' }));
    const driver = createLinuxDriver(liveExec(runner), env, fs);
    expect(await driver.listApps()).toEqual([
      { pid: 4242, name: 'gedit', title: 'notes.txt - gedit', icon: null },
      { pid: 5151, name: 'firefox', title: 'News - Firefox', icon: null },
    ]);
    await driver.closeApp({ pid: 4242, name: 'gedit' });
    expect(calls.at(-1)).toMatchObject({ file: 'wmctrl', args: ['-ic', '0x03a00003'] });
    await expect(driver.closeApp({ pid: 777, name: 'x' })).rejects.toThrow('no open window');
  });

  it('parses wmctrl and brightnessctl output', () => {
    expect(parseWmctrl('garbage\n0x1 0 0 host no pid')).toEqual([]);
    expect(parseBrightnessctl('intel_backlight,backlight,400,40%,1000')).toBe(40);
    expect(parseBrightnessctl('')).toBeNull();
  });
});
