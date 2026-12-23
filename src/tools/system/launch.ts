import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type SpawnFn = typeof nodeSpawn;

/**
 * Starts a GUI program detached from EV, WITHOUT a shell (§28): arguments are passed
 * as an array, so a folder name can never be interpreted as a command.
 * Resolves true once the process started, false if it could not be started.
 */
export function launchDetached(
  command: string,
  args: string[],
  spawnImpl: SpawnFn = nodeSpawn,
  /** Set when `args` already carry their quotes (explorer.exe needs its own quoting). */
  options: { verbatim?: boolean } = {},
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let child: ReturnType<SpawnFn>;
    try {
      child = spawnImpl(command, args, { detached: true, stdio: "ignore", shell: false, windowsHide: false, windowsVerbatimArguments: options.verbatim ?? false });
    } catch {
      resolve(false);
      return;
    }
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}

/**
 * Visual Studio Code ships `bin\code.cmd`, which Node can only run through a shell.
 * We look for the real `Code.exe` instead: next to a `code.cmd` found in PATH, or in the usual install folders.
 */
export function findVSCodeExecutable(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = fs.existsSync): string | null {
  const candidates: string[] = [];
  for (const dir of (env["PATH"] ?? env["Path"] ?? "").split(path.delimiter)) {
    if (!dir) continue;
    if (exists(path.join(dir, "code.cmd")) && /[\\/]bin[\\/]?$/i.test(dir)) candidates.push(path.join(dir, "..", "Code.exe"));
  }
  if (env["LOCALAPPDATA"]) candidates.push(path.join(env["LOCALAPPDATA"], "Programs", "Microsoft VS Code", "Code.exe"));
  if (env["ProgramFiles"]) candidates.push(path.join(env["ProgramFiles"], "Microsoft VS Code", "Code.exe"));
  if (env["ProgramFiles(x86)"]) candidates.push(path.join(env["ProgramFiles(x86)"], "Microsoft VS Code", "Code.exe"));
  for (const c of candidates) {
    const resolved = path.resolve(c);
    if (exists(resolved)) return resolved;
  }
  return null;
}
