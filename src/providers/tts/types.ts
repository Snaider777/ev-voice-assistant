/**
 * TTS abstraction §20
 * Real providers: Piper, Kokoro, Edge TTS, Microsoft voices
 */
export interface TTSOptions {
  voice?: string;
  speed?: number; // rate 0.25..4
  pitch?: number; // 0.5..2
  volume?: number; // 0..1
  language?: string;
}

export interface SynthesisResult {
  audio: Uint8Array; // PCM or placeholder
  text: string; // text that was spoken (after pronunciation)
  duration: number; // seconds
  voice: string;
  /** True when the provider already sent it to the speakers. */
  played?: boolean;
  /** True when stop() cut it, before or during playback. */
  cancelled?: boolean;
}

export interface TextToSpeechProvider {
  readonly name: string;
  synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult>;
  /** Stream not required for FASE 2 but interface ready (§20) */
  synthesizeStream?(text: string, options?: TTSOptions): AsyncIterable<Uint8Array>;
  /** Cancels synthesis and playback. Resolves when the audio has really ended. */
  stop?(): Promise<void>;
}
