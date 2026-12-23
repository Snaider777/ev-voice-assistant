import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import type { Allowlist } from "../../security/allowlist.js";
import { launchDetached, type SpawnFn } from "../system/launch.js";

function isAntigravityRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("tasklist", ["/FI", "IMAGENAME eq Antigravity.exe", "/NH"], { windowsHide: true }, (err, stdout) => {
      resolve(!err && stdout.toLowerCase().includes("antigravity.exe"));
    });
  });
}

export class AntigravityController {
  private executablePath: string;

  /** @param spawnImpl Injected in tests so no real window opens. */
  constructor(
    executablePath?: string,
    private readonly spawnImpl?: SpawnFn,
  ) {
    if (executablePath) {
      this.executablePath = executablePath;
    } else {
      // Ruta por defecto en Windows instalada para el usuario
      const localPrograms = path.join(os.homedir(), "AppData", "Local", "Programs", "Antigravity", "Antigravity.exe");
      this.executablePath = fs.existsSync(localPrograms) ? localPrograms : "Antigravity.exe";
    }
  }

  getExecutablePath(): string {
    return this.executablePath;
  }

  /** Comprueba si Antigravity IDE está actualmente en ejecución en el sistema */
  async isRunning(): Promise<boolean> {
    return isAntigravityRunning();
  }

  /**
   * Abre un proyecto en Google Antigravity IDE. Solo crea la carpeta si se pidió un proyecto nuevo;
   * si Antigravity no arranca, la carpeta recién creada se quita.
   */
  async openProject(
    projectPath: string,
    options: { isNewProject?: boolean; allowlist?: Allowlist } = {}
  ): Promise<{ projectPath: string; launched: boolean; isNew: boolean; alreadyRunning: boolean }> {
    const resolved = path.resolve(projectPath);
    options.allowlist?.assertPathAllowed(resolved, "open");

    const exists = fs.existsSync(resolved);
    if (!exists && !options.isNewProject) throw new Error(`PROJECT_NOT_FOUND: ${resolved}`);

    const alreadyRunning = await this.isRunning();
    if (!exists) {
      options.allowlist?.assertPathAllowed(resolved, "write");
      await fs.promises.mkdir(resolved, { recursive: true });
    }

    // Sin shell: la ruta del proyecto va como argumento, nunca como parte de un comando
    const launched = await launchDetached(this.executablePath, [resolved], this.spawnImpl);
    // rmdir only removes an empty folder
    if (!launched && !exists) await fs.promises.rmdir(resolved).catch(() => {});

    return { projectPath: resolved, launched, isNew: !exists, alreadyRunning };
  }
}
