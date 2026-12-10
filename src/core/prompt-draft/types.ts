export type PromptSessionMode = "COMMAND" | "DRAFT" | "ADVISORY";

export type TargetAIProvider = "chatgpt" | "gemini" | "claude" | "antigravity" | "generic";

export interface PromptDraftSnapshot {
  text: string;
  timestamp: number;
  description: string;
}

export interface PromptDraftConfig {
  maxHistorySize?: number;
  continuationWindowMs?: number;
}
