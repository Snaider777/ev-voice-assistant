import { EventEmitter } from "node:events";
import type { spawn } from "node:child_process";

export interface FakeChild extends EventEmitter {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  stdinText: string;
  killed: boolean;
  stdout: EventEmitter;
  stderr: EventEmitter;
  exit(code: number | null): void;
  kill(): boolean;
}

/** Fake child_process.spawn whose children live until the test ends them. */
export function fakeProcesses(onSpawn?: (child: FakeChild) => void) {
  const children: FakeChild[] = [];
  const spawnImpl = ((command: string, args: string[], options: { env?: Record<string, string> }) => {
    let ended = false;
    const child = Object.assign(new EventEmitter(), {
      command,
      args,
      env: options?.env ?? {},
      stdinText: "",
      killed: false,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      exit(code: number | null) {
        if (ended) return;
        ended = true;
        setImmediate(() => child.emit("close", code));
      },
      kill() {
        child.killed = true;
        child.exit(null);
        return true;
      },
    }) as unknown as FakeChild;
    Object.assign(child, { stdin: Object.assign(new EventEmitter(), { end: (text: string) => { child.stdinText = text; } }) });
    children.push(child);
    onSpawn?.(child);
    return child;
  }) as unknown as typeof spawn;
  return { spawnImpl, children };
}
