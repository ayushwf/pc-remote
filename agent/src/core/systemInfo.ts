/** Read-only system information for heartbeats and the `system_status` command. */
import { readFile, statfs } from 'node:fs/promises';
import os from 'node:os';
import type { BatteryInfo, DiskInfo, Platform, SystemStats, SystemStatus } from '@pc-remote/shared';

export interface SystemInfoOptions {
  platform: Platform;
  agentVersion: string;
  dryRun: boolean;
  battery: () => Promise<BatteryInfo | null>;
  batteryCacheMs?: number;
  now?: () => number;
}

interface CpuSample {
  idle: number;
  total: number;
  at: number;
}

const round1 = (value: number) => Math.round(value * 10) / 10;
const clamp = (value: number) => Math.max(0, Math.min(100, value));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sampleCpu(at: number): CpuSample {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total, at };
}

/** Pseudo/virtual filesystems that are not "disks" from the user's point of view. */
const IGNORED_FS = new Set(['squashfs', 'tmpfs', 'devtmpfs', 'overlay', 'iso9660', 'udf', 'ramfs', 'efivarfs']);

export function parseLinuxMounts(text: string): string[] {
  const seen = new Set<string>();
  const mounts: string[] = [];
  for (const line of text.split('\n')) {
    const [device, mount, type] = line.split(' ');
    if (!device?.startsWith('/dev/') || !mount || !type || IGNORED_FS.has(type)) continue;
    if (seen.has(device) || mount.startsWith('/snap/') || mount.startsWith('/boot')) continue;
    seen.add(device);
    mounts.push(mount.replace(/\\040/g, ' '));
  }
  return mounts;
}

async function diskMounts(platform: Platform): Promise<string[]> {
  if (platform === 'win32') return [...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map((letter) => `${letter}:\\`);
  if (platform === 'darwin') return ['/'];
  try {
    const mounts = parseLinuxMounts(await readFile('/proc/mounts', 'utf8'));
    return mounts.length > 0 ? mounts : ['/'];
  } catch {
    return ['/'];
  }
}

async function statDisk(mount: string): Promise<DiskInfo | null> {
  try {
    // Network drives can hang; never wait more than 2 s for one.
    const stats = await Promise.race([
      statfs(mount),
      sleep(2000).then(() => {
        throw new Error('timeout');
      }),
    ]);
    const totalBytes = stats.blocks * stats.bsize;
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
    return { mount, totalBytes, freeBytes: Math.max(0, stats.bavail * stats.bsize) };
  } catch {
    return null;
  }
}

export async function listDisks(platform: Platform): Promise<DiskInfo[]> {
  const disks = await Promise.all((await diskMounts(platform)).map(statDisk));
  return disks.filter((disk): disk is DiskInfo => disk !== null).slice(0, 32);
}

/** macOS marketing version from the Darwin kernel major version. */
export function macosName(darwinRelease: string): string {
  const major = Number(darwinRelease.split('.')[0]);
  if (!Number.isFinite(major) || major < 20) return 'macOS';
  return `macOS ${major >= 25 ? major + 1 : major - 9}`;
}

/** os.version() still says "Windows 10" on Windows 11 (registry quirk); fix it by build number. */
export function windowsName(version: string, release: string): string {
  const build = Number(release.split('.')[2]);
  const name = version.trim() || 'Windows';
  return build >= 22000 ? name.replace(/^Windows 10\b/, 'Windows 11') : name;
}

export function parseOsRelease(text: string): string | null {
  const match = /^PRETTY_NAME=(?:"([^"]*)"|(.*))$/m.exec(text);
  const value = (match?.[1] ?? match?.[2] ?? '').trim();
  return value || null;
}

async function osName(platform: Platform): Promise<string> {
  if (platform === 'win32') return windowsName(os.version(), os.release());
  if (platform === 'darwin') return macosName(os.release());
  try {
    return parseOsRelease(await readFile('/etc/os-release', 'utf8')) ?? 'Linux';
  } catch {
    return 'Linux';
  }
}

export class SystemInfo {
  private lastCpu: CpuSample | null = null;
  private batteryCache: { value: BatteryInfo | null; at: number } | null = null;
  private osNameCache: string | null = null;
  private readonly now: () => number;

  constructor(private readonly options: SystemInfoOptions) {
    this.now = options.now ?? Date.now;
  }

  /** CPU usage since the previous call (or over a short 250 ms window the first time). */
  async cpuPercent(): Promise<number | null> {
    let previous = this.lastCpu;
    if (!previous || this.now() - previous.at > 120_000) {
      previous = sampleCpu(this.now());
      await sleep(250);
    }
    const current = sampleCpu(this.now());
    this.lastCpu = current;
    const total = current.total - previous.total;
    const idle = current.idle - previous.idle;
    if (total <= 0) return null;
    return round1(clamp((1 - idle / total) * 100));
  }

  async battery(): Promise<BatteryInfo | null> {
    const cacheMs = this.options.batteryCacheMs ?? 60_000;
    if (this.batteryCache && this.now() - this.batteryCache.at < cacheMs) return this.batteryCache.value;
    let value: BatteryInfo | null;
    try {
      value = await this.options.battery();
    } catch {
      value = null;
    }
    this.batteryCache = { value, at: this.now() };
    return value;
  }

  async stats(): Promise<SystemStats> {
    const [cpuPercent, battery] = await Promise.all([this.cpuPercent(), this.battery()]);
    const total = os.totalmem();
    const used = Math.max(0, total - os.freemem());
    return {
      cpuPercent,
      memoryPercent: total > 0 ? round1(clamp((used / total) * 100)) : 0,
      memoryUsedBytes: used,
      memoryTotalBytes: total,
      uptimeSeconds: Math.max(0, Math.round(os.uptime())),
      battery,
    };
  }

  async status(): Promise<SystemStatus> {
    this.osNameCache ??= await osName(this.options.platform);
    const [stats, disks] = await Promise.all([this.stats(), listDisks(this.options.platform)]);
    return {
      ...stats,
      hostname: os.hostname().slice(0, 255),
      platform: this.options.platform,
      osName: this.osNameCache.slice(0, 200),
      osVersion: os.release().slice(0, 200),
      arch: os.arch(),
      cpuModel: (os.cpus()[0]?.model.trim() || 'Unknown').slice(0, 200),
      cpuCores: os.availableParallelism(),
      disks,
      agentVersion: this.options.agentVersion.slice(0, 50),
      dryRun: this.options.dryRun,
    };
  }
}
