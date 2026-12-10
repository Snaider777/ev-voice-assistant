import type { SpeechRecognitionProvider, Transcript } from "./types.js";
import type { AudioBuffer } from "../../voice/types.js";
import fs from "node:fs";
import path from "node:path";

/**
 * Vosk STT — 100% local, sin registro, Windows sin compilar C++ (§19).
 * EFÍMERO por llamada (stateless) — como test-mic-record.mjs que sí funcionó.
 * Cada transcribe() crea un Recognizer nuevo, hace acceptWaveform + finalResult/result y luego free().
 * Esto evita corrupción por buffers superpuestos (sliding windows de 64000 bytes en pipeline.ts).
 */
export class VoskSTTProvider implements SpeechRecognitionProvider {
  readonly name = "vosk";
  private modelPath: string;
  private model: unknown | null = null;
  private vosk: unknown | null = null;

  constructor(modelPath = process.env["EV_VOSK_MODEL"] ?? "data/models/vosk-model-es-0.42") {
    this.modelPath = path.resolve(modelPath);
  }

  private async loadModel(): Promise<void> {
    if (this.model) return;
    if (!fs.existsSync(this.modelPath)) {
      throw new Error(
        `VOSK_MODEL_NOT_FOUND: No existe ${this.modelPath}\n` +
        `Descarga el modelo español:\n` +
        `  curl -L https://alphacephei.com/vosk/models/vosk-model-es-0.42.zip -o /tmp/vosk.zip\n` +
        `  unzip /tmp/vosk.zip -d data/models/\n` +
        `Ver VOICE_SETUP.md para modelo de calidad (vosk-model-es-0.42).`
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
      throw new Error(`VOSK_LOAD_FAILED: ${(e as Error).message}. Verifica que 'vosk' está instalado: npm install vosk`);
    }
  }

  // Streaming recognizer — una sola instancia global para pipeline continuo
  private streamRec: {
    acceptWaveform: (data: Buffer, len: number) => boolean;
    result: () => { text: string };
    partialResult: () => { partial: string };
    finalResult: () => { text: string };
    free: () => void;
  } | null = null;

  private getStreamRec(): {
    acceptWaveform: (data: Buffer, len: number) => boolean;
    result: () => { text: string };
    partialResult: () => { partial: string };
    finalResult: () => { text: string };
    free: () => void;
  } {
    if (this.streamRec) return this.streamRec;
    const vosk = this.vosk as unknown as {
      Recognizer: new (opts: { model: unknown; sampleRate: number }) => {
        acceptWaveform: (data: Buffer, len: number) => boolean;
        result: () => { text: string };
        partialResult: () => { partial: string };
        finalResult: () => { text: string };
        free: () => void;
      };
    };
    this.streamRec = new vosk.Recognizer({ model: this.model!, sampleRate: 16000 });
    return this.streamRec;
  }

  /** Para streaming en vivo: alimenta chunk y devuelve texto parcial/final sin liberar */
  async transcribeChunk(chunk: Uint8Array): Promise<{ text: string; partial: string; isFinal: boolean }> {
    await this.loadModel();
    const rec = this.getStreamRec();
    const buf = Buffer.from(chunk);
    const isFinal = rec.acceptWaveform(buf, buf.length);
    if (isFinal) {
      const t = (rec.result() as unknown as { text: string }).text || "";
      return { text: t.trim(), partial: "", isFinal: true };
    } else {
      const p = (rec.partialResult() as unknown as { partial: string }).partial || "";
      return { text: "", partial: p.trim(), isFinal: false };
    }
  }

  resetStream(): void {
    if (this.streamRec) {
      try { this.streamRec.free(); } catch {}
      this.streamRec = null;
    }
  }

  async transcribe(audio: AudioBuffer): Promise<Transcript> {
    await this.loadModel();
    // Para buffer completo (test 4s), usa recognizer efímero para no contaminar el stream
    const vosk = this.vosk as unknown as {
      Recognizer: new (opts: { model: unknown; sampleRate: number }) => {
        acceptWaveform: (data: Buffer, len: number) => boolean;
        result: () => { text: string };
        finalResult: () => { text: string };
        free: () => void;
      };
    };
    const rec = new vosk.Recognizer({ model: this.model!, sampleRate: 16000 });
    const buf = Buffer.from(audio);
    rec.acceptWaveform(buf, buf.length);
    let res: { text: string };
    try { res = rec.finalResult(); } catch { res = rec.result(); }
    rec.free();
    const raw = (res.text || "").trim();
    const text = raw || this.fallbackDecode(audio);
    return {
      text: this.contextualCorrection(text),
      language: this.detectLanguage(text),
      confidence: text ? 0.88 : 0.2,
      duration: audio.length / 32000,
    };
  }

  async transcribeText(text: string): Promise<Transcript> {
    return {
      text: this.contextualCorrection(text),
      language: this.detectLanguage(text),
      confidence: 0.95,
      duration: text.length * 0.06,
    };
  }

  private fallbackDecode(audio: AudioBuffer): string {
    try { return new TextDecoder().decode(audio).trim(); } catch { return ""; }
  }

  private contextualCorrection(text: string): string {
    let out = text;
    out = out.replace(/\bi\s+v\s+i\b/gi, "EV");
    out = out.replace(/\be\s+uve\b/gi, "EV");
    out = out.replace(/\bEvi\b/gi, "EV");
    // Vosk pequeño confunde "React" con "reían/reian/rían" (fonética similar en es)
    out = out.replace(/\bre[ií]an\b/gi, "React");
    out = out.replace(/\brian\b/gi, "React");
    out = out.replace(/\brean\b/gi, "React");
    if (/\bGit\b$/i.test(out) && /\b(abre|open)\b/i.test(out)) out = out.replace(/\bGit\b$/i, "GitHub");
    return out;
  }

  private detectLanguage(text: string): string {
    const lower = text.toLowerCase();
    if (/(hola|gracias|qué|cómo|cuál|abrir|busca)/i.test(lower)) return "es";
    if (/(hello|search|open|what|how)/i.test(lower)) return "en";
    return "es";
  }

  free(): void {
    try { (this.model as unknown as { free?: () => void })?.free?.(); } catch {}
    this.model = null;
  }
}
