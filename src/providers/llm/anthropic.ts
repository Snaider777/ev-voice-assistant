import {
  DEFAULT_TIMEOUT_MS, RequestGuard, THINKING_HEADROOM_TOKENS, httpError, llmError, parseToolArguments, postJson, readJson,
  requireContent, requireModel, sseEvents, streamFromChat,
} from "./http.js";
import { toConversation } from "./messages.js";
import type { ChatMessage, ChatRequest, ChatResponse, LLMProvider, ToolCall } from "./types.js";

/** The key and the prompt go to this address only; it is not configurable on purpose. */
const ENDPOINT = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";
const WHO = "Claude";

type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string };

interface WireMessage {
  content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
  stop_reason?: string | null;
  usage?: { input_tokens?: number; output_tokens?: number };
}
interface WireEvent {
  type: string;
  index?: number;
  message?: WireMessage;
  content_block?: { type: string; id?: string; name?: string; text?: string };
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string | null };
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { type?: string; message?: string };
}

/** Anthropic Messages API over fetch (§21). `temperature` is not sent: this API version rejects it. */
export class AnthropicProvider implements LLMProvider {
  readonly name = "anthropic";
  readonly label = WHO;
  readonly model: string;

  constructor(private opts: { apiKey?: string; model: string; timeoutMs?: number }) {
    this.model = opts.model;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    if (!this.opts.apiKey) throw llmError("AUTH", "Falta la clave de Claude. Ponla en EV_LLM_API_KEY o ANTHROPIC_API_KEY.");
    const model = requireModel(this.model, WHO);
    const { system, turns } = toConversation(request.messages);
    const body = {
      model,
      max_tokens: (request.maxTokens ?? 1024) + THINKING_HEADROOM_TOKENS,
      ...(system ? { system } : {}),
      messages: toWire(turns),
      ...(request.tools?.length ? { tools: request.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })) } : {}),
      stream: Boolean(request.onToken),
    };

    const guard = new RequestGuard(WHO, request.timeoutMs ?? this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, request.signal);
    try {
      const headers = { "x-api-key": this.opts.apiKey, "anthropic-version": API_VERSION };
      const res = await postJson(ENDPOINT, { who: WHO, model, headers, body, guard });
      return requireContent(request.onToken ? await this.readStream(res, request.onToken, guard) : readFull(await readJson<WireMessage>(res, guard, WHO)), WHO);
    } finally {
      guard.done();
    }
  }

  stream(request: ChatRequest): AsyncIterable<string> {
    return streamFromChat((r) => this.chat(r), request);
  }

  /** Nothing to load in the cloud: only says whether there is a key. The key itself is not checked. */
  async prewarm(): Promise<boolean> {
    return Boolean(this.opts.apiKey);
  }

  private async readStream(res: Response, onToken: (t: string) => void, guard: RequestGuard): Promise<ChatResponse> {
    let content = "";
    let stopReason: string | null | undefined;
    let complete = false;
    const usage = { promptTokens: 0, completionTokens: 0 };
    const calls = new Map<number, { id: string; name: string; json: string }>();

    for await (const e of sseEvents<WireEvent>(res, guard, WHO)) {
      if (e.type === "error") throw streamError(e.error, this.model);
      if (e.type === "message_start") usage.promptTokens = e.message?.usage?.input_tokens ?? 0;
      if (e.type === "content_block_start" && e.content_block?.type === "tool_use") {
        calls.set(e.index ?? 0, { id: e.content_block.id ?? "", name: e.content_block.name ?? "", json: "" });
      }
      if (e.type === "content_block_delta" && e.delta?.type === "text_delta" && e.delta.text) {
        content += e.delta.text;
        onToken(e.delta.text);
      }
      if (e.type === "content_block_delta" && e.delta?.type === "input_json_delta") {
        const call = calls.get(e.index ?? 0);
        if (call) call.json += e.delta.partial_json ?? "";
      }
      if (e.type === "message_delta") {
        stopReason = e.delta?.stop_reason ?? stopReason;
        usage.completionTokens = e.usage?.output_tokens ?? usage.completionTokens;
      }
      if (e.type === "message_stop") {
        complete = true;
        break;
      }
    }
    if (!complete) throw llmError("UNREACHABLE", "Se cortó la conexión con Claude.");
    checkStop(stopReason, calls.size > 0);
    const toolCalls: ToolCall[] = [...calls.values()].map((c) => ({ id: c.id, name: c.name, arguments: parseToolArguments(c.json, WHO) }));
    return { content, ...(toolCalls.length > 0 ? { toolCalls } : {}), usage };
  }
}

function readFull(data: WireMessage): ChatResponse {
  const blocks = data.content ?? [];
  const toolCalls: ToolCall[] = blocks.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id ?? "", name: b.name ?? "", arguments: b.input ?? {} }));
  checkStop(data.stop_reason, toolCalls.length > 0);
  return {
    content: blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join(""),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    usage: { promptTokens: data.usage?.input_tokens ?? 0, completionTokens: data.usage?.output_tokens ?? 0 },
  };
}

function checkStop(reason: string | null | undefined, hasCalls: boolean): void {
  if (reason === "refusal") throw llmError("BAD_RESPONSE", "Claude no quiso responder a esa petición.");
  // A call cut by the output limit may have wrong arguments: never run it
  if (hasCalls && reason !== "tool_use") throw llmError("BAD_RESPONSE", "Claude pidió una acción con datos incompletos.", `stop_reason ${reason}`);
}

function streamError(error: WireEvent["error"], model: string) {
  const status: Record<string, number> = { overloaded_error: 529, rate_limit_error: 429, authentication_error: 401, permission_error: 403, billing_error: 402, not_found_error: 404, timeout_error: 504 };
  return httpError(status[error?.type ?? ""] ?? 500, error?.message ?? "", WHO, model);
}

function toWire(turns: ChatMessage[]): Array<{ role: "user" | "assistant"; content: Block[] }> {
  const out: Array<{ role: "user" | "assistant"; content: Block[] }> = [];
  for (const m of turns) {
    const role = m.role === "assistant" ? "assistant" : "user";
    const blocks: Block[] = [];
    if (m.role === "tool") blocks.push({ type: "tool_result", tool_use_id: m.toolCallId!, content: m.content });
    else {
      if (m.content.trim()) blocks.push({ type: "text", text: m.content });
      for (const c of m.toolCalls ?? []) blocks.push({ type: "tool_use", id: c.id, name: c.name, input: isObject(c.arguments) ? c.arguments : {} });
    }
    // All results of one turn must travel in a single user message
    const last = out.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  }
  return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
