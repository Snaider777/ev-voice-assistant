import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

/**
 * Microphone capture — Windows via SoX directo (sin node-record-lpcm16).
 * Provee AudioBuffer PCM 16kHz 16bit mono para Vosk.
 * Usa SoX con dispositivo por defecto para evitar tilde en AUDIODEV.
 */
export class Microphone extends EventEmitter {
  private proc: ReturnType<typeof spawn> | null = null;
  private isRecording = false;

  private findSox(): string | null {
    const envPath = process.env.SOX_PATH || process.env.SOX;
    if (envPath && fs.existsSync(envPath)) return envPath;
    if (envPath && fs.existsSync(envPath + ".exe")) return envPath + ".exe";
    try {
      const cmd = process.platform === "win32" ? "where sox" : "which sox";
      const out = spawnSync(cmd, { shell: true, encoding: "utf-8" });
      if (out.status === 0 && out.stdout.trim()) {
        const first = out.stdout.trim().split(/\r?\n/)[0]!.trim();
        if (first && fs.existsSync(first)) return first;
      }
    } catch {}
    const candidates = [
      "C:\\Program Files (x86)\\sox-14-4-2\\sox.exe",
      "C:\\Program Files\\sox-14-4-2\\sox.exe",
      "C:\\sox\\sox.exe",
      "C:\\Program Files (x86)\\sox\\sox.exe",
    ];
    for (const p of candidates) if (fs.existsSync(p)) return p;
    return null;
  }

  async start(): Promise<void> {
    if (this.isRecording) return;
    this.isRecording = true;

    const soxPath = this.findSox();
    if (!soxPath && process.platform === "win32") {
      throw new Error(
        "SoX no encontrado. Instala SoX: https://sourceforge.net/projects/sox/files/sox/14.4.2/sox-14-4-2-win-setup.exe/download\n" +
        "Añade sox.exe al PATH y reinicia la terminal. Verifica: sox --version\n" +
        "O setea SOX_PATH=C:\\Program Files (x86)\\sox-14-4-2\\sox.exe en .env"
      );
    }

    const soxCmd = soxPath ?? "sox";
    // Array EXACTO requerido para Windows (ver tarea): -t waveaudio default -q --rate 16000 --channels 1 --encoding signed-integer --bits 16 --type raw -
    const args = process.platform === "win32"
      ? ["-t", "waveaudio", "default", "-q", "--rate", "16000", "--channels", "1", "--encoding", "signed-integer", "--bits", "16", "--type", "raw", "-"]
      : ["--default-device", "-q", "--rate", "16000", "--channels", "1", "--encoding", "signed-integer", "--bits", "16", "--type", "raw", "-"];

    console.log(`[EV][mic] Iniciando SoX: ${soxCmd} ${args.join(" ")}`);

    const cp = spawn(soxCmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    this.proc = cp;

    cp.stdout.on("data", (chunk: Buffer) => {
      this.emit("data", new Uint8Array(chunk));
    });

    // Captura stderr de SoX — filtra warnings benignos (rate clipping, dither)
    cp.stderr.on("data", (data: Buffer) => {
      const msg = data.toString().trim();
      // Suprimir warnings benignos que aparecen al cerrar o en audio normal
      if (/WARN rate|WARN dither|clipped|sox WARN/i.test(msg)) return;
      if (msg.length === 0) return;
      console.error("[SoX Error]:", msg);
      this.emit("error", new Error(msg));
    });

    cp.on("error", (err: Error) => {
      const msg = (err as NodeJS.ErrnoException).code === "ENOENT" ? `SoX no encontrado en ${soxCmd}` : err.message;
      console.error("[SoX Error]:", msg);
      this.emit("error", new Error(msg));
    });

    cp.on("close", (code) => {
      if (code !== 0 && code !== null && this.isRecording) {
        const msg = `SoX salió con código ${code}. Verifica micrófono en Configuración → Sonido → Entrada.`;
        console.error("[SoX Error]:", msg);
        this.emit("error", new Error(msg));
      }
    });

    // Espera un poco para ver si SoX falla rápido (ej. no default device)
    await new Promise((r) => setTimeout(r, 200));
    if (cp.exitCode !== null && cp.exitCode !== 0) {
      throw new Error(`SoX falló al iniciar (código ${cp.exitCode}). Revisa [SoX Error] arriba.`);
    }
  }

  async stop(): Promise<void> {
    if (!this.isRecording) return;
    this.isRecording = false;
    if (this.proc) {
      try {
        // Enviar SIGINT primero para un cierre limpio (evita warnings de rate clipping)
        if (process.platform === "win32") {
          // En Windows, kill() envía SIGTERM que es lo más limpio disponible
          this.proc.kill("SIGTERM");
        } else {
          this.proc.kill("SIGINT");
        }
        // Esperar brevemente para que cierre limpio
        await new Promise((r) => setTimeout(r, 100));
        // Si sigue vivo, forzar cierre
        if (!this.proc.killed) {
          this.proc.kill("SIGKILL");
        }
      } catch {}
    }
    this.proc = null;
  }

  isActive(): boolean {
    return this.isRecording;
  }
}
