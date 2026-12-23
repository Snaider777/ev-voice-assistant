import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** EV → recognizer. */
export type RecognizerRequest =
  | { type: "audio"; chunk: Uint8Array; speaking: boolean }
  /** Forget what was heard. Later answers carry this epoch, so the ones from before can be told apart. */
  | { type: "reset"; epoch: number }
  /** Answered with "alive" when its turn comes, after the audio sent before. */
  | { type: "check" };

/** Recognizer → EV. */
export type RecognizerMessage =
  | { type: "ready" }
  | { type: "failed"; error: string }
  | { type: "alive" }
  | { type: "partial"; text: string; epoch: number }
  | { type: "utterance"; text: string; audio: Uint8Array | undefined; overlapped: boolean; epoch: number };

export interface RecognizerEvents {
  onPartial: (text: string) => void;
  /** `overlapped`: EV was speaking during part of the sentence. */
  onUtterance: (text: string, audio: Buffer | undefined, overlapped: boolean) => void;
  /** The process ended by itself. `restarting` is false when it will not be tried again. */
  onDown: (restarting: boolean, reason: string) => void;
  onUp: () => void;
}

export interface RecognizerProcessOptions extends RecognizerEvents {
  modelPath: string;
  forkImpl?: typeof fork;
  maxRestarts?: number;
  restartMs?: number;
  /** Time between checks that the process still answers. */
  checkMs?: number;
}

/** After working this long, a crash is a new problem and not a loop. */
const HEALTHY_MS = 10 * 60_000;

/** Checks without an answer that mean it hung. Counted, not timed: the clock also runs while the PC sleeps. */
const MAX_UNANSWERED = 6;

/** Next to this file, .ts under tsx and .js in dist. */
const CHILD_FILE = fileURLToPath(new URL(`./recognizerChild${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url));

/**
 * Vosk in a child process: loading the large model takes over a minute without a pause, and EV must keep
 * answering meanwhile. The audio goes through the IPC channel and never touches the disk (§18).
 */
export class RecognizerProcess {
  private child: ChildProcess | null = null;
  private ready = false;
  private stopped = false;
  private epoch = 0;
  private restarts = 0;
  private readyAt = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private checkTimer: NodeJS.Timeout | null = null;
  private unanswered = 0;

  constructor(private readonly opts: RecognizerProcessOptions) {}

  /** Resolves when the model is loaded. */
  start(): Promise<void> {
    this.stopped = false;
    return this.launch();
  }

  isReady(): boolean {
    return this.ready;
  }

  /** Audio that arrives while the model loads is dropped. */
  write(chunk: Uint8Array, speaking: boolean): void {
    if (this.ready) this.send({ type: "audio", chunk, speaking });
  }

  /** Forgets what was being heard, including the results that are still on their way. */
  reset(): void {
    this.epoch++;
    if (this.ready) this.send({ type: "reset", epoch: this.epoch });
  }

  stop(): void {
    this.stopped = true;
    this.ready = false;
    this.stopChecks();
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.child?.kill();
    this.child = null;
  }

  private launch(): Promise<void> {
    // The flags of this process are inherited (execArgv), so the child also runs under tsx
    const options: ForkOptions & { windowsHide: boolean } = { serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true };
    return new Promise((resolve, reject) => {
      const child = (this.opts.forkImpl ?? fork)(CHILD_FILE, [this.opts.modelPath], options);
      this.child = child;
      const ended = (reason: string) => {
        reject(new Error(`VOSK_LOAD_FAILED: ${reason}`));
        if (this.child !== child) return; // stopped, or "error" and "exit" both arrived
        this.child = null;
        this.stopChecks();
        const wasReady = this.ready;
        this.ready = false;
        if (!wasReady) return;
        if (Date.now() - this.readyAt > HEALTHY_MS) this.restarts = 0;
        this.restart(reason);
      };
      child.on("message", (message) => {
        if (this.child !== child) return;
        this.unanswered = 0;
        const m = message as RecognizerMessage;
        if (m.type === "ready") {
          this.ready = true;
          this.readyAt = Date.now();
          this.send({ type: "reset", epoch: this.epoch });
          this.startChecks(child, ended);
          resolve();
        } else if (m.type === "failed") {
          reject(new Error(m.error));
        } else if (m.type !== "alive" && m.epoch === this.epoch) {
          if (m.type === "partial") this.opts.onPartial(m.text);
          else this.opts.onUtterance(m.text, m.audio && Buffer.from(m.audio), m.overlapped);
        }
      });
      child.on("error", (e) => ended(e.message));
      child.on("exit", (code) => ended(`el proceso de reconocimiento se cerró (código ${code ?? "ninguno"})`));
    });
  }

  /** A process that hangs never emits "exit": without this, EV would stay deaf and say that it is listening. */
  private startChecks(child: ChildProcess, ended: (reason: string) => void): void {
    this.stopChecks();
    this.checkTimer = setInterval(() => {
      if (this.unanswered >= MAX_UNANSWERED) {
        ended("el proceso de reconocimiento dejó de responder");
        child.kill("SIGKILL");
        return;
      }
      this.unanswered++;
      this.send({ type: "check" });
    }, this.opts.checkMs ?? 10_000);
    this.checkTimer.unref();
  }

  private stopChecks(): void {
    if (this.checkTimer) clearInterval(this.checkTimer);
    this.checkTimer = null;
    this.unanswered = 0;
  }

  private restart(reason: string): void {
    if (this.stopped) return;
    const again = this.restarts < (this.opts.maxRestarts ?? 3);
    this.opts.onDown(again, reason);
    if (!again) return;
    this.restarts++;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.launch().then(() => this.opts.onUp(), (e: Error) => this.restart(e.message));
    }, this.opts.restartMs ?? 2000);
  }

  private send(message: RecognizerRequest): void {
    // A closed channel is reported by "exit"
    if (this.child?.connected) this.child.send(message, () => {});
  }
}
