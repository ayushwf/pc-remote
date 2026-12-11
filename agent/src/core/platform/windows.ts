/**
 * Windows implementation. System binaries are referenced by absolute path (no PATH lookup),
 * and PowerShell scripts are fixed constants passed with -EncodedCommand. User-controlled
 * values (volume level) reach the script only through environment variables, never by
 * string interpolation.
 */
import type { BatteryInfo } from '@pc-remote/shared';
import type { Invocation, VolumeOp, VolumeState } from '../types.ts';
import { clampPercent, type Exec, type PlatformDriver } from './driver.ts';

/** Core Audio (IAudioEndpointVolume) volume control. Reads PCREMOTE_VOLUME_OP/VALUE. */
export const VOLUME_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace PcRemote {
  [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr pNotify);
    int UnregisterControlChangeNotify(IntPtr pNotify);
    int GetChannelCount(out uint pnChannelCount);
    int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
    int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
    int GetMasterVolumeLevel(out float pfLevelDB);
    int GetMasterVolumeLevelScalar(out float pfLevel);
    int SetChannelVolumeLevel(uint nChannel, float fLevelDB, ref Guid pguidEventContext);
    int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, ref Guid pguidEventContext);
    int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
    int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
  }
  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
  }
  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
  }
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  class MMDeviceEnumerator { }
  public static class Audio {
    static IAudioEndpointVolume Endpoint() {
      var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
      IMMDevice device;
      Marshal.ThrowExceptionForHR(enumerator.GetDefaultAudioEndpoint(0, 1, out device));
      Guid iid = typeof(IAudioEndpointVolume).GUID;
      object endpoint;
      Marshal.ThrowExceptionForHR(device.Activate(ref iid, 23, IntPtr.Zero, out endpoint));
      return (IAudioEndpointVolume)endpoint;
    }
    public static int GetLevel() { float v; Marshal.ThrowExceptionForHR(Endpoint().GetMasterVolumeLevelScalar(out v)); return (int)Math.Round(v * 100); }
    public static void SetLevel(int percent) { Guid g = Guid.Empty; Marshal.ThrowExceptionForHR(Endpoint().SetMasterVolumeLevelScalar(Math.Max(0, Math.Min(100, percent)) / 100f, ref g)); }
    public static bool GetMute() { bool m; Marshal.ThrowExceptionForHR(Endpoint().GetMute(out m)); return m; }
    public static void SetMute(bool mute) { Guid g = Guid.Empty; Marshal.ThrowExceptionForHR(Endpoint().SetMute(mute, ref g)); }
  }
}
'@
$op = [string]$env:PCREMOTE_VOLUME_OP
$value = 0
if ($env:PCREMOTE_VOLUME_VALUE -match '^\d{1,3}$') { $value = [int]$env:PCREMOTE_VOLUME_VALUE }
switch ($op) {
  'get'    { }
  'up'     { [PcRemote.Audio]::SetLevel([PcRemote.Audio]::GetLevel() + $value); [PcRemote.Audio]::SetMute($false) }
  'down'   { [PcRemote.Audio]::SetLevel([PcRemote.Audio]::GetLevel() - $value) }
  'set'    { [PcRemote.Audio]::SetLevel($value); if ($value -gt 0) { [PcRemote.Audio]::SetMute($false) } }
  'mute'   { [PcRemote.Audio]::SetMute($true) }
  'unmute' { [PcRemote.Audio]::SetMute($false) }
  'toggle' { [PcRemote.Audio]::SetMute(-not [PcRemote.Audio]::GetMute()) }
  default  { throw 'Unknown volume operation' }
}
@{ level = [PcRemote.Audio]::GetLevel(); muted = [PcRemote.Audio]::GetMute() } | ConvertTo-Json -Compress
`;

export const SLEEP_SCRIPT =
  'Add-Type -AssemblyName System.Windows.Forms; ' +
  '[void][System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false)';

export const BATTERY_SCRIPT =
  'Get-CimInstance -ClassName Win32_Battery | Select-Object -First 1 -Property EstimatedChargeRemaining, BatteryStatus | ConvertTo-Json -Compress';

/** PowerShell's -EncodedCommand takes base64 of the UTF-16LE script text. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export interface WindowsPaths {
  system32: string;
  powershell: string;
}

export function windowsPaths(systemRoot = process.env.SystemRoot ?? 'C:\\Windows'): WindowsPaths {
  const system32 = `${systemRoot}\\System32`;
  return { system32, powershell: `${system32}\\WindowsPowerShell\\v1.0\\powershell.exe` };
}

/** Suppresses PowerShell's CLIXML progress records on stderr. */
const QUIET = "$ProgressPreference = 'SilentlyContinue'\n";

function powershell(paths: WindowsPaths, script: string, sideEffect: boolean, env?: Record<string, string>): Invocation {
  return {
    file: paths.powershell,
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encodePowerShell(QUIET + script),
    ],
    ...(env ? { env } : {}),
    sideEffect,
  };
}

/** Pure mapping from actions to invocations (exported for tests). */
export function windowsInvocations(paths: WindowsPaths = windowsPaths()) {
  const shutdownExe = `${paths.system32}\\shutdown.exe`;
  const rundll32 = `${paths.system32}\\rundll32.exe`;
  return {
    shutdown: (): Invocation => ({ file: shutdownExe, args: ['/s', '/t', '0'], sideEffect: true }),
    restart: (): Invocation => ({ file: shutdownExe, args: ['/r', '/t', '0'], sideEffect: true }),
    logOff: (): Invocation => ({ file: shutdownExe, args: ['/l'], sideEffect: true }),
    abortShutdown: (): Invocation => ({ file: shutdownExe, args: ['/a'], sideEffect: true }),
    lock: (): Invocation => ({ file: rundll32, args: ['user32.dll,LockWorkStation'], sideEffect: true }),
    sleep: (): Invocation => powershell(paths, SLEEP_SCRIPT, true),
    volume: (op: VolumeOp): Invocation => {
      let name: string;
      let value = 0;
      switch (op.kind) {
        case 'up':
        case 'down':
          name = op.kind;
          value = op.step;
          break;
        case 'set':
          name = 'set';
          value = op.level;
          break;
        case 'mute':
          name = op.mode;
          break;
      }
      return powershell(paths, VOLUME_SCRIPT, true, {
        PCREMOTE_VOLUME_OP: name,
        PCREMOTE_VOLUME_VALUE: String(value),
      });
    },
    // FileProtocolHandler hands the (validated, normalised) URL to the default browser.
    openUrl: (url: string): Invocation => ({ file: rundll32, args: ['url.dll,FileProtocolHandler', url], sideEffect: true }),
    battery: (): Invocation => powershell(paths, BATTERY_SCRIPT, false),
  };
}

export function parseWindowsVolume(stdout: string): VolumeState | null {
  try {
    const data = JSON.parse(stdout.trim()) as { level?: unknown; muted?: unknown };
    if (typeof data.level === 'number' && typeof data.muted === 'boolean') {
      return { level: clampPercent(data.level), muted: data.muted };
    }
  } catch {
    // fall through
  }
  return null;
}

export function parseWindowsBattery(stdout: string): BatteryInfo | null {
  const text = stdout.trim();
  if (!text) return null; // desktop PC without a battery
  try {
    const data = JSON.parse(text) as { EstimatedChargeRemaining?: unknown; BatteryStatus?: unknown };
    if (typeof data.EstimatedChargeRemaining !== 'number') return null;
    // BatteryStatus 1 = discharging; every other state means mains power is connected.
    const charging = typeof data.BatteryStatus === 'number' ? data.BatteryStatus !== 1 : null;
    return { percent: clampPercent(data.EstimatedChargeRemaining), charging };
  } catch {
    return null;
  }
}

export function createWindowsDriver(exec: Exec, paths: WindowsPaths = windowsPaths()): PlatformDriver {
  const inv = windowsInvocations(paths);
  return {
    shutdown: async () => void (await exec(inv.shutdown())),
    restart: async () => void (await exec(inv.restart())),
    logOff: async () => void (await exec(inv.logOff())),
    sleep: async () => void (await exec(inv.sleep())),
    lock: async () => void (await exec(inv.lock())),
    abortOsShutdown: async () => {
      try {
        await exec(inv.abortShutdown());
      } catch {
        // Exit code 1116 = "no shutdown was in progress": nothing to abort.
      }
    },
    volume: async (op) => parseWindowsVolume((await exec(inv.volume(op))).stdout),
    openUrl: async (url) => void (await exec(inv.openUrl(url))),
    battery: async () => parseWindowsBattery((await exec(inv.battery())).stdout),
  };
}
