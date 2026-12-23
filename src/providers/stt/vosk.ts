import type { SpeechRecognitionProvider, Transcript } from "./types.js";
import type { AudioBuffer } from "../../voice/types.js";
import path from "node:path";
import { loadVoskModel, voskModelPath } from "../../voice/voskLoader.js";

/**
 * Vosk STT — 100% local, sin registro (§19). Cada transcribe() usa un reconocedor nuevo;
 * el modelo se carga una sola vez y se comparte con el micrófono (ver voskLoader.ts).
 */
export class VoskSTTProvider implements SpeechRecognitionProvider {
  readonly name = "vosk";
  private readonly modelPath: string;

  constructor(modelPath: string = voskModelPath()) {
    this.modelPath = path.resolve(modelPath);
  }

  async transcribe(audio: AudioBuffer): Promise<Transcript> {
    const { vosk, model } = await loadVoskModel(this.modelPath);
    const recognizer = new vosk.Recognizer({ model, sampleRate: 16000 });
    let raw: string;
    try {
      const buf = Buffer.from(audio);
      recognizer.acceptWaveform(buf, buf.length);
      raw = (recognizer.finalResult().text ?? "").trim();
    } finally {
      recognizer.free();
    }
    const text = this.contextualCorrection(raw);
    return { text, language: this.detectLanguage(text), confidence: text ? 0.88 : 0, duration: audio.length / 32000 };
  }

  async transcribeText(text: string): Promise<Transcript> {
    return {
      text: this.contextualCorrection(text),
      language: this.detectLanguage(text),
      confidence: 0.95,
      duration: text.length * 0.06,
    };
  }

  private contextualCorrection(text: string): string {
    let out = text;
    out = out.replace(/\bi\s+v\s+i\b/gi, "EV");
    out = out.replace(/\be\s+uve\b/gi, "EV");
    out = out.replace(/\bEvi\b/gi, "EV");
    out = out.replace(/\b(abre|open)\s+git$/i, "$1 GitHub");
    return out;
  }

  private detectLanguage(text: string): string {
    const lower = text.toLowerCase();
    if (/(hola|gracias|qué|cómo|cuál|abrir|busca)/i.test(lower)) return "es";
    if (/(hello|search|open|what|how)/i.test(lower)) return "en";
    return "es";
  }
}
