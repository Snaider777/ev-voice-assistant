import type { PermissionProfile } from "../permissions/types.js";

export interface UserPreferences {
  language: string; // e.g. "es", "en"
  responseStyle: string; // "concise" | "detailed"
  voice: string;
  speechRate: number;
  preferredBrowser: string;
  confirmationMode: string;
}

export interface UserProfile {
  id: string; // e.g. "alex"
  displayName: string; // "Alex" (UI and database)
  spokenName: string; // "Álex" (TTS only, §17)
  language: string;
  preferences: UserPreferences;
  memoryNamespace: string; // e.g. "alex"
  permissions: PermissionProfile;
  /** Extra spellings the speech recognizer may produce for this name (plain words or regular expressions). */
  aliases?: string[];
  /** Private context about this user for the LLM system prompt. Lives in config/local.json, never in git. */
  persona?: string;
  /** Follow-up question used when this user greets EV. */
  greetingFollowUp?: string;
}

export interface UserSession {
  userId: string;
  startedAt: Date;
  lastActivityAt: Date;
  contextId: string;
}
