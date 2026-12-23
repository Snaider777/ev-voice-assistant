/**
 * Opens files/folders with the OS shell WITHOUT a command interpreter (§28).
 *
 * Windows: spawn("explorer.exe", ...) with shell:false. The path is always wrapped in
 * double quotes and passed with windowsVerbatimArguments, producing the documented forms
 *   explorer.exe "C:\a b\file.pdf"           (open with default app)
 *   explorer.exe /select,"C:\a b\file.pdf"   (reveal/select in Explorer)
 * Node's default argv quoting would leave comma-containing paths unquoted, which Explorer
 * splits as switches. '"' cannot appear in Windows paths and is rejected explicitly, so
 * the quoting cannot be broken out of; no shell ever parses the string.
 */
import { spawn } from "node:child_process";
import path from "node:path";

export type OpenMode = "open" | "reveal";

/** Extensions that would EXECUTE code when "opened" through the shell. Never opened by open_file. */
export const EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".exe", ".com", ".bat", ".cmd", ".ps1", ".psm1", ".psd1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh",
  ".msi", ".msp", ".mst", ".scr", ".hta", ".reg", ".lnk", ".pif", ".cpl", ".msc", ".jar", ".inf", ".scf",
  ".sct", ".application", ".appref-ms", ".gadget", ".settingcontent-ms", ".library-ms", ".url",
  // Interpreters
  ".py", ".pyw", ".pyz", ".pyc", ".sh", ".bash", ".zsh", ".rb", ".pl", ".php", ".lua", ".tcl", ".r", ".mjs", ".cjs",
  ".ahk", ".au3", ".ps1xml", ".psc1", ".ws", ".sed", ".bin", ".run", ".csx", ".fsx",
  // Installers, help files, remote sessions and disk images
  ".msix", ".msixbundle", ".appx", ".appxbundle", ".appinstaller", ".jnlp", ".chm", ".hlp", ".rdp", ".diagcab", ".search-ms",
  ".iso", ".img", ".vhd", ".vhdx", ".xll", ".wll",
  // Office files with macros
  ".docm", ".dotm", ".xlsm", ".xltm", ".xlam", ".xlsb", ".pptm", ".potm", ".ppam", ".ppsm", ".sldm", ".accdb", ".accde", ".mdb", ".mde",
]);

/** Types open_file may hand to their default app. Anything else is refused: an unknown type may have an interpreter behind it. */
export const OPENABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  // Documents
  ".pdf", ".docx", ".doc", ".dotx", ".xlsx", ".xls", ".xltx", ".csv", ".tsv", ".pptx", ".ppt", ".ppsx", ".pps", ".potx", ".odt", ".ods",
  ".odp", ".rtf", ".txt", ".md", ".log", ".tex", ".epub", ".mobi", ".azw3", ".djvu", ".xps", ".one", ".pages", ".numbers", ".key",
  // Images and design
  ".png", ".jpg", ".jpeg", ".jfif", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".heic", ".heif", ".avif", ".ico", ".svg", ".raw", ".cr2", ".nef",
  ".dng", ".psd", ".ai", ".eps", ".xcf", ".kra", ".fig", ".sketch", ".drawio", ".vsdx",
  // Audio and video
  ".mp3", ".wav", ".m4a", ".flac", ".ogg", ".opus", ".aac", ".wma", ".mid", ".midi", ".m3u", ".m3u8", ".mp4", ".mkv", ".mov", ".avi", ".webm", ".wmv",
  ".m4v", ".mpg", ".mpeg", ".3gp", ".flv", ".srt", ".vtt",
  // Compressed files, mail, calendar, maps
  ".zip", ".rar", ".7z", ".tar", ".gz", ".eml", ".msg", ".ics", ".vcf", ".kml", ".kmz", ".gpx",
  // Data and source files that Windows opens in an editor or the browser
  ".json", ".xml", ".yaml", ".yml", ".toml", ".ini", ".html", ".htm", ".css", ".ts", ".tsx", ".jsx", ".sql", ".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".cs",
  ".go", ".rs", ".swift", ".dart", ".vue", ".ipynb",
  // CAD, 3D and study tools
  ".dwg", ".dxf", ".stl", ".obj", ".step", ".stp", ".skp", ".ggb", ".apkg",
]);

/** Extension as Windows sees it: trailing dots and spaces do not count. */
function effectiveExtension(target: string): string {
  return path.extname(target.replace(/[. ]+$/, "")).toLowerCase();
}

export function isExecutablePath(target: string): boolean {
  return EXECUTABLE_EXTENSIONS.has(effectiveExtension(target));
}

export function isOpenablePath(target: string): boolean {
  return OPENABLE_EXTENSIONS.has(effectiveExtension(target));
}

/** Rejects anything that is not a plain absolute path safe to quote. */
export function assertSafeShellTarget(target: string): void {
  if (!path.isAbsolute(target)) throw new Error(`RUTA_INVALIDA: se requiere una ruta absoluta (${target})`);
  if (/["\u0000-\u001f]/.test(target)) throw new Error("RUTA_INVALIDA: la ruta contiene caracteres no permitidos");
}

/** Builds explorer.exe argv (verbatim). Exported for tests. */
export function buildExplorerArgs(target: string, mode: OpenMode): string[] {
  // A trailing backslash before the closing quote would escape it for some parsers.
  const clean = target.replace(/[\\/]+$/, "");
  const safe = /^[A-Za-z]:$/.test(clean) ? `${clean}\\.` : clean;
  const quoted = `"${safe}"`;
  return mode === "reveal" ? [`/select,${quoted}`] : [quoted];
}

/**
 * Launch the OS file manager / default handler detached. Returns once spawned
 * (does not wait for the app). Returns false if the process could not be started: Node leaves
 * `pid` undefined in that case.
 */
export function launchWithShell(target: string, mode: OpenMode = "open", platform: NodeJS.Platform = process.platform): boolean {
  assertSafeShellTarget(target);

  if (platform === "win32") {
    const child = spawn("explorer.exe", buildExplorerArgs(target, mode), {
      detached: true,
      stdio: "ignore",
      shell: false,
      windowsVerbatimArguments: true,
    });
    child.on("error", () => undefined);
    child.unref();
    return child.pid !== undefined;
  }

  const command = platform === "darwin" ? "open" : "xdg-open";
  const args =
    platform === "darwin" ? (mode === "reveal" ? ["-R", target] : [target]) : [mode === "reveal" ? path.dirname(target) : target];
  const child = spawn(command, args, { detached: true, stdio: "ignore", shell: false });
  child.on("error", () => undefined);
  child.unref();
  return child.pid !== undefined;
}
