/**
 * Sends files to the Windows Recycle Bin. Never deletes permanently: the script first checks that
 * the drive has a Recycle Bin, that it is enabled and that the file fits, because Windows would
 * otherwise erase the file without asking.
 *
 * SECURITY (§28): same rules as windowsIndex.ts. The script is constant and the path travels only
 * through an environment variable.
 */
import fs from "node:fs";
import { spawnPowerShellRunner, type PowerShellRunner } from "./windowsIndex.js";

export type RecycleFailure = "DISABLED" | "DRIVE" | "TOOBIG" | "MISSING" | "FAILED";
export type RecycleResult = { ok: true } | { ok: false; reason: RecycleFailure };

export interface RecycleBin {
  trash(fullPath: string): Promise<RecycleResult>;
}

const RECYCLE_TIMEOUT_MS = 20_000;

/** Reads EV_RB_PATH and EV_RB_MODE ("check" only runs the checks). Writes one word. */
export const RECYCLE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function Exit-With([string]$word) { [Console]::Out.Write($word); exit 0 }
function Get-RegValue([string]$key, [string]$name) {
  $item = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
  if ($null -ne $item -and $null -ne $item.PSObject.Properties[$name]) { return $item.$name }
  return $null
}
try {
  $path = [string]$env:EV_RB_PATH
  if ($path -notmatch '^[A-Za-z]:\\') { Exit-With 'DRIVE' }
  if (-not [IO.File]::Exists($path)) { Exit-With 'MISSING' }
  $letter = $path.Substring(0, 1)
  if ((New-Object IO.DriveInfo $letter).DriveType -ne [IO.DriveType]::Fixed) { Exit-With 'DRIVE' }

  foreach ($hive in 'HKCU:', 'HKLM:') {
    $policy = $hive + '\Software\Microsoft\Windows\CurrentVersion\Policies\Explorer'
    if ((Get-RegValue $policy 'NoRecycleFiles') -eq 1) { Exit-With 'DISABLED' }
  }

  # Settings of this drive's bin; if the drive cannot be identified, every bin must be enabled.
  $base = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume'
  $volumes = @()
  $mount = (& (Join-Path $env:SystemRoot 'System32\mountvol.exe') ($letter + ':\') '/L') -join ' '
  if ($mount -match '\{[0-9A-Fa-f-]{36}\}') { $volumes = @($base + '\' + $Matches[0]) }
  elseif (Test-Path -LiteralPath $base) { $volumes = @(Get-ChildItem -LiteralPath $base | ForEach-Object { $_.PSPath }) }
  $length = (New-Object IO.FileInfo $path).Length
  foreach ($volume in $volumes) {
    if ((Get-RegValue $volume 'NukeOnDelete') -eq 1) { Exit-With 'DISABLED' }
    $capacity = Get-RegValue $volume 'MaxCapacity'
    if ($null -ne $capacity -and $length -ge ([double]$capacity * 1MB)) { Exit-With 'TOOBIG' }
  }
  if ($env:EV_RB_MODE -eq 'check') { Exit-With 'READY' }

  Add-Type -AssemblyName Microsoft.VisualBasic
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($path,
    [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
    [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin,
    [Microsoft.VisualBasic.FileIO.UICancelOption]::ThrowException)
  if ([IO.File]::Exists($path)) { Exit-With 'FAILED' }
  Exit-With 'OK'
} catch {
  [Console]::Error.Write($_.Exception.Message)
  exit 1
}
`;

export class WindowsRecycleBin implements RecycleBin {
  constructor(private readonly runner: PowerShellRunner = spawnPowerShellRunner) {}

  async trash(fullPath: string): Promise<RecycleResult> {
    const word = await this.run(fullPath, "delete");
    if (word === "OK" && !fs.existsSync(fullPath)) return { ok: true };
    const reasons: readonly RecycleFailure[] = ["DISABLED", "DRIVE", "TOOBIG", "MISSING"];
    return { ok: false, reason: reasons.find((r) => r === word) ?? "FAILED" };
  }

  /** Read-only: whether the file could be recycled. */
  async canTrash(fullPath: string): Promise<boolean> {
    return (await this.run(fullPath, "check")) === "READY";
  }

  private async run(fullPath: string, mode: "check" | "delete"): Promise<string> {
    try {
      const result = await this.runner(RECYCLE_SCRIPT, { EV_RB_PATH: fullPath, EV_RB_MODE: mode }, RECYCLE_TIMEOUT_MS);
      return result.exitCode === 0 && !result.timedOut ? result.stdout.trim() : "FAILED";
    } catch {
      return "FAILED";
    }
  }
}

/** Real Recycle Bin on Windows, null elsewhere (delete_file then refuses to act). */
export function createRecycleBin(platform: NodeJS.Platform = process.platform): RecycleBin | null {
  return platform === "win32" ? new WindowsRecycleBin() : null;
}
