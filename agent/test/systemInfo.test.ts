import { systemStatsSchema, systemStatusSchema } from '@pc-remote/shared';
import { describe, expect, it, vi } from 'vitest';
import { placeholderScreenshot, encodePng } from '../src/core/png.ts';
import { macosName, parseLinuxMounts, parseOsRelease, SystemInfo, windowsName } from '../src/core/systemInfo.ts';

describe('system information', () => {
  it('produces stats and status that satisfy the shared schemas', async () => {
    const battery = vi.fn(async () => ({ percent: 80, charging: true }));
    const info = new SystemInfo({ platform: 'win32', agentVersion: '1.0.0-test', dryRun: true, battery });
    const stats = await info.stats();
    expect(systemStatsSchema.parse(stats)).toEqual(stats);
    expect(stats.battery).toEqual({ percent: 80, charging: true });
    const status = await info.status();
    expect(systemStatusSchema.parse(status)).toEqual(status);
    expect(status.dryRun).toBe(true);
    // Battery probes are cached (PowerShell is slow on Windows).
    expect(battery).toHaveBeenCalledTimes(1);
  });

  it('treats a failing battery probe as "no battery"', async () => {
    const info = new SystemInfo({
      platform: 'linux',
      agentVersion: '1',
      dryRun: true,
      battery: async () => {
        throw new Error('nope');
      },
    });
    expect((await info.stats()).battery).toBeNull();
  });

  it('names operating systems', () => {
    expect(windowsName('Windows 10 Pro', '10.0.26100')).toBe('Windows 11 Pro');
    expect(windowsName('Windows 10 Home', '10.0.19045')).toBe('Windows 10 Home');
    expect(macosName('24.1.0')).toBe('macOS 15');
    expect(macosName('25.0.0')).toBe('macOS 26');
    expect(macosName('19.6.0')).toBe('macOS');
    expect(parseOsRelease('NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n')).toBe('Ubuntu 24.04.1 LTS');
    expect(parseOsRelease('PRETTY_NAME=Arch Linux\n')).toBe('Arch Linux');
  });

  it('lists real disks from /proc/mounts', () => {
    const mounts = [
      '/dev/nvme0n1p2 / ext4 rw 0 0',
      'tmpfs /run tmpfs rw 0 0',
      '/dev/nvme0n1p1 /boot/efi vfat rw 0 0',
      '/dev/loop3 /snap/core/1 squashfs ro 0 0',
      '/dev/sdb1 /media/My\\040Disk ext4 rw 0 0',
      '/dev/nvme0n1p2 /var/snap ext4 rw 0 0',
    ].join('\n');
    expect(parseLinuxMounts(mounts)).toEqual(['/', '/media/My Disk']);
  });
});

describe('PNG encoder', () => {
  it('writes a valid PNG header', () => {
    const png = encodePng(2, 1, new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]));
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR');
    expect(png.readUInt32BE(16)).toBe(2);
    expect(png.readUInt32BE(20)).toBe(1);
    expect(() => encodePng(2, 2, new Uint8Array(4))).toThrow();
  });

  it('creates the dry-run placeholder', () => {
    const png = placeholderScreenshot(320, 180);
    expect(png.readUInt32BE(16)).toBe(320);
    expect(png.readUInt32BE(20)).toBe(180);
  });
});
