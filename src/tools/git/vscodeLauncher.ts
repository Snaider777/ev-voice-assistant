import fs from "node:fs";
import path from "node:path";
import type { Allowlist } from "../../security/allowlist.js";
import { ToolError } from "../filesystem/toolError.js";
import { findVSCodeExecutable, launchDetached, type SpawnFn } from "../system/launch.js";

export class VSCodeLauncher {
  private executable: string | null | undefined;

  /**
   * @param vscodeExecutable Path to Code.exe. By default it is looked up (PATH, LOCALAPPDATA, Program Files).
   * @param spawnImpl Injected in tests so no real window opens.
   */
  constructor(vscodeExecutable?: string, private readonly spawnImpl?: SpawnFn) {
    this.executable = vscodeExecutable;
  }

  private resolveExecutable(): string | null {
    // Not remembered when missing: VS Code may be installed while EV runs.
    this.executable ??= findVSCodeExecutable();
    return this.executable;
  }

  /**
   * Abre un directorio o archivo existente en una nueva ventana independiente de Visual Studio Code.
   * Sin límite de ventanas concurrentes. Se lanza Code.exe directamente, sin shell. Nunca crea carpetas.
   */
  async open(targetPath: string, allowlist?: Allowlist): Promise<{ path: string; launched: boolean }> {
    const resolved = path.resolve(targetPath);
    allowlist?.assertPathAllowed(resolved);
    if (!fs.existsSync(resolved)) throw new ToolError("PROYECTO_NO_EXISTE", `No encontré "${path.basename(resolved)}".`);

    const exe = this.resolveExecutable();
    if (!exe) throw new ToolError("VSCODE_NOT_AVAILABLE", "No encontré Visual Studio Code en este equipo.");

    // Proceso desacoplado: no bloquea EV ni limita el número de ventanas concurrentes
    const launched = await launchDetached(exe, ["--new-window", resolved], this.spawnImpl);
    return { path: resolved, launched };
  }
}
