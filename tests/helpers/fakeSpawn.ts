import { EventEmitter } from "node:events";
import type { SpawnFn } from "../../src/tools/system/launch.js";

/** Fake child_process.spawn: records calls and never opens a real window. */
export function createFakeSpawn(opts: { fail?: boolean } = {}) {
  const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
  const spawnImpl = ((command: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ command, args: [...args], options });
    const child = new EventEmitter() as EventEmitter & { unref: () => void };
    child.unref = () => {};
    process.nextTick(() => (opts.fail ? child.emit("error", new Error("ENOENT")) : child.emit("spawn")));
    return child;
  }) as unknown as SpawnFn;
  return { spawnImpl, calls };
}
