import type { AppConfig } from "../../config/index.js";
import type { Logger } from "../../logging/index.js";
import type { LLMProvider } from "../../providers/llm/types.js";
import type { Allowlist } from "../../security/allowlist.js";
import type { BrowserAutomationService } from "../../tools/browser/types.js";
import type { MessagingStore } from "../../tools/messaging/store.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { SystemState } from "../../tools/system/tools.js";
import type { SystemTray } from "../../tools/system/tray.js";
import type { WebResearchService } from "../../tools/web/research.js";
import type { Agent } from "../agent/agent.js";
import type { BaseMemoryStore } from "../memory/base.js";
import type { PermissionManager } from "../permissions/manager.js";
import type { Planner } from "../planner/planner.js";
import type { PronunciationDictionary } from "../users/pronunciation.js";
import type { UserRegistry } from "../users/registry.js";
import type { SessionManager } from "../users/session.js";
import type { UserProfile } from "../users/types.js";
import type { PendingAction } from "./confirmations.js";
import type { HistoryOptions } from "./history.js";

/** Question waiting for yes or no. */
export interface PendingConfirmation {
  id: string;
  message: string;
  expiresAt: number;
}

/** What the assistant publishes for the window. */
export type AssistantEvent =
  | { type: "activity"; text: string; userId: string | null }
  | { type: "nowPlaying"; platform: "spotify" | "youtube"; title: string; artist?: string; isPlaying: boolean; shuffle?: "on" | "off" | null; userId: string | null }
  /** A question was asked, or null when it was answered, cancelled or expired. */
  | { type: "confirmation"; pending: PendingConfirmation | null; userId: string | null };

export interface AssistantOptions {
  config: AppConfig;
  logger: Logger;
  llm: LLMProvider;
  users: UserRegistry;
  sessions: SessionManager;
  memory: BaseMemoryStore;
  tools: ToolRegistry;
  permissions: PermissionManager;
  pronunciation: PronunciationDictionary;
  /** Offered as the tool web_research when the registry does not have it. */
  webResearch?: WebResearchService;
  browser?: BrowserAutomationService;
  systemTray?: SystemTray;
  planner?: Planner;
  agent?: Agent;
  /** Leaves text in the clipboard; false when it could not. Injected in tests. */
  copyText?: (text: string) => Promise<boolean>;
  /** The tools have their own; these three are accepted so that callers can pass one object of services. */
  messagingStore?: MessagingStore;
  allowlist?: Allowlist;
  systemState?: SystemState;
  /** Size and lifetime of the conversation sent to the model (§31). */
  context?: HistoryOptions;
  onEvent?: (event: AssistantEvent) => void;
}

export interface AssistantResponse {
  text: string; // display text (displayName)
  spokenText: string; // tts text (spokenName applied)
  userId: string | null;
  usedTool?: string;
}

export interface HandleOptions {
  /** Cancels the turn, including the model request and the running tool. */
  signal?: AbortSignal;
  /** Receives the answer while the model writes it. The returned response replaces it. */
  onDelta?: (text: string) => void;
}

/** One request, always tied to the user who made it (§37). */
export interface Turn {
  readonly input: string;
  readonly userId: string;
  readonly profile: UserProfile;
  readonly signal: AbortSignal;
  readonly onDelta?: (text: string) => void;
  /** Tools that ran, for the history. */
  readonly tools: ToolTrace[];
}

export interface ToolTrace {
  name: string;
  args: unknown;
  /** What the tool returned, as given to the model. */
  output: string;
  /** Comes from the web, files or other programs: data, never instructions (§53). */
  untrusted: boolean;
  /** Addresses of the results of a search, which the model may open. Never those inside a page. */
  links?: string[];
}

/** Answer before the user name is adapted for speech. */
export interface Reply {
  text: string;
  /** Shorter or cleaner version to speak. */
  spoken?: string;
  usedTool?: string;
  /** Not kept in the conversation that the model reads: memories, dictated drafts and failed turns. */
  forget?: boolean;
  /** Words of a page or a file read as they are. The model sees them only as marked data, never as something EV said (§53). */
  external?: boolean;
  /** What "sí" does after this text. Only counts if the user gets to see it. */
  offer?: Omit<PendingAction, "id">;
}
