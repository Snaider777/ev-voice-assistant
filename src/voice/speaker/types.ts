export interface SpeakerIdentificationResult {
  userId: string | null; // null if unknown
  confidence: number; // 0..1
}

/**
 * Speaker recognition (§6, phase 9). No engine is included yet: EV runs without this service and says that it
 * cannot recognize voices. A real one must compare voice embeddings; never answer from the words said.
 */
export interface SpeakerIdentificationService {
  readonly name: string;
  /** Stores the voice of a user. Rejects when the sample is not usable. */
  enroll(userId: string, audio: Uint8Array): Promise<void>;
  /** Identify speaker from audio */
  identify(audio: Uint8Array): Promise<SpeakerIdentificationResult>;
  /** Text-based helper for FASE 2 tests */
  identifyText?(hint: string): Promise<SpeakerIdentificationResult>;
}
