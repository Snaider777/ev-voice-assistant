import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Runs a program with an argument array, never through a shell. Injectable for tests. */
export type CommandRunner = (file: string, args: readonly string[]) => Promise<{ exitCode: number; stdout: string }>;

export const execCommand: CommandRunner = (file, args) =>
  new Promise((resolve) => {
    execFile(file, [...args], { windowsHide: true, timeout: 5000, shell: false }, (error, stdout) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ exitCode: code, stdout: String(stdout ?? "") });
    });
  });

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
/** Task Manager keeps its own on/off switch for each startup entry here. */
const APPROVED_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";

/** The launcher that starts the engine and the window. Same depth from src/ and dist/. */
export function defaultStartupCommand(): string {
  return fileURLToPath(new URL("../../../Iniciar_EV.bat", import.meta.url));
}

export interface AutostartOptions {
  run?: CommandRunner;
  /** Absolute path of the program that starts EV. */
  command?: string;
  appName?: string;
  platform?: NodeJS.Platform;
  exists?: (p: string) => boolean;
}

export interface Autostart {
  enable(): Promise<void>;
  disable(): Promise<void>;
  isEnabled(): Promise<boolean>;
}

/** "Start with Windows" through the current user's Run key (§42). Errors carry a message for the user. */
export function createAutostart(opts: AutostartOptions = {}): Autostart {
  const run = opts.run ?? execCommand;
  const command = opts.command ?? defaultStartupCommand();
  const appName = opts.appName ?? "EV";
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? fs.existsSync;

  const assertWindows = (): void => {
    if (platform !== "win32") throw new Error("El inicio automático solo funciona en Windows.");
  };
  const valueExists = async (key: string): Promise<string | null> => {
    const res = await run("reg.exe", ["query", key, "/v", appName]);
    return res.exitCode === 0 ? res.stdout : null;
  };
  /** Odd first byte = switched off in Task Manager. */
  const disabledInTaskManager = async (): Promise<boolean> => {
    const out = await valueExists(APPROVED_KEY);
    const firstByte = out?.match(/REG_BINARY\s+([0-9A-F]{2})/i)?.[1];
    return firstByte !== undefined && parseInt(firstByte, 16) % 2 === 1;
  };

  const isEnabled = async (): Promise<boolean> => {
    if (platform !== "win32") return false;
    const value = await valueExists(RUN_KEY);
    return value !== null && value.toLowerCase().includes(command.toLowerCase()) && !(await disabledInTaskManager());
  };

  return {
    isEnabled,
    async enable() {
      assertWindows();
      if (!path.win32.isAbsolute(command) || command.includes('"') || !exists(command)) {
        throw new Error("No encontré el archivo que inicia EV (Iniciar_EV.bat).");
      }
      // The quotes are part of the value: the project path may contain spaces
      const res = await run("reg.exe", ["add", RUN_KEY, "/v", appName, "/t", "REG_SZ", "/d", `"${command}"`, "/f"]);
      if (res.exitCode !== 0) throw new Error("Windows no me dejó guardar el inicio automático.");
      if (await disabledInTaskManager()) await run("reg.exe", ["delete", APPROVED_KEY, "/v", appName, "/f"]);
    },
    async disable() {
      assertWindows();
      if ((await valueExists(RUN_KEY)) === null) return;
      const res = await run("reg.exe", ["delete", RUN_KEY, "/v", appName, "/f"]);
      if (res.exitCode !== 0) throw new Error("Windows no me dejó quitar el inicio automático.");
    },
  };
}
