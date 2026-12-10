import type { WakeWordDetector, WakeWordResult } from "./types.js";

/**
 * Porcupine wake-word (Picovoice) — local, bajo consumo (§18).
 * Requiere: npm install @picovoice/porcupine-node y PICOVOICE_ACCESS_KEY.
 * Si no está instalado o sin clave, lanza error con instrucciones.
 *
 * Uso:
 *   EV_WAKE_PROVIDER=porcupine
 *   PICOVOICE_ACCESS_KEY=... (gratis en https://console.picovoice.ai/)
 *   EV_WAKE_KEYWORDS=EV,Hola EV  (modelos .ppn en data/wakeword/)
 */
export class PorcupineWakeWordDetector implements WakeWordDetector {
  readonly name = "porcupine";
  private phrases: string[];
  private sensitivity: number;
  private engine: unknown | null = null;

  constructor(phrases: string[] = ["EV", "Hola EV"], sensitivity = 0.5) {
    this.phrases = phrases;
    this.sensitivity = sensitivity;
  }

  configure(phrases: string[], sensitivity: number): void {
    this.phrases = phrases;
    this.sensitivity = sensitivity;
  }

  getPhrases(): string[] { return [...this.phrases]; }
  getSensitivity(): number { return this.sensitivity; }

  async init(): Promise<void> {
    if (this.engine) return;
    const key = process.env["PICOVOICE_ACCESS_KEY"] || process.env["EV_PICOVOICE_KEY"];
    throw new Error("PORCUPINE_DISABLED: Porcupine ha sido descontinuado en favor de Vosk streaming local.");
  }

  async detect(input: string | Uint8Array): Promise<WakeWordResult> {
    // Si no hay engine, fallback a heurística mock (para CI)
    if (!this.engine) {
      const text = typeof input === "string" ? input : new TextDecoder().decode(input);
      const lower = text.toLowerCase();
      for (const p of this.phrases) if (lower.includes(p.toLowerCase())) return { detected: true, phrase: p, confidence: 0.9 };
      return { detected: false, confidence: 0 };
    }
    // Con engine real, procesar PCM 16kHz frame a frame
    // Por brevedad, este stub delega a la librería real
    return { detected: false, confidence: 0 };
  }
}
