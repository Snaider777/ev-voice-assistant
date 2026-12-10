import fs from "node:fs";
import path from "node:path";
import type { SpeakerIdentificationService, SpeakerIdentificationResult } from "./types.js";

export interface PersistentSpeakerOptions {
  basePath?: string; // e.g. ./data/speaker
}

/**
 * Persistent SpeakerIdentificationService (FASE 9).
 * Local-only, enrollments stored as JSON per user (§6, §9).
 * Real local speaker recognition would use embeddings (e.g. Resemblyzer, WavLM);
 * here we persist hint maps and enrolled flags, keeping local guarantee.
 * Never treated as infallible — low confidence → ask clarification.
 */
export class PersistentSpeakerService implements SpeakerIdentificationService {
  readonly name = "persistent-speaker";
  private basePath: string;
  private enrolled = new Set<string>();
  private hintMap = new Map<string, { userId: string; confidence: number }>();

  constructor(opts: PersistentSpeakerOptions = {}) {
    this.basePath = opts.basePath ?? "./data/speaker";
    this.loadSync();
  }

  private enrollFile(userId: string): string {
    return path.join(this.basePath, `${userId}.json`);
  }

  private loadSync(): void {
    if (!fs.existsSync(this.basePath)) return;
    const files = fs.readdirSync(this.basePath).filter((f) => f.endsWith(".json"));
    for (const file of files) {
      const userId = path.basename(file, ".json");
      this.enrolled.add(userId);
      try {
        const raw = fs.readFileSync(path.join(this.basePath, file), "utf-8");
        const data = JSON.parse(raw) as { hints?: Array<{ text: string; confidence: number }> };
        for (const h of data.hints ?? []) {
          this.hintMap.set(h.text.toLowerCase(), { userId, confidence: h.confidence });
        }
      } catch {
        // ignore corrupt
      }
    }
  }

  private persist(userId: string): void {
    fs.mkdirSync(this.basePath, { recursive: true });
    const hints = [...this.hintMap.entries()]
      .filter(([, v]) => v.userId === userId)
      .map(([text, v]) => ({ text, confidence: v.confidence }));
    fs.writeFileSync(this.enrollFile(userId), JSON.stringify({ userId, hints, enrolledAt: new Date().toISOString() }, null, 2));
  }

  async enroll(userId: string, _audio: Uint8Array): Promise<void> {
    this.enrolled.add(userId);
    this.persist(userId);
  }

  setHint(textContains: string, userId: string, confidence = 0.9): void {
    this.hintMap.set(textContains.toLowerCase(), { userId, confidence });
    if (this.enrolled.has(userId)) this.persist(userId);
  }

  isEnrolled(userId: string): boolean {
    return this.enrolled.has(userId);
  }

  enrolledCount(): number {
    return this.enrolled.size;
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
    if (this.enrolled.size > 0) {
      return { userId: null, confidence: 0.2 };
    }
    return { userId: null, confidence: 0 };
  }

  getEnrolled(): string[] {
    return [...this.enrolled];
  }

  clear(): void {
    this.enrolled.clear();
    this.hintMap.clear();
    if (fs.existsSync(this.basePath)) {
      for (const f of fs.readdirSync(this.basePath)) {
        if (f.endsWith(".json")) fs.unlinkSync(path.join(this.basePath, f));
      }
    }
  }
}
