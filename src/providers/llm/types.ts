export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  toolName?: string;
  /** Calls requested by an assistant turn; each one is answered by a `tool` message with the same id. */
  toolCalls?: ToolCall[];
}

export interface ChatRequest {
  messages: ChatMessage[];
  userId?: string;
  temperature?: number;
  maxTokens?: number;
  /** Tools the model may request. It never runs them: the assistant checks permissions first (§21). */
  tools?: ToolSpec[];
  /** Cancels the request ("EV, cancela"). */
  signal?: AbortSignal;
  /** Overrides the provider's default time limit. */
  timeoutMs?: number;
  /** Receives text as it is generated. The full text is still returned in `content`. */
  onToken?: (delta: string) => void;
}

/** Provider-neutral description of a tool. `parameters` is a JSON Schema object. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type LLMErrorCode = "TIMEOUT" | "ABORTED" | "UNREACHABLE" | "AUTH" | "RATE_LIMIT" | "MODEL_NOT_FOUND" | "BAD_RESPONSE";

export class LLMError extends Error {
  constructor(readonly code: LLMErrorCode, message: string) {
    super(message);
    this.name = "LLMError";
  }
}

export interface ChatResponse {
  content: string;
  toolCalls?: ToolCall[];
  usage?: { promptTokens: number; completionTokens: number };
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface LLMProvider {
  readonly name: string;
  chat(request: ChatRequest): Promise<ChatResponse>;
  stream?(request: ChatRequest): AsyncIterable<string>;
}
