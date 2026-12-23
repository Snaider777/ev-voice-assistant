import type { TextToSpeechProvider, TTSOptions } from "../providers/tts/types.js";
import type { PronunciationDictionary } from "../core/users/pronunciation.js";
import type { Logger } from "../logging/index.js";
import type { EchoGuard } from "./echoGuard.js";

const MAX_SPOKEN_CHARS = 600;
const REST_ON_SCREEN = " El resto lo tienes en pantalla.";

/** Leaves only what makes sense aloud: no Markdown marks and no full addresses. */
export function cleanForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)\s]+\)/g, "$1")
    .replace(/https?:\/\/(?:www\.)?([^\s/)]+)[^\s)]*/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*•]\s+|>\s?)/gm, "")
    .replace(/[*`]{1,3}(?=\S)|(?<=\S)[*`]{1,3}/g, "")
    // Underscores inside a word are part of a name such as snake_case
    .replace(/(?<![\p{L}\p{N}])_{1,3}(?=\S)|(?<=\S)_{1,3}(?![\p{L}\p{N}])/gu, "")
    .replace(/\s*\n+\s*/g, (gap, offset: number, all: string) => (/[.:;,!?…]\s*$/.test(all.slice(0, offset)) ? " " : ". "))
    .replace(/\s+/g, " ")
    .trim();
}

/** Long answers are cut at the end of a sentence (§20). */
export function shortenForSpeech(text: string, max = MAX_SPOKEN_CHARS): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! "));
  const cut = sentence > max / 3 ? sentence + 1 : Math.max(head.lastIndexOf(" "), Math.floor(max / 2));
  return `${head.slice(0, cut).trim().replace(/[,;:]$/, "").replace(/([^.!?…])$/, "$1.")}${REST_ON_SCREEN}`;
}

export interface SpeechOutputOptions {
  provider: TextToSpeechProvider;
  /** Tried once when the main provider fails. */
  fallback?: TextToSpeechProvider;
  pronunciation: PronunciationDictionary;
  /** Voice settings of the user who hears the answer (§9, §20). */
  voiceFor: (userId: string | null) => TTSOptions;
  echoGuard?: EchoGuard;
  logger: Logger;
  /** Called when speech starts, with what the screen shows, and when it ends. */
  onStart?: (text: string) => void;
  onEnd?: (interrupted: boolean) => void;
}

export interface SpeakRequest {
  text: string;
  /** Shown while speaking. Defaults to `text`. */
  display?: string;
  userId?: string | null;
}

/** Speaks one answer after another. stop() silences the current one and drops the rest. */
export class SpeechOutput {
  private tail: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private speaking = false;

  constructor(private readonly opts: SpeechOutputOptions) {}

  isSpeaking(): boolean {
    return this.speaking;
  }

  /** Resolves when the audio has ended: true if it was heard in full. */
  speak(request: SpeakRequest): Promise<boolean> {
    const generation = this.generation;
    const result = this.tail.then(() => (generation === this.generation ? this.say(request, generation) : false));
    this.tail = result.catch(() => {});
    return result;
  }

  async stop(): Promise<void> {
    this.generation++;
    if (!this.speaking) return;
    await Promise.all([this.opts.provider.stop?.(), this.opts.fallback?.stop?.()]);
  }

  private async say(request: SpeakRequest, generation: number): Promise<boolean> {
    const text = this.opts.pronunciation.applyToText(shortenForSpeech(cleanForSpeech(request.text)));
    if (!/[\p{L}\p{N}]/u.test(text)) return true;
    const options = this.opts.voiceFor(request.userId ?? null);
    const stopped = () => generation !== this.generation;
    this.speaking = true;
    this.opts.echoGuard?.begin(text);
    this.opts.onStart?.(request.display ?? request.text);
    try {
      for (const provider of [this.opts.provider, this.opts.fallback]) {
        if (!provider || stopped()) continue;
        try {
          const result = await provider.synthesize(text, options);
          return !result.cancelled && !stopped();
        } catch (e) {
          if (stopped()) return false;
          this.opts.logger.warn("TTS failed", { provider: provider.name, error: (e as Error).message });
        }
      }
      return false;
    } finally {
      this.speaking = false;
      this.opts.echoGuard?.end();
      this.opts.onEnd?.(stopped());
    }
  }
}
