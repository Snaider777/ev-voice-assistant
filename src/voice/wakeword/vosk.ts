import fs from "node:fs";
import path from "node:path";
import type { WakeWordDetector, WakeWordResult } from "./types.js";

/**
 * Vosk Wake-word — 100% local, sin registro, sin API key (§18).
 * Usa el MISMO modelo Vosk que STT (data/models/vosk-model-es-0.42).
 * Detecta "EV" pronunciado como "I V I" (inglés) o "E V" / "e uve" (español).
 *
 * Ventajas vs Porcupine: sin correo corporativo, sin límite, open-source.
 * Grammar: ["ev", "i v i", "e uve", "hola ev", "hey ev", "hola i v i"]
 *
 * Uso:
 *   EV_WAKE_PROVIDER=vosk
 *   EV_VOSK_MODEL=data/models/vosk-model-es-0.42
 *   EV_WAKE_WORDS=EV,Hola EV,Hey EV
 *   EV_WAKE_WORD_SENSITIVITY=0.55  (no usado en Vosk, pero kept para compat)
 */
export class VoskWakeWordDetector implements WakeWordDetector {
  readonly name = "vosk-wakeword";
  private phrases: string[];
  private sensitivity: number;
  private modelPath: string;
  private vosk: unknown | null = null;
  private model: unknown | null = null;

  // Variantes fonéticas calibradas para Vosk español (§18)
  // Vosk español a menudo transcribe "Oye EV / Hey EV / Oye Ivi" como "oye y ve", "oye y vi", "heidi", "ivi", "ibi", etc.
  private static readonly EV_VARIANTS = [
    // Oye + variantes
    "oye y ve",
    "oye y vi",
    "oye y bi",
    "oye ivi",
    "oye ivy",
    "oye ibi",
    "oye ev",
    "oye eve",
    "oye heidi",
    "oye heydi",
    "oye gaby",
    "oye david",
    "oye beat",
    "oye di",
    "oye vi",
    // Hey + variantes
    "hey ivi",
    "hey ivy",
    "hey ibi",
    "hey ev",
    "hey eve",
    "hey y vi",
    "hey y ve",
    "hey heidi",
    "hey heydi",
    // Hola + variantes
    "hola ivi",
    "hola ivy",
    "hola ibi",
    "hola ev",
    "hola eve",
    "hola y vi",
    "hola y ve",
    "hola heidi",
    // Ok / Bueno
    "ok ivi",
    "ok ev",
    "bueno ivi",
    "bueno ev",
    // Palabras sueltas fonéticas
    "heidi",
    "heydi",
    "i v i",
    "e uve",
    "e v",
    "ay vi",
    "ai vi",
    "y vi",
    "y ve",
    "ivi",
    "ivy",
    "ibi",
    "evi",
    "eve",
    "ev",
  ];

  constructor(phrases: string[] = ["EV", "Hola EV", "Hey EV"], sensitivity = 0.55, modelPath = process.env["EV_VOSK_MODEL"] ?? "data/models/vosk-model-es-0.42") {
    this.phrases = phrases;
    this.sensitivity = sensitivity;
    this.modelPath = path.resolve(modelPath);
  }

  configure(phrases: string[], sensitivity: number): void {
    this.phrases = phrases;
    this.sensitivity = sensitivity;
  }

  getPhrases(): string[] { return [...this.phrases]; }
  getSensitivity(): number { return this.sensitivity; }

  private async loadModel(): Promise<void> {
    if (this.model) return;
    if (!fs.existsSync(this.modelPath)) {
      throw new Error(
        `VOSK_MODEL_NOT_FOUND: No existe ${this.modelPath}. Descarga:\n` +
        `  curl -L https://alphacephei.com/vosk/models/vosk-model-es-0.42.zip -o /tmp/vosk.zip && unzip /tmp/vosk.zip -d data/models/\n` +
        `Ver VOICE_SETUP.md`
      );
    }
    try {
      // @ts-ignore — optional dep
      const mod = await import("vosk");
      try { (mod as unknown as { setLogLevel?: (l: number) => void }).setLogLevel?.(-1); } catch {}
      this.vosk = mod;
      const { Model } = mod as unknown as { Model: new (p: string) => unknown };
      this.model = new Model(this.modelPath);
    } catch (e) {
      throw new Error(`VOSK_LOAD_FAILED: ${(e as Error).message}`);
    }
  }

  async detect(input: string | Uint8Array): Promise<WakeWordResult> {
    if (typeof input === "string") return this.detectText(input);

    // Audio PCM: usa STT completo y luego busca wake en el texto (evita falsos positivos de grammar limitada)
    // La grammar limitada forzaba todo silencio a "ev" → flood. Con STT completo, silencio → texto vacío → no detecta.
    try {
      await this.loadModel();
      // Chequeo rápido de energía: si es silencio, no es wake
      const buf = Buffer.from(input);
      let sum = 0;
      for (let i = 0; i < Math.min(buf.length, 3200); i += 2) {
        const s = buf.readInt16LE(i);
        sum += s * s;
      }
      const rms = Math.sqrt(sum / (Math.min(buf.length, 3200) / 2));
      if (rms < 300) return { detected: false, confidence: 0 }; // silencio

      const vosk = this.vosk as unknown as {
        Recognizer: new (opts: { model: unknown; sampleRate: number }) => {
          acceptWaveform: (data: Buffer, len: number) => boolean;
          finalResult: () => { text: string };
          result: () => { text: string };
          partialResult: () => { partial: string };
          free: () => void;
        };
      };
      const rec = new vosk.Recognizer({ model: this.model!, sampleRate: 16000 });
      const isFinalW = rec.acceptWaveform(buf, buf.length);
      let text = "";
      if (isFinalW) {
        try { text = (rec.result() as unknown as { text: string }).text || ""; } catch {}
      } else {
        try { text = (rec.partialResult() as unknown as { partial: string }).partial || ""; } catch {}
      }
      if (!text) {
        try { text = (rec.finalResult() as unknown as { text: string }).text || rec.result().text || ""; } catch { text = rec.result().text || ""; }
      }
      rec.free();
      text = text.toLowerCase().trim();
      if (!text) return { detected: false, confidence: 0 };
      // Busca wake en el texto transcrito (más fiable que grammar)
      for (const variant of VoskWakeWordDetector.EV_VARIANTS) {
        if (text.includes(variant)) {
          return { detected: true, phrase: variant, confidence: 0.9 };
        }
      }
      for (const p of this.phrases) {
        if (text.includes(p.toLowerCase())) return { detected: true, phrase: p, confidence: 0.92 };
      }
      return { detected: false, confidence: 0.1 };
    } catch {
      const text = new TextDecoder().decode(input);
      return this.detectText(text);
    }
  }

  private detectText(text: string): WakeWordResult {
    const lower = text.toLowerCase().trim();
    // 1. Variantes fonéticas exactas (ordenadas de más larga a más corta)
    for (const variant of VoskWakeWordDetector.EV_VARIANTS) {
      const escaped = variant.replace(/\s+/g, "\\s+");
      const re = new RegExp(`(^|\\b)${escaped}(\\b|$)`, "i");
      if (re.test(lower)) {
        return { detected: true, phrase: variant, confidence: 0.9 };
      }
    }
    // 2. Frases completas configuradas
    const sorted = [...this.phrases].sort((a, b) => b.length - a.length);
    for (const phrase of sorted) {
      const isShort = phrase.toLowerCase() === "ev";
      if (isShort) {
        if (/\bev\b/i.test(text)) return { detected: true, phrase: "EV", confidence: 0.85 };
      } else {
        if (lower.includes(phrase.toLowerCase())) return { detected: true, phrase, confidence: 0.92 };
      }
    }
    return { detected: false, confidence: 0 };
  }
}
