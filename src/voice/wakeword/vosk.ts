import type { WakeWordDetector, WakeWordResult } from "./types.js";
import { loadVoskModel, voskModelPath } from "../voskLoader.js";
import { fold } from "../transcript.js";

/** How the Spanish Vosk model writes "EV" after a greeting. Its everyday words ("vi", "di") are handled by mergeTranscripts. */
const GREETED_NAMES = ["ev", "ivi", "ivy", "ibi", "eve", "evi", "heidi", "heydi", "y ve", "y vi", "y bi", "e uve", "i v i"];
const GREETINGS = ["oye", "hola", "hey", "ey", "ok", "bueno"];
/** Names that are not Spanish words: they count anywhere in the sentence. */
const CLEAR_NAMES = ["ev", "ivi", "ivy", "ibi"];
/** These also appear in normal speech ("ayer vi a Heidi"), so they count only at the start. */
const LOOSE_NAMES = ["heidi", "heydi", "i v i", "e uve", "e v", "evi", "eve", "despierta"];

const alternatives = (names: string[]) => [...names].sort((a, b) => b.length - a.length).map((n) => n.replace(/\s+/g, "\\s+")).join("|");
const GREETED = new RegExp(`\\b(?:${GREETINGS.join("|")})[\\s,]+(?:${alternatives(GREETED_NAMES)})\\b`);
const CLEAR_ANYWHERE = new RegExp(`\\b(?:${CLEAR_NAMES.join("|")})\\b`);
const CLEAR_AT_START = new RegExp(`^(?:${CLEAR_NAMES.join("|")})\\b`);
const LOOSE_AT_START = new RegExp(`^(?:${alternatives(LOOSE_NAMES)})\\b`);

/**
 * Wake word over Vosk transcripts — 100% local (§18). Shares the model with the speech recognizer.
 *
 * Sensitivity: from 0.5 the name alone activates EV anywhere in the sentence; from 0.3 only at the
 * start; below 0.3 a greeting is required ("oye EV"). Configured phrases always count.
 */
export class VoskWakeWordDetector implements WakeWordDetector {
  readonly name = "vosk-wakeword";

  constructor(
    private phrases: string[] = ["EV", "Hola EV", "Hey EV"],
    private sensitivity = 0.5,
    private readonly modelPath = voskModelPath(),
  ) {}

  configure(phrases: string[], sensitivity: number): void {
    this.phrases = phrases;
    this.sensitivity = Math.max(0, Math.min(1, sensitivity));
  }

  getPhrases(): string[] { return [...this.phrases]; }
  getSensitivity(): number { return this.sensitivity; }

  async detect(input: string | Uint8Array): Promise<WakeWordResult> {
    if (typeof input === "string") return this.detectText(input);
    const text = await this.transcribe(Buffer.from(input));
    return text ? this.detectText(text) : { detected: false, confidence: 0 };
  }

  /** Full recognition, not a limited grammar: a grammar turned any noise into "ev". */
  private async transcribe(audio: Buffer): Promise<string> {
    if (rms(audio) < 300) return "";
    const { vosk, model } = await loadVoskModel(this.modelPath);
    const recognizer = new vosk.Recognizer({ model, sampleRate: 16000 });
    try {
      recognizer.acceptWaveform(audio, audio.length);
      return recognizer.finalResult().text?.trim() ?? "";
    } finally {
      recognizer.free();
    }
  }

  private detectText(input: string): WakeWordResult {
    const text = fold(input).replace(/[¿¡]/g, "").trim();
    const found = (match: RegExpExecArray | null, confidence: number): WakeWordResult | null =>
      match ? { detected: true, phrase: match[0], confidence } : null;

    const phrase = [...this.phrases]
      .sort((a, b) => b.length - a.length)
      .find((p) => !CLEAR_NAMES.includes(fold(p)) && new RegExp(`\\b${escapeRegExp(fold(p))}\\b`).test(text));
    if (phrase) return { detected: true, phrase, confidence: 0.92 };

    return (
      found(GREETED.exec(text), 0.9) ??
      (this.sensitivity >= 0.3 ? found(CLEAR_AT_START.exec(text) ?? LOOSE_AT_START.exec(text), 0.85) : null) ??
      (this.sensitivity >= 0.5 ? found(CLEAR_ANYWHERE.exec(text), 0.8) : null) ??
      { detected: false, confidence: 0 }
    );
  }
}

function rms(pcm: Buffer): number {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) sum += pcm.readInt16LE(i * 2) ** 2;
  return Math.sqrt(sum / samples);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
