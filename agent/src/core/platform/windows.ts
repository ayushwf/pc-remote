/**
 * Windows implementation. System binaries are referenced by absolute path (no PATH lookup),
 * and PowerShell scripts are fixed constants passed with -EncodedCommand. User-controlled
 * values (volume level) reach the script only through environment variables, never by
 * string interpolation.
 */
import {
  type AppInfo,
  APPS_MAX,
  type BatteryInfo,
  BROWSERS,
  type BrowserWindow,
  type Feature,
  type NowPlaying,
  nowPlayingSchema,
  TAB_WINDOWS_MAX,
  TABS_PER_WINDOW_MAX,
} from '@pc-remote/shared';
import type { Invocation, MediaAction, VolumeOp, VolumeState } from '../types.ts';
import { type BrowserTabs, clampPercent, type Exec, type PlatformDriver, prettyAppName } from './driver.ts';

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

/** Loads WinRT async support and the media session manager (shared by the media scripts). */
const WINRT_PRELUDE = String.raw`Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation${'`'}1' })[0]
function Await($operation, [Type]$type) { $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation)); [void]$task.Wait(5000); $task.Result }
$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$manager = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
`;

/**
 * Play/pause, next, previous through the system media session (works with Spotify, browsers,
 * VLC, ...). Without a session it presses the keyboard media key instead. Reads PCREMOTE_MEDIA_ACTION.
 */
export const MEDIA_CONTROL_SCRIPT = String.raw`$action = [string]$env:PCREMOTE_MEDIA_ACTION
if ($action -notin @('playpause', 'next', 'previous')) { throw 'Unknown media action' }
$done = $false
try {
${WINRT_PRELUDE}
  $session = $manager.GetCurrentSession()
  if ($session) {
    switch ($action) {
      'playpause' { $done = Await ($session.TryTogglePlayPauseAsync()) ([bool]) }
      'next'      { $done = Await ($session.TrySkipNextAsync()) ([bool]) }
      'previous'  { $done = Await ($session.TrySkipPreviousAsync()) ([bool]) }
    }
  }
} catch { $done = $false }
if (-not $done) {
  $key = switch ($action) { 'playpause' { 0xB3 } 'next' { 0xB0 } 'previous' { 0xB1 } }
  Add-Type -Namespace PcRemote -Name MediaKeys -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);'
  [PcRemote.MediaKeys]::keybd_event([byte]$key, 0, 0, [UIntPtr]::Zero)
  [PcRemote.MediaKeys]::keybd_event([byte]$key, 0, 2, [UIntPtr]::Zero)
}
'ok'
`;

/**
 * Long-running, read-only watcher: prints one JSON line (or "null") whenever what is playing
 * changes. Album art is resized to 160 px and only re-read when the track changes.
 */
export const MEDIA_WATCH_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
${WINRT_PRELUDE}
$null = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType = WindowsRuntime]
$last = ''
$artKey = ''
$art = $null
while ($true) {
  $out = $null
  try {
    $session = $manager.GetCurrentSession()
    if ($session) {
      $props = Await ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
      $key = "$($session.SourceAppUserModelId)|$($props.Title)|$($props.Artist)"
      if ($key -ne $artKey) {
        $artKey = $key
        $art = $null
        if ($props.Thumbnail) {
          try {
            $stream = Await ($props.Thumbnail.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
            $source = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
            $image = [System.Drawing.Image]::FromStream($source)
            $bitmap = New-Object System.Drawing.Bitmap 160, 160
            $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
            $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $graphics.DrawImage($image, 0, 0, 160, 160)
            $memory = New-Object System.IO.MemoryStream
            $bitmap.Save($memory, [System.Drawing.Imaging.ImageFormat]::Jpeg)
            if ($memory.Length -le 45000) { $art = 'data:image/jpeg;base64,' + [Convert]::ToBase64String($memory.ToArray()) }
            $graphics.Dispose(); $bitmap.Dispose(); $image.Dispose(); $source.Dispose()
          } catch { $art = $null }
        }
      }
      $status = switch ([int]$session.GetPlaybackInfo().PlaybackStatus) { 4 { 'playing' } 5 { 'paused' } default { 'stopped' } }
      $out = [ordered]@{ title = [string]$props.Title; artist = [string]$props.Artist; album = [string]$props.AlbumTitle; app = [string]$session.SourceAppUserModelId; status = $status; art = $art }
    }
  } catch { $out = $null }
  $json = if ($out) { ConvertTo-Json -Compress -InputObject $out } else { 'null' }
  if ($json -ne $last) { [Console]::Out.WriteLine($json); [Console]::Out.Flush(); $last = $json }
  Start-Sleep -Seconds 2
}
`;

/**
 * Read-only: processes whose main window is really shown (visible and not cloaked, which hides
 * suspended Store apps and tool windows), with a small icon where Windows provides one.
 */
export const LIST_APPS_SCRIPT = String.raw`Add-Type -AssemblyName System.Drawing
Add-Type -Namespace PcRemote -Name Win -MemberDefinition '[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd); [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out int value, int size);'
function Test-Shown([IntPtr]$handle) {
  if (-not [PcRemote.Win]::IsWindowVisible($handle)) { return $false }
  $cloaked = 0
  $null = [PcRemote.Win]::DwmGetWindowAttribute($handle, 14, [ref]$cloaked, 4)
  return $cloaked -eq 0
}
$apps = @(Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle -and (Test-Shown $_.MainWindowHandle) } | Sort-Object ProcessName | Select-Object -First ${APPS_MAX})
$result = foreach ($p in $apps) {
  $icon = $null
  try {
    if ($p.Path) {
      $ico = [System.Drawing.Icon]::ExtractAssociatedIcon($p.Path)
      if ($ico) {
        $bitmap = New-Object System.Drawing.Bitmap $ico.ToBitmap(), 24, 24
        $memory = New-Object System.IO.MemoryStream
        $bitmap.Save($memory, [System.Drawing.Imaging.ImageFormat]::Png)
        if ($memory.Length -le 8000) { $icon = 'data:image/png;base64,' + [Convert]::ToBase64String($memory.ToArray()) }
        $bitmap.Dispose(); $ico.Dispose()
      }
    }
  } catch { $icon = $null }
  [ordered]@{ pid = $p.Id; name = $p.ProcessName; label = [string]$p.Description; title = $p.MainWindowTitle; icon = $icon }
}
ConvertTo-Json -Compress -Depth 3 -InputObject @($result)
`;

/**
 * Asks one app to close its main window (WM_CLOSE, exactly like clicking X), after checking that
 * the process still has the expected name and a window. Reads PCREMOTE_APP_PID/NAME.
 */
export const CLOSE_APP_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$id = 0
if ($env:PCREMOTE_APP_PID -match '^\d{1,10}$') { $id = [int]$env:PCREMOTE_APP_PID }
$p = Get-Process -Id $id
if ($p.ProcessName -ne [string]$env:PCREMOTE_APP_NAME) { throw 'That app is no longer running.' }
if ($p.MainWindowHandle -eq [IntPtr]::Zero) { throw 'That app has no open window.' }
if (-not $p.CloseMainWindow()) { throw 'The app did not accept the request to close.' }
'ok'
`;

/**
 * Read-only: brightness of the built-in screen (laptops); prints nothing on desktops. Always
 * exits 0: a silenced WMI error would otherwise leave PowerShell's exit code at 1.
 */
export const BRIGHTNESS_GET_SCRIPT = String.raw`$level = ''
try {
  $b = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1
  if ($b) { $level = [string][int]$b.CurrentBrightness }
} catch { $level = '' }
$level
exit 0
`;

/** Sets the built-in screen's brightness. Reads PCREMOTE_BRIGHTNESS (0-100). */
export const BRIGHTNESS_SET_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$level = 0
if ($env:PCREMOTE_BRIGHTNESS -match '^\d{1,3}$') { $level = [Math]::Min(100, [int]$env:PCREMOTE_BRIGHTNESS) }
$m = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods | Select-Object -First 1
if (-not $m) { throw 'This screen does not support brightness control.' }
$null = Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{ Timeout = [uint32]1; Brightness = [byte]$level }
$b = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness | Select-Object -First 1
[int]$b.CurrentBrightness
`;

/**
 * Read-only, best effort: the tabs of open Chrome, Edge, Brave and Firefox windows, read from
 * their tab strips with UI Automation (what screen readers use). A window whose tabs cannot be
 * read is listed with its title only. Prints {"windows":[{browser,title,tabs:[{title,active}]}]}.
 */
export const LIST_TABS_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$names = @{ 'chrome' = 'Chrome'; 'msedge' = 'Edge'; 'brave' = 'Brave'; 'firefox' = 'Firefox' }
$byPid = @{}
foreach ($p in Get-Process -Name chrome, msedge, brave, firefox -ErrorAction SilentlyContinue) { $byPid[[int]$p.Id] = $names[$p.ProcessName.ToLowerInvariant()] }
$A = [System.Windows.Automation.AutomationElement]
$tabCondition = New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)
$windows = New-Object System.Collections.ArrayList
$started = [DateTime]::UtcNow
foreach ($window in $A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) {
  if ($windows.Count -ge ${TAB_WINDOWS_MAX} -or ([DateTime]::UtcNow - $started).TotalSeconds -gt 20) { break }
  try {
    $browser = $byPid[[int]$window.Current.ProcessId]
    $title = [string]$window.Current.Name
    if (-not $browser -or -not $title) { continue }
    $tabs = New-Object System.Collections.ArrayList
    foreach ($tab in $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tabCondition)) {
      if ($tabs.Count -ge ${TABS_PER_WINDOW_MAX}) { break }
      $name = [string]$tab.Current.Name
      if (-not $name) { continue }
      $active = $false
      try { $active = $tab.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected } catch { }
      [void]$tabs.Add([ordered]@{ title = $name; active = [bool]$active })
    }
    [void]$windows.Add([ordered]@{ browser = $browser; title = $title; tabs = @($tabs) })
  } catch { }
}
# Fallback without UI Automation: each browser's main window title.
if ($windows.Count -eq 0) {
  foreach ($p in Get-Process -Name chrome, msedge, brave, firefox -ErrorAction SilentlyContinue) {
    if ($p.MainWindowHandle -ne [IntPtr]::Zero -and $p.MainWindowTitle -and $windows.Count -lt ${TAB_WINDOWS_MAX}) {
      [void]$windows.Add([ordered]@{ browser = $names[$p.ProcessName.ToLowerInvariant()]; title = $p.MainWindowTitle; tabs = @() })
    }
  }
}
ConvertTo-Json -Compress -Depth 5 -InputObject ([ordered]@{ windows = @($windows) })
`;

const MEDIA_ACTION_ARG: Record<MediaAction, string> = { play_pause: 'playpause', next: 'next', previous: 'previous' };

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
        case 'get':
          return powershell(paths, VOLUME_SCRIPT, false, { PCREMOTE_VOLUME_OP: 'get', PCREMOTE_VOLUME_VALUE: '0' });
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
    mediaControl: (action: MediaAction): Invocation =>
      powershell(paths, MEDIA_CONTROL_SCRIPT, true, { PCREMOTE_MEDIA_ACTION: MEDIA_ACTION_ARG[action] }),
    mediaWatch: (): Invocation => powershell(paths, MEDIA_WATCH_SCRIPT, false),
    listApps: (): Invocation => powershell(paths, LIST_APPS_SCRIPT, false),
    closeApp: (pid: number, name: string): Invocation =>
      powershell(paths, CLOSE_APP_SCRIPT, true, { PCREMOTE_APP_PID: String(pid), PCREMOTE_APP_NAME: name }),
    getBrightness: (): Invocation => powershell(paths, BRIGHTNESS_GET_SCRIPT, false),
    setBrightness: (level: number): Invocation =>
      powershell(paths, BRIGHTNESS_SET_SCRIPT, true, { PCREMOTE_BRIGHTNESS: String(clampPercent(level)) }),
    listTabs: (): Invocation => powershell(paths, LIST_TABS_SCRIPT, false),
  };
}

/** Parses LIST_TABS_SCRIPT output; windows without readable tabs fall back to their title. */
export function parseWindowsTabs(stdout: string): BrowserTabs {
  let data: unknown;
  try {
    data = JSON.parse(stdout.trim());
  } catch {
    return { method: 'titles', windows: [], count: 0 };
  }
  const rawWindows = (data as { windows?: unknown } | null)?.windows;
  const windows: BrowserWindow[] = [];
  let fromTabStrip = false;
  for (const item of Array.isArray(rawWindows) ? rawWindows.slice(0, TAB_WINDOWS_MAX) : []) {
    const raw = item as { browser?: unknown; title?: unknown; tabs?: unknown };
    const browser = BROWSERS.find((name) => name === raw.browser);
    const title = typeof raw.title === 'string' ? raw.title.slice(0, 300) : '';
    if (!browser || !title) continue;
    const tabs = (Array.isArray(raw.tabs) ? raw.tabs : [])
      .map((tab) => tab as { title?: unknown; active?: unknown })
      .filter((tab): tab is { title: string; active?: unknown } => typeof tab.title === 'string' && tab.title.length > 0)
      .slice(0, TABS_PER_WINDOW_MAX)
      .map((tab) => ({ title: tab.title.slice(0, 300), ...(tab.active === true ? { active: true } : {}) }));
    if (tabs.length > 0) fromTabStrip = true;
    windows.push({ browser, title, tabs: tabs.length > 0 ? tabs : [{ title, active: true }] });
  }
  return { method: fromTabStrip ? 'uia' : 'titles', windows, count: windows.reduce((n, w) => n + w.tabs.length, 0) };
}

/** Parses one line of the media watcher (null = nothing playing / unreadable). */
export function parseWindowsNowPlaying(line: string): NowPlaying | null {
  try {
    const raw = JSON.parse(line.trim()) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') return null;
    const title = typeof raw.title === 'string' ? raw.title.slice(0, 300) : '';
    if (!title) return null;
    const track = {
      title,
      artist: typeof raw.artist === 'string' ? raw.artist.slice(0, 300) : '',
      ...(typeof raw.album === 'string' && raw.album ? { album: raw.album.slice(0, 300) } : {}),
      app: prettyAppName(typeof raw.app === 'string' ? raw.app : '').slice(0, 120),
      status: raw.status,
    };
    const parsed = nowPlayingSchema.safeParse({ ...track, art: typeof raw.art === 'string' ? raw.art : null });
    if (parsed.success) return parsed.data;
    // Keep the track even if the artwork was unusable.
    const withoutArt = nowPlayingSchema.safeParse({ ...track, art: null });
    return withoutArt.success ? withoutArt.data : null;
  } catch {
    return null;
  }
}

/** Parses the app list printed by LIST_APPS_SCRIPT. */
export function parseWindowsApps(stdout: string): AppInfo[] {
  const text = stdout.trim();
  if (!text) return [];
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const list = Array.isArray(data) ? data : [data];
  const apps: AppInfo[] = [];
  for (const item of list.slice(0, APPS_MAX)) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.pid !== 'number' || typeof raw.name !== 'string' || !raw.name) continue;
    const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 128) : undefined;
    const icon = typeof raw.icon === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(raw.icon) && raw.icon.length <= 12_000 ? raw.icon : null;
    apps.push({
      pid: raw.pid,
      name: raw.name.slice(0, 128),
      ...(label ? { label } : {}),
      title: typeof raw.title === 'string' ? raw.title.slice(0, 300) : '',
      icon,
    });
  }
  return apps;
}

function parseLevel(stdout: string): number | null {
  const match = /(\d{1,3})\s*$/.exec(stdout.trim());
  return match ? clampPercent(Number(match[1])) : null;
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
    probeFeatures: async () => {
      // The media session and app windows work on every supported Windows version; brightness
      // only where the screen supports it (typically laptops).
      const features: Feature[] = ['media', 'now_playing', 'apps', 'browser_tabs'];
      try {
        if (parseLevel((await exec(inv.getBrightness())).stdout) !== null) features.push('brightness');
      } catch {
        // No brightness control on this PC.
      }
      return features;
    },
    mediaControl: async (action) => void (await exec(inv.mediaControl(action))),
    watchMedia: (spawn, onChange) => {
      if (!spawn) return null;
      const invocation = inv.mediaWatch();
      const process = spawn(
        invocation.file,
        invocation.args,
        {},
        (line) => onChange(parseWindowsNowPlaying(line)),
        () => onChange(null),
      );
      return () => process.stop();
    },
    listApps: async () => parseWindowsApps((await exec(inv.listApps())).stdout),
    closeApp: async (target) => void (await exec(inv.closeApp(target.pid, target.name))),
    getBrightness: async () => parseLevel((await exec(inv.getBrightness())).stdout),
    setBrightness: async (level) => parseLevel((await exec(inv.setBrightness(level))).stdout),
    listBrowserTabs: async () => parseWindowsTabs((await exec(inv.listTabs())).stdout),
  };
}
