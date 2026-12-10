import type { SpeechRecognitionProvider, Transcript } from "./types.js";
import type { AudioBuffer } from "../../voice/types.js";

/**
 * Mock STT — no paid API, deterministic for tests §55.
 * Decodes audio as UTF-8 text if possible (for pipeline tests).
 * Also supports transcribeText shortcut.
 */
export class MockSTTProvider implements SpeechRecognitionProvider {
  readonly name = "mock";
  private map = new Map<string, string>();
  private defaultLanguage = "es";

  setMapping(audioKey: string, transcript: string): void {
    this.map.set(audioKey, transcript);
  }

  async transcribe(audio: AudioBuffer): Promise<Transcript> {
    // Try to interpret audio bytes as utf8 string (test helper)
    let asText: string | null = null;
    try {
      asText = new TextDecoder().decode(audio).trim();
    } catch {
      asText = null;
    }

    if (asText && this.map.has(asText)) {
      return this.makeTranscript(this.map.get(asText)!, asText);
    }

    if (asText && asText.length > 0 && asText.length < 500) {
      // If looks like plain text, return it with contextual correction
      const corrected = this.contextualCorrection(asText);
      return this.makeTranscript(corrected, asText);
    }

    // Fallback: unknown audio
    return {
      text: "",
      language: this.defaultLanguage,
      confidence: 0.0,
      duration: audio.length / 16000, // approximate
    };
  }

  async transcribeText(text: string): Promise<Transcript> {
    const corrected = this.contextualCorrection(text);
    return this.makeTranscript(corrected, text);
  }

  private makeTranscript(text: string, _raw: string): Transcript {
    const lang = this.detectLanguage(text);
    return {
      text,
      language: lang,
      confidence: 0.95,
      duration: text.length * 0.06, // rough ~60ms per char
    };
  }

  private detectLanguage(text: string): string {
    const lower = text.toLowerCase();
    // very naive heuristic for FASE 2
    if (/(hola|gracias|qué|cómo|cuál|abrir|busca)/i.test(lower)) return "es";
    if (/(hello|search|open|what|how)/i.test(lower)) return "en";
    return this.defaultLanguage;
  }

  /**
   * Contextual correction §19 — e.g. "Evi abre Git" → "EV abre GitHub"
   */
  private contextualCorrection(text: string): string {
    let out = text;
    // Common STT errors for "EV"
    out = out.replace(/\bEvi\b/gi, "EV");
    out = out.replace(/\bEvy\b/gi, "EV");
    out = out.replace(/\bEve\b/gi, "EV");
    // "Git" at end likely "GitHub" if context includes abre/open
    if (/\bGit\b$/i.test(out) && /\b(abre|open)\b/i.test(out)) {
      out = out.replace(/\bGit\b$/i, "GitHub");
    }
    return out;
  }
}
