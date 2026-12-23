import type { VoskRecognizer } from "./voskLoader.js";
import { UtteranceBuffer } from "./utteranceBuffer.js";

export interface VoiceLoopOptions {
  recognizer: VoskRecognizer;
  /** A finished sentence with its audio. `overlapped`: EV was speaking during part of it. */
  onUtterance: (text: string, audio: Buffer | undefined, overlapped: boolean) => void;
  /** Text recognized so far. Used to stop EV's voice without waiting for silence. */
  onPartial?: (text: string) => void;
  isSpeaking: () => boolean;
  /** Prefers the partial text when only it kept the wake word. */
  hasWakeWord: (text: string) => boolean;
  /** Audio without new words that ends a sentence. */
  silenceMs?: number;
  /** Ends the sentence when the microphone stops sending audio. */
  stalledMs?: number;
}

/** 16 kHz, 16 bit, mono. */
const BYTES_PER_MS = 32;

/** Turns microphone audio into sentences. Audio stays in memory only (§18). */
export class VoiceLoop {
  private readonly utterance = new UtteranceBuffer();
  private readonly silenceMs: number;
  private readonly stalledMs: number;
  private lastPartial = "";
  /** Measured in audio, not with the clock: on a busy PC the audio arrives late and the clock would cut the sentence. */
  private quietMs = 0;
  private overlapped = false;
  private stalledTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(private readonly opts: VoiceLoopOptions) {
    this.silenceMs = opts.silenceMs ?? 500;
    this.stalledMs = opts.stalledMs ?? 5000;
  }

  handleAudio(chunk: Uint8Array): void {
    if (this.closed || chunk.length === 0) return;
    const buf = Buffer.from(chunk);
    this.utterance.push(buf);
    const { recognizer } = this.opts;
    const speaking = this.opts.isSpeaking();
    if (recognizer.acceptWaveform(buf, buf.length)) {
      this.overlapped ||= speaking;
      this.finish(recognizer.result().text);
      return;
    }
    const partial = recognizer.partialResult().partial?.trim() ?? "";
    if (!partial && !this.lastPartial) return;
    this.utterance.begin();
    this.overlapped ||= speaking;
    if (partial && partial !== this.lastPartial) {
      this.lastPartial = partial;
      this.quietMs = 0;
      this.opts.onPartial?.(partial);
    } else if (!speaking) {
      this.quietMs += buf.length / BYTES_PER_MS;
    }
    this.clearTimer();
    // While EV speaks there is no silence to measure: Vosk decides where the sentence ends
    if (this.lastPartial.length < 3 || speaking) return;
    if (this.quietMs >= this.silenceMs) this.finishBySilence();
    else this.stalledTimer = setTimeout(() => this.finishBySilence(), this.stalledMs);
  }

  /** Forgets what was heard so far, for example when EV starts or stops speaking. */
  reset(): void {
    this.forget();
    this.utterance.reset();
    if (!this.closed) this.opts.recognizer.reset();
  }

  close(): void {
    if (this.closed) return;
    this.reset();
    this.closed = true;
    this.opts.recognizer.free();
  }

  private finishBySilence(): void {
    if (this.closed) return;
    const partial = this.lastPartial;
    const final = this.opts.recognizer.finalResult().text?.trim() ?? "";
    this.opts.recognizer.reset();
    this.finish(final && (this.opts.hasWakeWord(final) || !this.opts.hasWakeWord(partial)) ? final : partial);
  }

  private finish(text: string | undefined): void {
    const { overlapped } = this;
    this.forget();
    const audio = this.utterance.isActive() ? this.utterance.take() : undefined;
    const sentence = text?.trim() ?? "";
    if (sentence) this.opts.onUtterance(sentence, audio, overlapped);
  }

  private forget(): void {
    this.clearTimer();
    this.lastPartial = "";
    this.quietMs = 0;
    this.overlapped = false;
  }

  private clearTimer(): void {
    if (this.stalledTimer) clearTimeout(this.stalledTimer);
    this.stalledTimer = null;
  }
}
