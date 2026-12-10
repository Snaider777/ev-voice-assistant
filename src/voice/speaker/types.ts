export interface SpeakerIdentificationResult {
  userId: string | null; // null if unknown
  confidence: number; // 0..1
}

export interface SpeakerIdentificationService {
  readonly name: string;
  /** Enroll a user with voice sample (mock stores label) */
  enroll(userId: string, audio: Uint8Array): Promise<void>;
  /** Identify speaker from audio */
  identify(audio: Uint8Array): Promise<SpeakerIdentificationResult>;
  /** Text-based helper for FASE 2 tests */
  identifyText?(hint: string): Promise<SpeakerIdentificationResult>;
}
