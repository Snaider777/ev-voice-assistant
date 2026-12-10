import type { AudioBuffer } from "../../voice/types.js";

/**
 * STT abstraction §19
 */
export interface Transcript {
  text: string;
  language: string; // e.g. "es", "en"
  confidence: number; // 0..1
  duration: number; // ms or seconds
}

export interface SpeechRecognitionProvider {
  readonly name: string;
  transcribe(audio: AudioBuffer): Promise<Transcript>;
  /** Optional: transcribe from pre-text for testing without real audio */
  transcribeText?(text: string): Promise<Transcript>;
}
