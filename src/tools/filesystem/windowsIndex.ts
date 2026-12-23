/**
 * Whole-profile file search through the built-in Windows Search index (SystemIndex).
 * No install required: PowerShell + ADODB with the Search.CollatorDSO provider.
 *
 * SECURITY (§28, §53):
 * - The PowerShell script is a constant. User-derived values (terms, extensions,
 *   scope, limit) travel ONLY through environment variables (EV_FS_*), never through
 *   the script text or argv. The script sanitizes them again before building the
 *   index SQL ('' quoting, LIKE wildcards and CONTAINS metacharacters stripped).
 * - powershell.exe is spawned with shell:false and -EncodedCommand (base64 UTF-16LE),
 *   which sidesteps Windows argv re-quoting of the quotes inside the script.
 * - Any failure, malformed output or timeout returns null so callers fall back to the
 *   recursive walker.
 *
 * Notes from the real index on Windows 11 (es-ES):
 * - System.ItemPathDisplay is LOCALIZED ("C:\Usuarios\...") and is not a usable path;
 *   System.ItemUrl ("file:C:/Users/...") is used instead.
 * - LIKE is accent-sensitive; CONTAINS is diacritic-insensitive but word-prefix based.
 *   Each term is matched with (LIKE '%t%' OR CONTAINS '"t*"').
 */
import { spawn } from "node:child_process";

export interface IndexedFile {
  fullPath: string;
  name: string;
  isDirectory: boolean;
  modifiedAt?: Date;
  size?: number;
  itemType?: string;
}

export interface WindowsIndexQuery {
  /** Filename fragments, AND-ed. */
  terms: readonly string[];
  /** Optional extension filter (".pdf"), OR-ed. */
  extensions?: readonly string[];
  /** Absolute directory to search under (defaults to the user's profile). */
  scope?: string;
  maxResults?: number;
}

export interface PowerShellRunResult {
  stdout: string;
  exitCode: number | null;
  timedOut: boolean;
}

/** Runs a constant PowerShell script with extra environment variables. Injectable for tests. */
export type PowerShellRunner = (
  script: string,
  env: Readonly<Record<string, string>>,
  timeoutMs: number,
) => Promise<PowerShellRunResult>;

export interface IndexSearcher {
  /** Resolves to null when the index is unavailable, timed out or returned garbage. */
  search(query: WindowsIndexQuery): Promise<IndexedFile[] | null>;
}

export const DEFAULT_INDEX_TIMEOUT_MS = 5000;
export const DEFAULT_INDEX_MAX_RESULTS = 50;
const MAX_INDEX_RESULTS = 200;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const FAILURES_BEFORE_BACKOFF = 2;
const BACKOFF_MS = 10 * 60 * 1000;

/**
 * Constant script. Reads EV_FS_QUERY (JSON string[]), EV_FS_EXTS (JSON string[]),
 * EV_FS_SCOPE (absolute path) and EV_FS_MAX (int). Writes a compact JSON array of
 * { u: ItemUrl, m: ISO date, s: size, t: ItemType }.
 */
export const WINDOWS_INDEX_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Get-CleanTerm([string]$value) {
  if ([string]::IsNullOrWhiteSpace($value)) { return '' }
  $clean = $value -replace '[%_\[\]"*]', ''
  $clean = $clean -replace '[^\p{L}\p{N} .''-]', ''
  return $clean.Trim()
}
function ConvertTo-SqlText([string]$value) { return $value.Replace("'", "''") }
try {
  $dq = [char]34
  $conditions = New-Object System.Collections.Generic.List[string]
  if ($env:EV_FS_QUERY) {
    foreach ($raw in (ConvertFrom-Json -InputObject $env:EV_FS_QUERY)) {
      $term = Get-CleanTerm ([string]$raw)
      if ($term -notmatch '[\p{L}\p{N}]') { continue }
      $lit = ConvertTo-SqlText $term
      $conditions.Add(("(System.FileName LIKE '%{0}%' OR CONTAINS(System.FileName, '{1}{0}*{1}'))" -f $lit, $dq))
    }
  }
  $extConditions = New-Object System.Collections.Generic.List[string]
  if ($env:EV_FS_EXTS) {
    foreach ($raw in (ConvertFrom-Json -InputObject $env:EV_FS_EXTS)) {
      $ext = ([string]$raw).ToLowerInvariant()
      if ($ext -match '^\.[a-z0-9]{1,8}$') { $extConditions.Add(("System.FileExtension = '{0}'" -f $ext)) }
    }
  }
  if ($extConditions.Count -gt 0) { $conditions.Add('(' + ($extConditions -join ' OR ') + ')') }
  if ($conditions.Count -eq 0) { [Console]::Out.Write('[]'); exit 0 }

  $scope = [string]$env:EV_FS_SCOPE
  if ($scope -notmatch '^[A-Za-z]:\\' -or $scope -match '[\x00-\x1f]') { [Console]::Error.Write('EV_FS_SCOPE invalid'); exit 2 }
  $max = 50
  if ($env:EV_FS_MAX -match '^\d{1,3}$') { $max = [Math]::Min(200, [Math]::Max(1, [int]$env:EV_FS_MAX)) }
  $top = [Math]::Min(600, $max * 3)

  $sql = "SELECT TOP {0} System.ItemUrl, System.DateModified, System.Size, System.ItemType FROM SystemIndex WHERE SCOPE='file:{1}' AND {2} ORDER BY System.DateModified DESC" -f $top, (ConvertTo-SqlText $scope), ($conditions -join ' AND ')

  $skip = '(?i)/(appdata|node_modules|\.git|\.next|\.gradle|\$recycle\.bin|build/intermediates|build/generated)(/|$)'
  $rows = New-Object System.Collections.Generic.List[object]
  $conn = New-Object -ComObject ADODB.Connection
  $rs = New-Object -ComObject ADODB.Recordset
  try {
    $conn.Open("Provider=Search.CollatorDSO;Extended Properties='Application=Windows';")
    $rs.Open($sql, $conn)
    while (-not $rs.EOF -and $rows.Count -lt $max) {
      $url = [string]$rs.Fields.Item('System.ItemUrl').Value
      if ($url -and $url -notmatch $skip) {
        $dm = $rs.Fields.Item('System.DateModified').Value
        $size = $rs.Fields.Item('System.Size').Value
        $type = $rs.Fields.Item('System.ItemType').Value
        $iso = $null
        if ($dm -is [datetime]) { $iso = [DateTime]::SpecifyKind($dm, [DateTimeKind]::Utc).ToString('o') }
        $bytes = $null
        if ($null -ne $size -and -not ($size -is [System.DBNull])) { $bytes = [double]$size }
        $kind = $null
        if ($null -ne $type -and -not ($type -is [System.DBNull])) { $kind = [string]$type }
        $rows.Add([pscustomobject]@{ u = $url; m = $iso; s = $bytes; t = $kind })
      }
      $rs.MoveNext()
    }
  } finally {
    if ($rs.State -ne 0) { $rs.Close() }
    if ($conn.State -ne 0) { $conn.Close() }
  }
  [Console]::Out.Write((ConvertTo-Json -InputObject $rows.ToArray() -Compress))
  exit 0
} catch {
  [Console]::Error.Write($_.Exception.Message)
  exit 1
}
`;

/** Default runner: powershell.exe, shell:false, -EncodedCommand, hard timeout. */
export const spawnPowerShellRunner: PowerShellRunner = (script, env, timeoutMs) =>
  new Promise((resolve) => {
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined; // eslint-disable-line prefer-const -- `finish` may run before it is set

    const finish = (result: PowerShellRunResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, ...env },
      });
    } catch {
      finish({ stdout: "", exitCode: null, timedOut: false });
      return;
    }

    timer = setTimeout(() => {
      child.kill();
      finish({ stdout: "", exitCode: null, timedOut: true });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_STDOUT_BYTES) {
        child.kill();
        finish({ stdout: "", exitCode: null, timedOut: false });
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", () => finish({ stdout: "", exitCode: null, timedOut: false }));
    child.on("close", (code) => finish({ stdout: Buffer.concat(chunks).toString("utf8"), exitCode: code, timedOut: false }));
  });

/** "file:C:/Users/x/a b.pdf" → "C:\Users\x\a b.pdf". Returns undefined for non-local URLs. */
export function indexUrlToPath(url: string): string | undefined {
  const withoutScheme = url.replace(/^file:(?:\/\/\/?)?/i, "");
  if (withoutScheme === url) return undefined;
  const windowsPath = withoutScheme.replace(/\//g, "\\");
  return /^[A-Za-z]:\\/.test(windowsPath) ? windowsPath : undefined;
}

function basenameWin(p: string): string {
  const parts = p.split("\\").filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse the script's JSON output. Returns null when the output is not the expected shape. */
export function parseIndexOutput(stdout: string): IndexedFile[] | null {
  const text = stdout.replace(/^\uFEFF/, "").trim();
  if (!text) return null;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  // Windows PowerShell 5.1 may unwrap single-element arrays.
  const rows = Array.isArray(data) ? data : isRecord(data) ? [data] : null;
  if (!rows) return null;

  const files: IndexedFile[] = [];
  for (const row of rows) {
    if (!isRecord(row) || typeof row.u !== "string") continue;
    const fullPath = indexUrlToPath(row.u);
    if (!fullPath) continue;
    const modifiedAt = typeof row.m === "string" ? new Date(row.m) : undefined;
    const itemType = typeof row.t === "string" ? row.t : undefined;
    files.push({
      fullPath,
      name: basenameWin(fullPath),
      isDirectory: itemType?.toLowerCase() === "directory",
      ...(modifiedAt && !Number.isNaN(modifiedAt.getTime()) ? { modifiedAt } : {}),
      ...(typeof row.s === "number" && Number.isFinite(row.s) ? { size: row.s } : {}),
      ...(itemType ? { itemType } : {}),
    });
  }
  return files;
}

/** Builds the env payload. Exported for tests: user text must only appear here. */
export function buildIndexEnv(query: WindowsIndexQuery, defaultScope: string): Record<string, string> {
  const max = Math.min(MAX_INDEX_RESULTS, Math.max(1, Math.floor(query.maxResults ?? DEFAULT_INDEX_MAX_RESULTS)));
  return {
    EV_FS_QUERY: JSON.stringify(query.terms.filter((t) => typeof t === "string" && t.trim().length > 0)),
    EV_FS_EXTS: JSON.stringify((query.extensions ?? []).filter((e) => /^\.[a-z0-9]{1,8}$/i.test(e))),
    EV_FS_SCOPE: query.scope ?? defaultScope,
    EV_FS_MAX: String(max),
  };
}

export interface WindowsIndexSearcherOptions {
  runner?: PowerShellRunner;
  timeoutMs?: number;
  /** Default scope; the user's profile when omitted. */
  homeDir?: string;
  platform?: NodeJS.Platform;
  now?: () => number;
}

export class WindowsIndexSearcher implements IndexSearcher {
  private readonly runner: PowerShellRunner;
  private readonly timeoutMs: number;
  private readonly homeDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private consecutiveFailures = 0;
  private disabledUntil = 0;

  constructor(options: WindowsIndexSearcherOptions = {}) {
    this.runner = options.runner ?? spawnPowerShellRunner;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS;
    this.homeDir = options.homeDir ?? process.env.USERPROFILE ?? "";
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? Date.now;
  }

  async search(query: WindowsIndexQuery): Promise<IndexedFile[] | null> {
    if (this.platform !== "win32") return null;
    if (this.now() < this.disabledUntil) return null;
    const hasTerms = query.terms.some((t) => t.trim().length > 0);
    const hasExts = (query.extensions ?? []).length > 0;
    if (!hasTerms && !hasExts) return [];
    const env = buildIndexEnv(query, this.homeDir);
    if (!/^[A-Za-z]:\\/.test(env.EV_FS_SCOPE ?? "")) return null;

    let result: PowerShellRunResult;
    try {
      result = await this.runner(WINDOWS_INDEX_SCRIPT, env, this.timeoutMs);
    } catch {
      return this.fail(false);
    }
    if (result.timedOut) return this.fail(true);
    if (result.exitCode !== 0) return this.fail(false);
    const parsed = parseIndexOutput(result.stdout);
    if (!parsed) return this.fail(false);
    this.consecutiveFailures = 0;
    return parsed;
  }

  /** Repeated hard failures (service disabled, provider missing) pause the index for a while. */
  private fail(timedOut: boolean): null {
    if (!timedOut) {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= FAILURES_BEFORE_BACKOFF) {
        this.disabledUntil = this.now() + BACKOFF_MS;
        this.consecutiveFailures = 0;
      }
    }
    return null;
  }
}

/** Real searcher on Windows, null elsewhere (callers then use the walker only). */
export function createWindowsIndexSearcher(options: WindowsIndexSearcherOptions = {}): IndexSearcher | null {
  const platform = options.platform ?? process.platform;
  return platform === "win32" ? new WindowsIndexSearcher({ ...options, platform }) : null;
}
