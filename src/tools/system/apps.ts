import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { PowerShellRunner } from "../filesystem/windowsIndex.js";
import { levenshteinDistance, normalizeString } from "../filesystem/fuzzy.js";
import { runJson } from "./audio.js";
import { findVSCodeExecutable } from "./launch.js";

/** An app Windows already knows: the user picks one by name, never by path or with arguments (§28). */
export interface InstalledApp {
  name: string;
  /** Start Menu id, opened through shell:AppsFolder. Covers normal and Store apps. */
  appId?: string;
  /** Program registered under App Paths. */
  exePath?: string;
}

/** Constant script: Start Menu entries plus the programs registered under App Paths. */
export const LIST_APPS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$apps = New-Object System.Collections.Generic.List[object]
try { foreach ($a in Get-StartApps) { $apps.Add(@{ n = [string]$a.Name; i = [string]$a.AppID }) } } catch { }
foreach ($root in 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths', 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths') {
  try {
    foreach ($key in Get-ChildItem -LiteralPath $root -ErrorAction Stop) {
      $exe = ([string]$key.GetValue('')).Trim([char]34)
      if ($exe) { $apps.Add(@{ n = [string]$key.PSChildName; p = $exe }) }
    }
  } catch { }
}
if ($apps.Count -eq 0) { exit 1 }
[Console]::Out.Write((ConvertTo-Json -Compress -InputObject $apps.ToArray()))
exit 0
`;

const RawAppsSchema = z.array(z.object({ n: z.string(), i: z.string().optional(), p: z.string().optional() }));

/** Consoles, script hosts and system tools never open by voice, even though they are installed (§28). */
const DENIED_NAME =
  /\b(?:cmd|powershell|pwsh|terminal|consola|bash|wsl|ubuntu|debian|regedit|mshta|wscript|cscript|rundll32)\b|simbolo del sistema|command prompt|editor del registro|registry editor|desinstala|uninstall|\bpython\b|\bnode js\b|^instala|^install\b/;
const DENIED_PROGRAM =
  /(?:^|[\\/])(?:cmd|powershell(?:_ise)?|pwsh|wt|bash|git-bash|wsl|regedit|regedt32|reg|mshta|wscript|cscript|rundll32|python\w*|pyw?|node|unins\w*|uninstall\w*|msiexec)\.exe\b|WindowsTerminal/i;
/** Help files and web links in the Start Menu are not apps. */
const NOT_AN_APP = /^https?:|\.(?:chm|hlp|html?|url|txt|pdf|rtf|bat|cmd|ps1|vbs|js|msc)$/i;

export function isDeniedApp(app: InstalledApp): boolean {
  return DENIED_NAME.test(cleanName(app.name)) || DENIED_PROGRAM.test(app.appId ?? "") || DENIED_PROGRAM.test(app.exePath ?? "");
}

/** What people say → the names Windows may use (Spanish and English installations). */
const ALIASES: Record<string, readonly string[]> = {
  code: ["visual studio code"],
  "vs code": ["visual studio code"],
  vscode: ["visual studio code"],
  notepad: ["bloc de notas", "notepad"],
  "bloc de notas": ["bloc de notas", "notepad"],
  msedge: ["microsoft edge"],
  edge: ["microsoft edge"],
  chrome: ["google chrome", "chrome"],
  explorer: ["explorador de archivos", "file explorer"],
  explorador: ["explorador de archivos", "file explorer"],
  "explorador de archivos": ["explorador de archivos", "file explorer"],
  calculadora: ["calculadora", "calculator"],
  configuracion: ["configuracion", "settings"],
  ajustes: ["configuracion", "settings"],
  camara: ["camara", "camera"],
  fotos: ["fotos", "photos"],
  reloj: ["reloj", "clock"],
  alarmas: ["reloj", "clock"],
  calendario: ["calendario", "calendar", "outlook"],
  correo: ["outlook", "correo", "mail"],
  recortes: ["herramienta recortes", "recortes", "snipping tool"],
  "administrador de tareas": ["administrador de tareas", "task manager"],
  tienda: ["microsoft store"],
  "reproductor de windows": ["reproductor multimedia", "media player"],
  "power point": ["powerpoint"],
};

export function cleanName(value: string): string {
  return normalizeString(value).replace(/[^\p{L}\p{N}+#]+/gu, " ").trim();
}

/** "la aplicación de Spotify" → "spotify" */
export function cleanRequest(value: string): string {
  return cleanName(value.replace(/\.exe$/i, "")).replace(/^(?:(?:el|la|los|las|mi|un|una|app|aplicacion|programa|de|del)\s+)+(?=\S)/, "");
}

export type AppMatch = { kind: "found"; app: InstalledApp } | { kind: "ambiguous"; names: string[] } | { kind: "none" };

/** Exact name first, then whole words, then small typos. Several equally good options are never guessed. */
export function matchApp(request: string, apps: readonly InstalledApp[]): AppMatch {
  const wanted = cleanRequest(request);
  if (!wanted) return { kind: "none" };
  const names = ALIASES[wanted] ?? [wanted];
  for (const name of names) {
    const exact = apps.find((a) => cleanName(a.name) === name);
    if (exact) return { kind: "found", app: exact };
  }
  for (const name of names) {
    const words = name.split(" ");
    const hits = apps.filter((a) => a.appId !== undefined && words.every((w) => cleanName(a.name).split(" ").includes(w)));
    if (hits.length > 0) return pick(hits);
  }
  if (wanted.length < 4) return { kind: "none" };
  const close = apps
    .map((app) => ({ app, distance: levenshteinDistance(wanted, cleanName(app.name)) }))
    .filter((c) => c.distance <= Math.floor(wanted.length / 4))
    .sort((a, b) => a.distance - b.distance);
  return pick(close.filter((c) => c.distance === close[0]!.distance).map((c) => c.app));
}

function pick(apps: readonly InstalledApp[]): AppMatch {
  const names = [...new Set(apps.map((a) => a.name.trim()))];
  if (names.length === 0) return { kind: "none" };
  return names.length === 1 ? { kind: "found", app: apps[0]! } : { kind: "ambiguous", names: names.slice(0, 4) };
}

export interface AppCatalogOptions {
  run: PowerShellRunner;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
  now?: () => number;
}

const CACHE_MS = 10 * 60_000;
/** After a miss the list is read again: the app may have been installed a moment ago. */
const REFRESH_AFTER_MISS_MS = 30_000;

export class AppCatalog {
  private apps: InstalledApp[] | null = null;
  private loadedAt = 0;

  constructor(private readonly opts: AppCatalogOptions) {}

  /** Resolved name if the list is already in memory (used by the confirmation question). */
  peekName(request: string): string | null {
    const match = matchApp(request, this.apps ?? []);
    return match.kind === "found" ? match.app.name.trim() : null;
  }

  async find(request: string): Promise<AppMatch> {
    const now = this.opts.now ?? Date.now;
    if (!this.apps || now() - this.loadedAt > CACHE_MS) await this.load();
    let match = matchApp(request, this.apps ?? []);
    if (match.kind === "none" && now() - this.loadedAt > REFRESH_AFTER_MISS_MS) {
      await this.load();
      match = matchApp(request, this.apps ?? []);
    }
    return match;
  }

  private async load(): Promise<void> {
    const raw = RawAppsSchema.safeParse(await runJson(this.opts.run, LIST_APPS_SCRIPT));
    const listed = raw.success ? raw.data.map(toInstalledApp).filter((a): a is InstalledApp => a !== null) : [];
    this.apps = [...listed, ...this.builtIn()].filter((a) => !isDeniedApp(a));
    this.loadedAt = (this.opts.now ?? Date.now)();
  }

  /** Apps found without PowerShell, so the basics still open if the list cannot be read. */
  private builtIn(): InstalledApp[] {
    const env = this.opts.env ?? process.env;
    const exists = this.opts.exists ?? fs.existsSync;
    const apps: InstalledApp[] = [];
    const code = findVSCodeExecutable(env, exists);
    if (code) apps.push({ name: "Visual Studio Code", exePath: code });
    const windows = env["SystemRoot"] ?? env["windir"];
    if (windows) {
      for (const [name, file] of [["Bloc de notas", "notepad.exe"], ["Explorador de archivos", "explorer.exe"]] as const) {
        const exe = path.win32.join(windows, file);
        if (exists(exe)) apps.push({ name, exePath: exe });
      }
    }
    return apps;
  }
}

function toInstalledApp(raw: { n: string; i?: string | undefined; p?: string | undefined }): InstalledApp | null {
  const name = raw.n.trim();
  if (!name) return null;
  if (raw.i) {
    // The id goes between quotes to explorer.exe
    return /["\u0000-\u001f]/.test(raw.i) || NOT_AN_APP.test(raw.i) ? null : { name, appId: raw.i };
  }
  const exe = raw.p ?? "";
  if (!path.win32.isAbsolute(exe) || !/\.exe$/i.test(exe)) return null;
  return { name: name.replace(/\.exe$/i, ""), exePath: exe };
}
