import type { TextToSpeechProvider, TTSOptions, SynthesisResult } from "./types.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { WindowsTTSProvider } from "./windows-tts.js";
import { SpeechProcess, type SpawnImpl } from "./process.js";
import { scaleWavVolume, wavDuration } from "./wav.js";

export interface PiperOptions {
  modelPath?: string;
  piperPath?: string;
  /** Folder with the installed .onnx voices. */
  voicesDir?: string;
  spawnImpl?: SpawnImpl;
  /** Used when Piper or its model is missing, or Piper fails. */
  fallback?: TextToSpeechProvider;
}

/** The path travels in a variable, never inside the command. */
const PLAY_SCRIPT = "$p = New-Object System.Media.SoundPlayer($env:EV_TTS_FILE); $p.PlaySync(); $p.Dispose();";

/**
 * Piper TTS Provider — Local, rápido y de alta fidelidad basado en ONNX (§20).
 * Lee el modelo desde EV_PIPER_MODEL o busca en data/piper/voices/.
 * Ejecuta piper.exe por stdin UTF-8, reproduce el audio en Windows vía SoundPlayer
 * y limpia los archivos temporales al terminar. stop() corta la síntesis y la reproducción.
 */
export class PiperTTSProvider implements TextToSpeechProvider {
  readonly name = "piper";
  private readonly customModelPath?: string;
  private readonly customPiperPath?: string;
  private readonly voicesDir: string;
  private readonly process: SpeechProcess;
  private readonly fallback: TextToSpeechProvider;
  /** Changes on every stop(), so a synthesis in progress knows it must not play. */
  private generation = 0;

  constructor(options: PiperOptions = {}) {
    this.customModelPath = options.modelPath;
    this.customPiperPath = options.piperPath;
    this.voicesDir = options.voicesDir ?? path.join(process.cwd(), "data", "piper", "voices");
    this.process = new SpeechProcess(options.spawnImpl);
    this.fallback = options.fallback ?? new WindowsTTSProvider({ spawnImpl: options.spawnImpl });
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

  /** `voice` is the name of an installed model, e.g. "es_MX-ald-medium". Unknown names use the default model. */
  private resolveModelPath(voice?: string): string | null {
    if (voice && voice !== "default") {
      const own = path.join(this.voicesDir, `${path.basename(voice, ".onnx")}.onnx`);
      if (fs.existsSync(own)) return own;
    }
    const envModel = this.customModelPath || process.env.EV_PIPER_MODEL;
    if (envModel) {
      if (fs.existsSync(envModel)) return envModel;
      const relativeCwd = path.join(process.cwd(), envModel);
      if (fs.existsSync(relativeCwd)) return relativeCwd;
      const inVoicesDir = path.join(this.voicesDir, path.basename(envModel));
      if (fs.existsSync(inVoicesDir)) return inVoicesDir;
    }

    const defaultCandidates = [
      path.join(this.voicesDir, "ev_asistente.onnx"),
      path.join(this.voicesDir, "es_MX-ald-medium.onnx"),
      path.join(this.voicesDir, "es_ES-sharvard-medium.onnx"),
      "C:\\piper\\es_ES-sharvard-medium.onnx",
    ];

    for (const cand of defaultCandidates) {
      if (fs.existsSync(cand)) return cand;
    }

    // Auto-detectar cualquier modelo .onnx en data/piper/voices/
    try {
      if (fs.existsSync(this.voicesDir)) {
        const files = fs.readdirSync(this.voicesDir);
        const onnx = files.find((f) => f.endsWith(".onnx"));
        if (onnx) return path.join(this.voicesDir, onnx);
      }
    } catch {}

    return null;
  }

  async synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult> {
    const generation = this.generation;
    const cancelled = () => generation !== this.generation;
    const piperExe = this.resolvePiperExe();
    const modelPath = this.resolveModelPath(options?.voice);
    if (!piperExe || !modelPath || !fs.existsSync(modelPath)) return this.fallback.synthesize(text, options);

    const voice = path.basename(modelPath, ".onnx");
    const estimated = Math.max(0.5, text.length * 0.065);
    const cancelledResult: SynthesisResult = { audio: new Uint8Array(), text, duration: 0, voice, cancelled: true };
    const tempWav = path.join(os.tmpdir(), `ev_piper_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.wav`);
    let played = false;

    try {
      const args = ["--model", modelPath, "--output_file", tempWav];
      // Piper writes one file per input line and would keep only the last one
      const oneLine = text.replace(/\s*[\r\n]+\s*/g, " ").trim();
      const speed = options?.speed ?? 1;
      if (speed !== 1) args.push("--length_scale", (1 / speed).toFixed(3));
      const synthesis = await this.process.run({ command: piperExe, args, input: oneLine, timeoutMs: 60_000 });
      if (synthesis === "cancelled" || cancelled()) return cancelledResult;
      if (!fs.existsSync(tempWav)) throw new Error("Piper no generó el archivo de audio");

      const wav = fs.readFileSync(tempWav);
      if (options?.volume !== undefined && scaleWavVolume(wav, options.volume)) fs.writeFileSync(tempWav, wav);
      const duration = wavDuration(wav) ?? estimated;

      if (process.platform === "win32") {
        const playback = await this.process.run({
          command: "powershell.exe",
          args: ["-NoProfile", "-NonInteractive", "-Command", PLAY_SCRIPT],
          env: { EV_TTS_FILE: tempWav },
          timeoutMs: Math.ceil(duration * 1000) + 15_000,
        });
        if (playback === "cancelled" || cancelled()) return cancelledResult;
        played = true;
      }
      return { audio: new Uint8Array(wav), text, duration, voice, played };
    } catch (error) {
      if (cancelled()) return cancelledResult;
      console.error("[EV:piper] Error sintetizando con Piper:", (error as Error).message);
      return await this.fallback.synthesize(text, options);
    } finally {
      try {
        fs.rmSync(tempWav, { force: true });
      } catch {
        // still locked by the player: the system cleans the temp folder
      }
    }
  }

  async stop(): Promise<void> {
    this.generation++;
    await Promise.all([this.process.kill(), this.fallback.stop?.()]);
  }
}
