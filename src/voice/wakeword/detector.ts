import type { WakeWordDetector, WakeWordResult } from "./types.js";

/**
 * Mock / heuristic wake-word detector (§18).
 * Real engine: openWakeWord, Porcupine, etc. — local, low-power (§18).
 * Privacy: never stores raw audio; detection local (§18).
 *
 * "EV" is short and prone to false positives — sensitivity + phrase confirmation (§18).
 */
export class MockWakeWordDetector implements WakeWordDetector {
  readonly name = "mock-wakeword";
  private phrases: string[];
  private sensitivity: number;

  constructor(phrases: string[] = ["EV", "Hola EV", "Hey EV"], sensitivity = 0.5) {
    this.phrases = phrases;
    this.sensitivity = sensitivity;
  }

  configure(phrases: string[], sensitivity: number): void {
    this.phrases = phrases;
    this.sensitivity = Math.max(0, Math.min(1, sensitivity));
  }

  getPhrases(): string[] {
    return [...this.phrases];
  }

  getSensitivity(): number {
    return this.sensitivity;
  }

  async detect(input: string | Uint8Array): Promise<WakeWordResult> {
    const text = typeof input === "string" ? input : new TextDecoder().decode(input);

    const normalized = text.trim().toLowerCase();

    // Sort phrases by length desc to prefer "Hola EV" over "EV"
    const sorted = [...this.phrases].sort((a, b) => b.length - a.length);

    for (const phrase of sorted) {
      const pNorm = phrase.toLowerCase();
      // Exact or contains with word boundaries
      // For "EV", require word boundary to reduce false positives
      const isShort = pNorm === "ev";
      let matched = false;

      if (isShort) {
        // "EV" must appear as standalone word, case-insensitive
        const re = /\bev\b/i;
        matched = re.test(text);
        // If sensitivity low (<0.5), require phrase to be at start or with "Hola"/"Hey"
        if (matched && this.sensitivity < 0.5) {
          // stricter: only trigger if phrase appears near start
          const idx = normalized.indexOf("ev");
          if (idx > 10) matched = false;
        }
      } else {
        // Longer phrases: substring match is ok
        matched = normalized.includes(pNorm);
      }

      if (matched) {
        // Confidence heuristic: longer phrase = higher confidence, sensitivity scales
        const baseConfidence = isShort ? 0.6 : 0.9;
        const confidence = Math.min(1, baseConfidence + this.sensitivity * 0.2);
        // If sensitivity is very low, require longer phrase to count as detected
        if (this.sensitivity < 0.3 && isShort) {
          return { detected: false, confidence: 0.3 };
        }
        return { detected: true, phrase, confidence };
      }
    }

    return { detected: false, confidence: 0 };
  }
}
