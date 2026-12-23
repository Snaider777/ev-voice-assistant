import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

/** Exit code when EV was already open. Iniciar_EV.bat then leaves the window of the first one alone. */
export const ALREADY_OPEN = 3;

/** A junction or a short name leads to the same data as the real path. */
function realPath(folder: string): string {
  try {
    fs.mkdirSync(folder, { recursive: true });
    return fs.realpathSync.native(folder);
  } catch {
    return path.resolve(folder);
  }
}

/**
 * False when another EV already uses this data folder: two of them would run each order twice and erase each
 * other's memories. The lock is a named pipe, which Windows removes when the process ends, even if it crashes.
 */
export function lockDataFolder(folder: string): Promise<boolean> {
  // EV only runs on Windows; elsewhere a socket file would survive a crash
  if (process.platform !== "win32") return Promise.resolve(true);
  const id = createHash("sha256").update(realPath(folder).toLowerCase()).digest("hex").slice(0, 16);
  return new Promise((resolve) => {
    const lock = net.createServer((client) => client.destroy());
    lock.once("error", (e: NodeJS.ErrnoException) => resolve(e.code !== "EADDRINUSE" && e.code !== "EACCES"));
    lock.listen(`\\\\.\\pipe\\ev-${id}`, () => resolve(true));
    // Held until the process ends, without keeping it alive
    lock.unref();
  });
}
