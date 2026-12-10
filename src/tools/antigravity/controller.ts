import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { Allowlist } from "../../security/allowlist.js";
import { launchDetached, type SpawnFn } from "../system/launch.js";

export class AntigravityController {
  private executablePath: string;

  /** @param spawnImpl Injected in tests so no real window opens. */
  constructor(executablePath?: string, private readonly spawnImpl?: SpawnFn) {
    if (executablePath) {
      this.executablePath = executablePath;
    } else {
      // Ruta por defecto en Windows instalada para el usuario
      const localPrograms = path.join(
        os.homedir(),
        "AppData",
        "Local",
        "Programs",
        "Antigravity",
        "Antigravity.exe"
      );
      this.executablePath = fs.existsSync(localPrograms) ? localPrograms : "Antigravity.exe";
    }
  }

  getExecutablePath(): string {
    return this.executablePath;
  }

  /**
   * Comprueba si Antigravity IDE está actualmente en ejecución en el sistema
   */
  async isRunning(): Promise<boolean> {
    try {
      const { exec } = await import("node:child_process");
      return new Promise<boolean>((resolve) => {
        exec('tasklist /FI "IMAGENAME eq Antigravity.exe" /NH', (err, stdout) => {
          if (err) return resolve(false);
          resolve(stdout.toLowerCase().includes("antigravity.exe"));
        });
      });
    } catch {
      return false;
    }
  }

  /**
   * Abre un proyecto existente o inicializa uno nuevo en Google Antigravity IDE
   */
  async openProject(
    projectPath: string,
    options: { isNewProject?: boolean; allowlist?: Allowlist } = {}
  ): Promise<{ projectPath: string; launched: boolean; isNew: boolean; alreadyRunning: boolean }> {
    const resolved = path.resolve(projectPath);

    if (options.allowlist) {
      options.allowlist.assertPathAllowed(resolved);
    }

    const alreadyRunning = await this.isRunning();

    let isNew = false;
    if (!fs.existsSync(resolved)) {
      await fs.promises.mkdir(resolved, { recursive: true });
      isNew = true;
    } else if (options.isNewProject) {
      isNew = true;
    }

    // Sin shell: la ruta del proyecto va como argumento, nunca como parte de un comando
    const launched = await launchDetached(this.executablePath, [resolved], this.spawnImpl);

    return {
      projectPath: resolved,
      launched,
      isNew,
      alreadyRunning,
    };
  }
}
