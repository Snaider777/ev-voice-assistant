import type { TextToSpeechProvider, TTSOptions, SynthesisResult } from "./types.js";

export class MockTTSProvider implements TextToSpeechProvider {
  readonly name = "mock";
  private speaking = false;
  private lastText: string | null = null;

  async synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult> {
    this.speaking = true;
    this.lastText = text;
    // Simulate short async synthesis
    await new Promise((r) => setTimeout(r, 5));
    // Mock audio: encode text length as bytes
    const audio = new TextEncoder().encode(`MOCK_AUDIO:${text}:${options?.voice ?? "default"}`);
    const duration = Math.max(0.2, text.length * 0.05); // 50ms per char
    this.speaking = false;
    return {
      audio,
      text,
      duration,
      voice: options?.voice ?? "default",
    };
  }

  async stop(): Promise<void> {
    this.speaking = false;
  }

  isSpeaking(): boolean {
    return this.speaking;
  }

  getLastText(): string | null {
    return this.lastText;
  }
}
