import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { SpeechRecognitionProvider, Transcript } from "./types.js";
import type { AudioBuffer } from "../../voice/types.js";

/**
 * Whisper STT real (§19) — whisper.cpp `whisper-server` local, acelerado por CUDA.
 *
 * - EV arranca whisper-server como proceso hijo (sin shell) escuchando SOLO en 127.0.0.1.
 * - El modelo se carga una vez; cada orden se envía como WAV PCM16 16 kHz por HTTP local.
 * - Si el servidor no existe o falla, `transcribePcm` devuelve null y EV sigue con Vosk.
 * - El audio nunca se escribe a disco ni sale del equipo.
 */

export const DEFAULT_WHISPER_PROMPT =
  "Oye EV, Ivi, Spotify, YouTube, Gemini, ChatGPT, Brave, playlist, aleatorio, descargas, escritorio, Antigravity, Visual Studio Code.";

/** Vocabulary hint for Whisper: base prompt (or the configured one) plus the profile names so they transcribe well. */
export function buildWhisperPrompt(names: string[], base: string = DEFAULT_WHISPER_PROMPT): string {
  const extra = names.map((n) => n.trim()).filter((n) => n && !base.includes(n));
  if (extra.length === 0) return base;
  return `${base.replace(/[.\s]+$/, "")}, ${extra.join(", ")}.`;
}

export interface WhisperServerOptions {
  serverPath?: string;
  modelPath?: string;
  host?: string;
  port?: number;
  language?: string;
  threads?: number;
  prompt?: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  spawnImpl?: typeof nodeSpawn;
  log?: (msg: string) => void;
}

/** Envuelve PCM16 little-endian mono en un contenedor WAV. */
export function pcm16ToWav(pcm: Uint8Array, sampleRate = 16000, channels = 1): Uint8Array {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // tamaño del bloque fmt
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return new Uint8Array(Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]));
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(path.resolve(file)).isFile();
  } catch {
    return false;
  }
}

export class WhisperServerSTT implements SpeechRecognitionProvider {
  readonly name = "whisper";
  private readonly opts: Required<Omit<WhisperServerOptions, "fetchImpl" | "spawnImpl" | "log">>;
  private readonly fetchImpl: typeof fetch;
  private readonly spawnImpl: typeof nodeSpawn;
  private readonly log: (msg: string) => void;
  private child: ChildProcess | null = null;
  private ready = false;
  private starting: Promise<boolean> | null = null;

  constructor(options: WhisperServerOptions = {}) {
    this.opts = {
      serverPath: options.serverPath ?? process.env.EV_WHISPER_SERVER ?? "data/models/whisper/bin/Release/whisper-server.exe",
      modelPath: options.modelPath ?? process.env.EV_WHISPER_MODEL ?? "data/models/whisper/ggml-large-v3-turbo-q5_0.bin",
      host: "127.0.0.1", // nunca exponer fuera del equipo
      port: options.port ?? Number(process.env.EV_WHISPER_PORT ?? 8178),
      language: options.language ?? "es",
      threads: options.threads ?? 4,
      prompt: options.prompt ?? DEFAULT_WHISPER_PROMPT,
      startupTimeoutMs: options.startupTimeoutMs ?? 45000,
      requestTimeoutMs: options.requestTimeoutMs ?? 6000,
    };
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.spawnImpl = options.spawnImpl ?? nodeSpawn;
    this.log = options.log ?? (() => {});
  }

  get baseUrl(): string {
    return `http://${this.opts.host}:${this.opts.port}`;
  }

  isReady(): boolean {
    return this.ready;
  }

  /** ¿Están los archivos instalados? */
  isInstalled(): boolean {
    return isFile(this.opts.serverPath) && isFile(this.opts.modelPath);
  }

  private async ping(): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/`, { signal: AbortSignal.timeout(800) });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Arranca (o reutiliza) whisper-server. Devuelve true si quedó listo. */
  async start(): Promise<boolean> {
    if (this.ready) return true;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      if (await this.ping()) {
        this.ready = true;
        this.log(`Whisper ya estaba activo en ${this.baseUrl}`);
        return true;
      }
      if (!this.isInstalled()) {
        this.log("Whisper no instalado (falta whisper-server.exe o el modelo); se usará solo Vosk.");
        return false;
      }
      const args = [
        "-m", path.resolve(this.opts.modelPath),
        "--host", this.opts.host,
        "--port", String(this.opts.port),
        "-l", this.opts.language,
        "-t", String(this.opts.threads),
        "--prompt", this.opts.prompt,
      ];
      let child: ChildProcess;
      try {
        child = this.spawnImpl(path.resolve(this.opts.serverPath), args, {
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "ignore", "ignore"],
          cwd: path.dirname(path.resolve(this.opts.serverPath)),
        });
      } catch (e) {
        // A file that is not a program fails here, and not with an "error" event
        this.log(`No pude abrir whisper-server: ${(e as Error).message}`);
        return false;
      }
      this.child = child;
      const ended = () => {
        if (this.child !== child) return;
        this.ready = false;
        this.child = null;
      };
      child.on("exit", ended);
      // Without a listener, a program that cannot be opened would close EV
      child.on("error", (e) => {
        this.log(`No pude abrir whisper-server: ${e.message}`);
        ended();
      });
      const deadline = Date.now() + this.opts.startupTimeoutMs;
      while (Date.now() < deadline) {
        if (await this.ping()) {
          this.ready = true;
          this.log(`Whisper listo en ${this.baseUrl}`);
          return true;
        }
        if (this.child === null) break; // el proceso murió
        await new Promise((r) => setTimeout(r, 400));
      }
      this.log(this.child ? "Whisper no respondió a tiempo; se usará solo Vosk." : "Whisper se cerró al iniciar; se usará solo Vosk.");
      await this.stop();
      return false;
    })();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  /** Transcribe PCM16 16 kHz mono. Devuelve null si Whisper no está disponible o falla. */
  async transcribePcm(pcm: Uint8Array): Promise<string | null> {
    if (!this.ready || pcm.length < 16000 * 2 * 0.3) return null; // < 0.3 s: nada útil
    const wav = pcm16ToWav(pcm);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const form = new FormData();
        form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "orden.wav");
        form.append("response_format", "json");
        form.append("temperature", "0.0");
        const res = await this.fetchImpl(`${this.baseUrl}/inference`, {
          method: "POST",
          body: form,
          headers: { connection: "close" }, // whisper-server cierra keep-alive; evita ECONNABORTED
          signal: AbortSignal.timeout(this.opts.requestTimeoutMs),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { text?: string };
        return typeof data.text === "string" ? data.text.trim() : null;
      } catch (e) {
        const timedOut = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";
        if (attempt === 1 || timedOut) {
          this.log(`Whisper falló: ${(e as Error).message}`);
          if (!(await this.ping())) this.ready = false;
          return null;
        }
      }
    }
    return null;
  }

  async transcribe(audio: AudioBuffer): Promise<Transcript> {
    const text = (await this.transcribePcm(audio)) ?? "";
    return { text, language: this.opts.language, confidence: text ? 0.9 : 0, duration: audio.length / (16000 * 2) };
  }

  async stop(): Promise<void> {
    this.ready = false;
    const child = this.child;
    this.child = null;
    if (child && !child.killed) {
      try {
        child.kill();
      } catch {
        // ya terminó
      }
    }
  }
}

/** Compatibilidad con el nombre anterior del proveedor. */
export { WhisperServerSTT as WhisperSTTProvider };
