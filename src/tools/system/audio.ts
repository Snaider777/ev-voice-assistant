import { z } from "zod";
import type { PowerShellRunner } from "../filesystem/windowsIndex.js";

/**
 * Windows master volume (Core Audio) and media control (the same sessions as the
 * volume flyout). Both scripts are constant: the values travel in EV_* environment
 * variables, typed here and checked again by the script.
 */

const HEADER = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
`;

export const VOLUME_SCRIPT = HEADER + String.raw`
try {
  $op = [string]$env:EV_AUDIO_OP
  if ($op -notmatch '^(get|set|delta|mute|unmute)$') { exit 2 }
  $value = 0
  if ($op -match '^(set|delta)$') {
    if ($env:EV_AUDIO_VALUE -notmatch '^-?\d{1,3}$') { exit 2 }
    $value = [int]$env:EV_AUDIO_VALUE
  }
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IEvEndpointVolume {
  int RegisterControlChangeNotify(IntPtr n);
  int UnregisterControlChangeNotify(IntPtr n);
  int GetChannelCount(out uint c);
  int SetMasterVolumeLevel(float db, IntPtr ctx);
  [PreserveSig] int SetMasterVolumeLevelScalar(float level, IntPtr ctx);
  int GetMasterVolumeLevel(out float db);
  [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
  int SetChannelVolumeLevel(uint ch, float db, IntPtr ctx);
  int SetChannelVolumeLevelScalar(uint ch, float level, IntPtr ctx);
  int GetChannelVolumeLevel(uint ch, out float db);
  int GetChannelVolumeLevelScalar(uint ch, out float level);
  [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, IntPtr ctx);
  [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
}
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IEvDevice {
  [PreserveSig] int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
}
[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IEvDeviceEnumerator {
  int EnumAudioEndpoints(int flow, int mask, out IntPtr devices);
  [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IEvDevice device);
}
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class EvDeviceEnumerator { }
public static class EvAudio {
  static IEvEndpointVolume Endpoint() {
    IEvDevice device;
    Marshal.ThrowExceptionForHR(((IEvDeviceEnumerator)new EvDeviceEnumerator()).GetDefaultAudioEndpoint(0, 1, out device));
    Guid iid = typeof(IEvEndpointVolume).GUID;
    object o;
    Marshal.ThrowExceptionForHR(device.Activate(ref iid, 23, IntPtr.Zero, out o));
    return (IEvEndpointVolume)o;
  }
  public static int GetLevel() { float v; Marshal.ThrowExceptionForHR(Endpoint().GetMasterVolumeLevelScalar(out v)); return (int)Math.Round(v * 100); }
  public static void SetLevel(int p) { Marshal.ThrowExceptionForHR(Endpoint().SetMasterVolumeLevelScalar(Math.Max(0, Math.Min(100, p)) / 100f, IntPtr.Zero)); }
  public static bool GetMute() { bool m; Marshal.ThrowExceptionForHR(Endpoint().GetMute(out m)); return m; }
  public static void SetMute(bool m) { Marshal.ThrowExceptionForHR(Endpoint().SetMute(m, IntPtr.Zero)); }
}
'@
  if ($op -eq 'mute') { [EvAudio]::SetMute($true) }
  if ($op -eq 'unmute') { [EvAudio]::SetMute($false) }
  if ($op -eq 'set' -or $op -eq 'delta') {
    $target = $value
    if ($op -eq 'delta') { $target = [EvAudio]::GetLevel() + $value }
    [EvAudio]::SetLevel($target)
    # Like the Windows slider: asking for sound also takes the mute off
    if (($op -eq 'set' -and $value -gt 0) -or ($op -eq 'delta' -and $value -gt 0)) { [EvAudio]::SetMute($false) }
  }
  [Console]::Out.Write((ConvertTo-Json -Compress -InputObject @{ level = [EvAudio]::GetLevel(); muted = [EvAudio]::GetMute() }))
  exit 0
} catch {
  exit 1
}
`;

export type VolumeOperation =
  | { op: "get" | "mute" | "unmute" }
  | { op: "set" | "delta"; value: number };

export interface VolumeState {
  level: number;
  muted: boolean;
}

const VolumeStateSchema = z.object({ level: z.number().min(0).max(100), muted: z.boolean() });
/** Compiling the helper takes about a second; a cold start of PowerShell, a few more. */
const AUDIO_TIMEOUT_MS = 15_000;

/** Runs one volume operation and returns the state read back from Windows, or null if it failed. */
export async function runVolume(run: PowerShellRunner, operation: VolumeOperation): Promise<VolumeState | null> {
  const env: Record<string, string> = { EV_AUDIO_OP: operation.op };
  if ("value" in operation) env["EV_AUDIO_VALUE"] = String(Math.round(operation.value));
  return VolumeStateSchema.safeParse(await runJson(run, VOLUME_SCRIPT, env)).data ?? null;
}

export const MEDIA_SCRIPT = HEADER + String.raw`
$action = [string]$env:EV_MEDIA_ACTION
if ($action -notmatch '^(status|play|pause|toggle|next|prev|stop)$') { exit 2 }
function Write-Result($value) { [Console]::Out.Write((ConvertTo-Json -Compress -InputObject $value)); exit 0 }
$manager = $null
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1')
  } | Select-Object -First 1
  function Wait-Operation($operation, $type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    if (-not $task.Wait(4000)) { throw 'timeout' }
    return $task.Result
  }
  $managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
  $manager = Wait-Operation ($managerType::RequestAsync()) $managerType
} catch { $manager = $null }

if ($null -eq $manager) {
  if ($action -eq 'status') { exit 1 }
  # Older Windows: press the media key. It cannot tell whether anything answered.
  $keys = @{ play = 0xB3; pause = 0xB3; toggle = 0xB3; next = 0xB0; prev = 0xB1; stop = 0xB2 }
  try {
    Add-Type -Namespace Ev -Name Keys -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);'
    [Ev.Keys]::keybd_event([byte]$keys[$action], 0, 1, [UIntPtr]::Zero)
    [Ev.Keys]::keybd_event([byte]$keys[$action], 0, 3, [UIntPtr]::Zero)
    Write-Result @{ method = 'key'; session = $false; accepted = $false }
  } catch { exit 1 }
}

try {
  $session = $null
  if ($action -match '^(pause|toggle|stop|status)$') {
    $session = $manager.GetSessions() | Where-Object { [string]$_.GetPlaybackInfo().PlaybackStatus -eq 'Playing' } | Select-Object -First 1
  }
  if ($null -eq $session) { $session = $manager.GetCurrentSession() }
  if ($null -eq $session) { Write-Result @{ method = 'session'; session = $false; accepted = $false } }
  $before = [string]$session.GetPlaybackInfo().PlaybackStatus
  $accepted = $true
  if ($action -eq 'play' -and $before -ne 'Playing') { $accepted = Wait-Operation ($session.TryPlayAsync()) ([bool]) }
  if ($action -eq 'pause' -and $before -eq 'Playing') { $accepted = Wait-Operation ($session.TryPauseAsync()) ([bool]) }
  if ($action -eq 'toggle') { $accepted = Wait-Operation ($session.TryTogglePlayPauseAsync()) ([bool]) }
  if ($action -eq 'next') { $accepted = Wait-Operation ($session.TrySkipNextAsync()) ([bool]) }
  if ($action -eq 'prev') { $accepted = Wait-Operation ($session.TrySkipPreviousAsync()) ([bool]) }
  if ($action -eq 'stop') { $accepted = Wait-Operation ($session.TryStopAsync()) ([bool]) }
  Write-Result @{ method = 'session'; session = $true; accepted = [bool]$accepted; wasPlaying = ($before -eq 'Playing') }
} catch {
  exit 1
}
`;

export const MEDIA_ACTIONS = ["play", "pause", "toggle", "next", "prev", "stop"] as const;
export type MediaAction = (typeof MEDIA_ACTIONS)[number];

const MediaResultSchema = z.object({
  /** "key" = the media key was pressed, without knowing whether a player answered. */
  method: z.enum(["session", "key"]),
  session: z.boolean(),
  accepted: z.boolean(),
  wasPlaying: z.boolean().optional(),
});
export type MediaResult = z.infer<typeof MediaResultSchema>;

export async function runMedia(run: PowerShellRunner, action: MediaAction | "status"): Promise<MediaResult | null> {
  return MediaResultSchema.safeParse(await runJson(run, MEDIA_SCRIPT, { EV_MEDIA_ACTION: action })).data ?? null;
}

/** Output of a constant script as JSON; undefined when it failed, timed out or printed something else. */
export async function runJson(run: PowerShellRunner, script: string, env: Record<string, string> = {}, timeoutMs = AUDIO_TIMEOUT_MS): Promise<unknown> {
  try {
    const res = await run(script, env, timeoutMs);
    if (res.timedOut || res.exitCode !== 0) return undefined;
    return JSON.parse(res.stdout.replace(/^\uFEFF/, "").trim()) as unknown;
  } catch {
    return undefined;
  }
}
