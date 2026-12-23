import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";

export type SpawnImpl = typeof nodeSpawn;

export interface SpeechProcessSpec {
  command: string;
  args: string[];
  /** Sent through stdin as UTF-8. */
  input?: string;
  /** Extra variables: text and paths travel here, never inside the command. */
  env?: Record<string, string>;
  timeoutMs: number;
}

const KILL_WAIT_MS = 1500;

/**
 * Runs one synthesis or playback process at a time and keeps its handle. There is no shell in between,
 * so killing the child is what silences it.
 */
export class SpeechProcess {
  private current: { child: ChildProcess; closed: Promise<void>; killed: boolean } | null = null;

  constructor(private readonly spawnImpl: SpawnImpl = nodeSpawn) {}

  /** Resolves "done", or "cancelled" when kill() ended it. Rejects on failure or timeout. */
  run(spec: SpeechProcessSpec): Promise<"done" | "cancelled"> {
    return new Promise((resolve, reject) => {
      const child = this.spawnImpl(spec.command, spec.args, {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "ignore", "pipe"],
        env: { ...process.env, ...spec.env },
      });
      let markClosed: () => void = () => {};
      const entry = { child, closed: new Promise<void>((r) => { markClosed = r; }), killed: false };
      this.current = entry;

      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, spec.timeoutMs);
      const finish = (error: Error | null, code: number | null) => {
        clearTimeout(timer);
        if (this.current === entry) this.current = null;
        markClosed();
        if (entry.killed) resolve("cancelled");
        else if (error) reject(error);
        else if (timedOut) reject(new Error(`TTS_TIMEOUT: ${spec.command} superó ${spec.timeoutMs} ms`));
        else if (code !== 0) reject(new Error(`${spec.command} terminó con código ${code}: ${stderr.trim().slice(0, 300)}`));
        else resolve("done");
      };
      child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
      child.on("error", (e) => finish(e, null));
      child.on("close", (code) => finish(null, code));
      child.stdin?.on("error", () => { /* the process ended before reading everything */ });
      child.stdin?.end(spec.input ?? "", "utf-8");
    });
  }

  /** Kills the running process and waits until it has ended. */
  async kill(): Promise<void> {
    const entry = this.current;
    if (!entry) return;
    entry.killed = true;
    entry.child.kill();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([entry.closed, new Promise<void>((r) => { timer = setTimeout(r, KILL_WAIT_MS); })]);
    clearTimeout(timer);
  }
}
