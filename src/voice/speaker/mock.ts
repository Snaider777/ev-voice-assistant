import type { SpeakerIdentificationService, SpeakerIdentificationResult } from "./types.js";

/**
 * Mock speaker identification §9 / §6.
 * Never infallible — low confidence → ask clarification.
 */
export class MockSpeakerIdentificationService implements SpeakerIdentificationService {
  readonly name = "mock-speaker";
  private enrolled = new Set<string>();
  private hintMap = new Map<string, { userId: string; confidence: number }>();

  async enroll(userId: string, _audio: Uint8Array): Promise<void> {
    this.enrolled.add(userId);
  }

  /** Test helper: when STT text contains hint substring, return mapped user */
  setHint(textContains: string, userId: string, confidence = 0.9): void {
    this.hintMap.set(textContains.toLowerCase(), { userId, confidence });
  }

  async identify(audio: Uint8Array): Promise<SpeakerIdentificationResult> {
    const asText = new TextDecoder().decode(audio).toLowerCase().trim();
    return this.identifyText(asText);
  }

  async identifyText(hint: string): Promise<SpeakerIdentificationResult> {
    const lower = hint.toLowerCase();
    for (const [key, val] of this.hintMap.entries()) {
      if (lower.includes(key)) return { userId: val.userId, confidence: val.confidence };
    }
    // If enrolled users exist but no hint matched → low confidence unknown
    if (this.enrolled.size > 0) {
      return { userId: null, confidence: 0.2 };
    }
    return { userId: null, confidence: 0 };
  }
}
