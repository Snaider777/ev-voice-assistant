import type { TextToSpeechProvider, TTSOptions, SynthesisResult } from "./types.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, exec } from "node:child_process";

/**
 * Piper TTS Provider — Local, rápido y de alta fidelidad basado en ONNX (§20).
 * Lee el modelo desde EV_PIPER_MODEL o busca en data/piper/voices/.
 * Ejecuta piper.exe por stdin UTF-8, reproduce el audio en Windows vía SoundPlayer
 * y limpia los archivos temporales al terminar.
 */
export class PiperTTSProvider implements TextToSpeechProvider {
  readonly name = "piper";
  private customModelPath?: string;
  private customPiperPath?: string;
  private currentPlaybackProcess: any = null;

  constructor(modelPath?: string, piperPath?: string) {
    this.customModelPath = modelPath;
    this.customPiperPath = piperPath;
  }

  private resolvePiperExe(): string | null {
    if (this.customPiperPath && fs.existsSync(this.customPiperPath)) {
      return this.customPiperPath;
    }
    const envPath = process.env.EV_PIPER_PATH;
    if (envPath && fs.existsSync(envPath)) return envPath;

    const candidates = [
      path.join(process.cwd(), "data", "piper", "piper.exe"),
      "C:\\piper\\piper.exe",
    ];

    for (const cand of candidates) {
      if (fs.existsSync(cand)) return cand;
    }

    return "piper.exe"; // Fallback to PATH
  }

  private resolveModelPath(): string | null {
    const envModel = process.env.EV_PIPER_MODEL || this.customModelPath;
    if (envModel) {
      if (fs.existsSync(envModel)) return envModel;
      const relativeCwd = path.join(process.cwd(), envModel);
      if (fs.existsSync(relativeCwd)) return relativeCwd;
      const inVoicesDir = path.join(process.cwd(), "data", "piper", "voices", path.basename(envModel));
      if (fs.existsSync(inVoicesDir)) return inVoicesDir;
    }

    const defaultCandidates = [
      path.join(process.cwd(), "data", "piper", "voices", "ev_asistente.onnx"),
      path.join(process.cwd(), "data", "piper", "voices", "es_MX-ald-medium.onnx"),
      path.join(process.cwd(), "data", "piper", "voices", "es_ES-sharvard-medium.onnx"),
      "C:\\piper\\es_ES-sharvard-medium.onnx",
    ];

    for (const cand of defaultCandidates) {
      if (fs.existsSync(cand)) return cand;
    }

    // Auto-detectar cualquier modelo .onnx en data/piper/voices/
    try {
      const voicesDir = path.join(process.cwd(), "data", "piper", "voices");
      if (fs.existsSync(voicesDir)) {
        const files = fs.readdirSync(voicesDir);
        const onnx = files.find((f) => f.endsWith(".onnx"));
        if (onnx) return path.join(voicesDir, onnx);
      }
    } catch {}

    return null;
  }

  async synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult> {
    const piperExe = this.resolvePiperExe();
    const modelPath = this.resolveModelPath();

    if (!piperExe || !modelPath || !fs.existsSync(modelPath)) {
      // Fallback nativo a Windows SAPI (Sabina) si no se encuentra Piper o el modelo
      const { WindowsTTSProvider } = await import("./windows-tts.js");
      const fallback = new WindowsTTSProvider();
      return fallback.synthesize(text, options);
    }

    const tempWav = path.join(os.tmpdir(), `ev_piper_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.wav`);

    try {
      // Ejecuta piper.exe enviando texto por stdin UTF-8
      await new Promise<void>((resolve, reject) => {
        const child = spawn(piperExe, ["--model", modelPath, "--output_file", tempWav], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });

        let stderr = "";
        child.stderr?.on("data", (d) => {
          stderr += d.toString();
        });

        child.on("error", (err) => reject(err));
        child.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Piper exit code ${code}: ${stderr}`));
        });

        // Enviar texto UTF-8 al stdin de Piper
        child.stdin?.write(text, "utf-8");
        child.stdin?.end();
      });

      if (!fs.existsSync(tempWav)) {
        throw new Error("Piper no generó el archivo de audio");
      }

      const audioBuffer = fs.readFileSync(tempWav);
      const duration = Math.max(0.5, text.length * 0.065);

      // Reproducción limpia en Windows con SoundPlayer PlaySync (bloquea hasta finalizar reproducción)
      if (process.platform === "win32") {
        const escapedPath = tempWav.replace(/\\/g, "/").replace(/'/g, "''");
        const psCmd = `powershell -NoProfile -NonInteractive -Command "Add-Type -AssemblyName System.Speech; $p = New-Object System.Media.SoundPlayer('${escapedPath}'); $p.PlaySync(); $p.Dispose();"`;
        await new Promise<void>((resolve) => {
          this.currentPlaybackProcess = exec(psCmd, { timeout: Math.max(15000, Math.ceil(duration * 1000 + 5000)) }, () => {
            this.currentPlaybackProcess = null;
            resolve();
          });
        });
      }

      // Marcar como reproducido para que capas superiores (speakText) no dupliquen la reproducción
      const audio = new Uint8Array(audioBuffer);
      (audio as unknown as { _alreadyPlayed?: boolean })._alreadyPlayed = true;

      return {
        audio,
        text,
        duration,
        voice: path.basename(modelPath, ".onnx"),
      };
    } catch (error) {
      console.error("[EV:piper] Error sintetizando con Piper:", (error as Error).message);
      // Fallback garantizado a WindowsTTS
      const { WindowsTTSProvider } = await import("./windows-tts.js");
      const fallback = new WindowsTTSProvider();
      return fallback.synthesize(text, options);
    } finally {
      // Elimina el archivo temporal .wav
      try {
        if (fs.existsSync(tempWav)) {
          fs.unlinkSync(tempWav);
        }
      } catch {}
    }
  }

  async stop(): Promise<void> {
    try {
      if (this.currentPlaybackProcess) {
        const pid = this.currentPlaybackProcess.pid;
        if (pid) {
          exec(`taskkill /F /T /PID ${pid} >nul 2>&1`, () => {});
        }
        try { this.currentPlaybackProcess.kill("SIGKILL"); } catch {}
        this.currentPlaybackProcess = null;
      }
      if (process.platform === "win32") {
        exec(`powershell -NoProfile -NonInteractive -Command "Get-Process powershell -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'System.Media.SoundPlayer' } | Stop-Process -Force"`, () => {});
      }
    } catch {}
  }
}
