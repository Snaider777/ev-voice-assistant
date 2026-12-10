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
]);

export function isExecutablePath(target: string): boolean {
  return EXECUTABLE_EXTENSIONS.has(path.extname(target).toLowerCase());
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
 * (does not wait for the app). Throws only on invalid input or synchronous spawn failure.
 */
export function launchWithShell(target: string, mode: OpenMode = "open", platform: NodeJS.Platform = process.platform): void {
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
    return;
  }

  const command = platform === "darwin" ? "open" : "xdg-open";
  const args =
    platform === "darwin" ? (mode === "reveal" ? ["-R", target] : [target]) : [mode === "reveal" ? path.dirname(target) : target];
  const child = spawn(command, args, { detached: true, stdio: "ignore", shell: false });
  child.on("error", () => undefined);
  child.unref();
}
