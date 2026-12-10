export interface ConversationItem {
  id?: string;
  title: string;
  href?: string;
  dateGroup?: string;
}

export interface ExtractedMessage {
  role: "user" | "assistant" | "system";
  text: string;
  authorName?: string;
  timestamp?: string;
}

export interface ReadConversationResult {
  title?: string;
  messages: ExtractedMessage[];
  totalMessages: number;
  summary?: string;
}

export interface WebAIAdapter {
  readonly providerName: string;
  open(userId: string, options?: Record<string, unknown>): Promise<void>;
  newChat(userId: string): Promise<void>;
  searchConversations(userId: string, query: string): Promise<ConversationItem[]>;
  selectConversation(userId: string, identifierOrTitle: string): Promise<boolean>;
  readConversation(
    userId: string,
    options?: { maxMessages?: number; summaryOnly?: boolean; range?: { start: number; count: number } }
  ): Promise<ReadConversationResult>;
  writePrompt(userId: string, promptText: string): Promise<void>;
  sendPrompt(userId: string): Promise<void>;
  isSessionActive(userId: string): Promise<boolean>;
  injectFile?(
    userId: string,
    filePath: string,
    options?: { mode?: "attachment" | "paste"; instruction?: string }
  ): Promise<{ modeUsed: "attachment" | "paste"; fileName: string }>;
  setOption?(userId: string, key: string, value: unknown): Promise<boolean>;
  getAvailableOptions?(userId: string): Promise<Record<string, unknown>>;
}
