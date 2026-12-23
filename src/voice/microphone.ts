import { EventEmitter } from "node:events";
import fs from "node:fs";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";

export interface MicrophoneOptions {
  spawnImpl?: typeof spawn;
  /** Path of sox.exe. By default SOX_PATH, then PATH, then the usual folders. */
  soxPath?: string;
  platform?: NodeJS.Platform;
  /** Number of the device in Windows. Null: the default one. */
  device?: number | null;
  /** How long to wait to see whether SoX fails at once. */
  settleMs?: number;
  /** First wait before restarting; it doubles up to `maxRestartMs`. */
  restartMs?: number;
  maxRestartMs?: number;
  /** SoX is restarted after this long without audio. */
  stallMs?: number;
}

const BENIGN = /WARN rate|WARN dither|clipped|sox WARN/i;

/**
 * Microphone capture through SoX: PCM 16 kHz, 16 bit, mono.
 *
 * Events: `data` (Uint8Array), `down` (reason: string) when capture stops by itself and `up` when it
 * works again. It keeps retrying until stop() is called.
 */
export class Microphone extends EventEmitter {
  private readonly opts: Required<Omit<MicrophoneOptions, "soxPath">> & { soxPath?: string };
  private proc: ChildProcess | null = null;
  private recording = false;
  private receiving = false;
  private failures = 0;
  private lastError = "";
  private lastDataAt = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;

  constructor(options: MicrophoneOptions = {}) {
    super();
    this.opts = {
      spawnImpl: options.spawnImpl ?? spawn,
      platform: options.platform ?? process.platform,
      device: options.device ?? null,
      settleMs: options.settleMs ?? 200,
      restartMs: options.restartMs ?? 1000,
      maxRestartMs: options.maxRestartMs ?? 30_000,
      stallMs: options.stallMs ?? 6000,
      ...(options.soxPath ? { soxPath: options.soxPath } : {}),
    };
  }

  private findSox(): string | null {
    if (this.opts.soxPath) return this.opts.soxPath;
    const envPath = process.env.SOX_PATH || process.env.SOX;
    for (const p of envPath ? [envPath, `${envPath}.exe`] : []) if (fs.existsSync(p)) return p;
    try {
      const out = spawnSync(this.opts.platform === "win32" ? "where.exe" : "which", ["sox"], { encoding: "utf-8", windowsHide: true });
      const first = out.status === 0 ? out.stdout.trim().split(/\r?\n/)[0]?.trim() : "";
      if (first && fs.existsSync(first)) return first;
    } catch {
      // not in PATH: try the usual folders
    }
    const candidates = [
      "C:\\Program Files (x86)\\sox-14-4-2\\sox.exe",
      "C:\\Program Files\\sox-14-4-2\\sox.exe",
      "C:\\sox\\sox.exe",
      "C:\\Program Files (x86)\\sox\\sox.exe",
    ];
    return candidates.find((p) => fs.existsSync(p)) ?? null;
  }

  async start(): Promise<void> {
    if (this.recording) return;
    const sox = this.findSox() ?? (this.opts.platform === "win32" ? null : "sox");
    if (!sox) throw new Error("SOX_NOT_FOUND: falta SoX, el programa que captura el micrófono. Instálalo como explica VOICE_SETUP.md o indica su ruta en SOX_PATH.");
    this.recording = true;
    this.failures = 0;
    this.launch(sox);
    await new Promise((r) => setTimeout(r, this.opts.settleMs));
    if (!this.proc) {
      const reason = this.lastError || "SoX se cerró al iniciar";
      await this.stop();
      throw new Error(`MIC_START_FAILED: ${reason}. Revisa el micrófono en Configuración → Sonido → Entrada.`);
    }
    this.watchdog = setInterval(() => {
      if (this.proc && Date.now() - this.lastDataAt > this.opts.stallMs) {
        this.lastError = "el micrófono dejó de enviar audio";
        this.proc.kill();
      }
    }, Math.max(20, this.opts.stallMs / 3));
    this.watchdog.unref();
  }

  private launch(sox: string): void {
    const input = this.opts.platform === "win32" ? ["-t", "waveaudio", this.opts.device === null ? "default" : String(this.opts.device)] : ["--default-device"];
    // Small pieces: with the usual ones each word reaches the recognizer a quarter of a second late
    const args = [...input, "-q", "--buffer", "3200", "--rate", "16000", "--channels", "1", "--encoding", "signed-integer", "--bits", "16", "--type", "raw", "-"];
    const child = this.opts.spawnImpl(sox, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    this.proc = child;
    this.lastDataAt = Date.now();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.proc !== child) return;
      this.lastDataAt = Date.now();
      this.failures = 0;
      if (!this.receiving) {
        this.receiving = true;
        this.emit("up");
      }
      this.emit("data", new Uint8Array(chunk));
    });
    child.stderr?.on("data", (data: Buffer) => {
      const msg = data.toString().trim();
      if (msg && !BENIGN.test(msg)) this.lastError = msg.slice(0, 300);
    });

    const ended = (reason: string) => {
      if (this.proc !== child) return; // "error" and "close" may both arrive
      this.proc = null;
      if (!this.recording) return;
      if (this.receiving || this.failures === 0) this.emit("down", this.lastError || reason);
      this.receiving = false;
      const wait = Math.min(this.opts.maxRestartMs, this.opts.restartMs * 2 ** this.failures++);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (this.recording) this.launch(sox);
      }, wait);
      this.restartTimer.unref();
    };
    child.on("error", (e: NodeJS.ErrnoException) => ended(e.code === "ENOENT" ? `no encontré SoX en ${sox}` : e.message));
    child.on("close", (code) => ended(`SoX se cerró (código ${code ?? "ninguno"})`));
  }

  async stop(): Promise<void> {
    this.recording = false;
    this.receiving = false;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    if (this.watchdog) clearInterval(this.watchdog);
    this.restartTimer = null;
    this.watchdog = null;
    const child = this.proc;
    this.proc = null;
    child?.kill();
  }

  /** True only while audio is really arriving. */
  isActive(): boolean {
    return this.recording && this.receiving;
  }
}
