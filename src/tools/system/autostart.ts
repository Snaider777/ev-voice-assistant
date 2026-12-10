import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);

/**
 * Windows autostart — escribe en HKCU\Software\Microsoft\Windows\CurrentVersion\Run
 * Solo cuando EV_AUTO_START=true o usuario activa "Iniciar con Windows" en tray.
 * Mock en tests; real requiere permiso de escritura en registro.
 */
export async function enableAutostart(appName = "EV", command: string = process.execPath): Promise<void> {
  if (process.platform !== "win32") throw new Error("Autostart solo en Windows");
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  const value = `"${command}"`;
  await execAsync(`reg add "${key}" /v "${appName}" /t REG_SZ /d ${value} /f`);
}

export async function disableAutostart(appName = "EV"): Promise<void> {
  if (process.platform !== "win32") return;
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  await execAsync(`reg delete "${key}" /v "${appName}" /f`).catch(() => {});
}

export async function isAutostartEnabled(appName = "EV"): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  try {
    const { stdout } = await execAsync(`reg query "${key}" /v "${appName}"`);
    return stdout.includes(appName);
  } catch {
    return false;
  }
}
