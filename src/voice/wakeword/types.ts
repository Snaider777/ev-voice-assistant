export interface WakeWordResult {
  detected: boolean;
  phrase?: string; // e.g. "Hola EV"
  confidence: number; // 0..1
  // raw audio snippet not stored per privacy §18
}

export interface WakeWordDetector {
  readonly name: string;
  /** Configure phrases and sensitivity (0..1) */
  configure(phrases: string[], sensitivity: number): void;
  /** Detect wake word in a text snippet or audio placeholder.
   *  For FASE 2, supports text-based detection for testing without real mic.
   */
  detect(input: string | Uint8Array): Promise<WakeWordResult>;
  getPhrases(): string[];
  getSensitivity(): number;
}
