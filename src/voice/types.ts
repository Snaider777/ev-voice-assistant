/**
 * Voice states §18 + §52
 * Visual indicator: listening, processing, speaking, idle (§18)
 */
export const VoiceStateValues = ["idle", "listening", "processing", "speaking", "executing", "paused"] as const;
export type VoiceState = (typeof VoiceStateValues)[number];

export interface VoiceStatus {
  state: VoiceState;
  activeUserId: string | null;
  isSpeaking: boolean;
  isListening: boolean;
}

export type AudioBuffer = Uint8Array; // mock-friendly; real impl would be Float32Array/Buffer
