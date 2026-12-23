import { fold, startsLikeOrder } from "./transcript.js";

export const MAX_CALLS = 30;
const MAX_WORDS = 5;
/** Alone they are normal speech, so they cannot become the name of EV. */
const COMMON = new Set("oye hola hey ey ok bueno si no que y a de la el un una ya vi di ve gracias adios soy es ahi hay ay".split(" "));
/** With a greeting before, "oye vi" is what is heard when someone calls EV. */
const GREETED_COMMON = /^(?:oye|hola|hey|ey) (?:y )?(?:vi|di|ve|ahi|hay|ay)(?: (?:vi|di|ve|ahi|hay|ay|y|a))*$/;

const plain = (text: string) =>
  fold(text)
    .replace(/[^a-z0-9ñ\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * How the recognizer writes "Oye EV" with the voices of this house, learned in the voice test. Each one counts only
 * alone or before an order, because it may also be everyday words ("oye vi que llegaste tarde").
 */
export class LearnedCalls {
  private calls: string[];

  constructor(calls: readonly string[] = [], private readonly save: (calls: string[]) => void = () => {}) {
    this.calls = calls.map(plain).filter(isPossibleCall);
  }

  list(): string[] {
    return [...this.calls];
  }

  /** At least one of these could be a way of calling EV. */
  canLearn(texts: readonly string[]): boolean {
    return texts.some((t) => isPossibleCall(plain(t)));
  }

  /** Returns how many were new. Throws when they could not be saved, and then nothing changes. */
  add(texts: readonly string[]): number {
    const fresh = [...new Set(texts.map(plain))].filter((t) => isPossibleCall(t) && !this.calls.includes(t));
    if (fresh.length === 0) return 0;
    const next = [...this.calls, ...fresh].slice(-MAX_CALLS);
    this.save(next);
    this.calls = next;
    return fresh.length;
  }

  clear(): void {
    this.save([]);
    this.calls = [];
  }

  /** "oye alivia abre Spotify" → "abre Spotify", "oye alivia" → "". Null when it does not start by calling EV. */
  after(text: string): string | null {
    const words = text.trim().split(/\s+/);
    for (let n = Math.min(MAX_WORDS, words.length); n > 0; n--) {
      if (!this.calls.includes(plain(words.slice(0, n).join(" ")))) continue;
      const rest = words.slice(n).join(" ").replace(/^[\s,.:;¿¡!?-]+/, "");
      if (!rest || startsLikeOrder(rest)) return rest;
    }
    return null;
  }
}

function isPossibleCall(call: string): boolean {
  const words = call.split(" ").filter(Boolean);
  if (words.length > MAX_WORDS || call.length < 3 || call.length > 60) return false;
  return words.some((w) => !COMMON.has(w)) || GREETED_COMMON.test(call);
}
