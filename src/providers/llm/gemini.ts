import { randomUUID } from "node:crypto";
import {
  DEFAULT_TIMEOUT_MS, RequestGuard, THINKING_HEADROOM_TOKENS, httpError, llmError, postJson, readJson, requireContent,
  sseEvents, streamFromChat,
} from "./http.js";
import { toConversation } from "./messages.js";
import type { ChatMessage, ChatRequest, ChatResponse, LLMProvider, ToolCall } from "./types.js";

const BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const WHO = "Gemini";
/** Google's alias for its newest Flash model, used only when no model is configured. */
const DEFAULT_MODEL = "gemini-flash-latest";
const MAX_REMEMBERED_CALLS = 200;

interface Part {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { id?: string; name: string; args?: unknown };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
}
interface WireResponse {
  candidates?: Array<{ content?: { parts?: Part[] }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  error?: { code?: number; message?: string };
}

/** Gemini `generateContent` over fetch (§21). The configured model is used as is. */
export class GeminiLLMProvider implements LLMProvider {
  readonly name = "gemini";
  readonly label = WHO;
  readonly model: string;
  /** Calls made by this model. Gemini 3 rejects a replayed call without the signature it came with. */
  private calls = new Map<string, { wireId?: string; signature?: string }>();

  constructor(private apiKey?: string, model?: string, private opts: { timeoutMs?: number } = {}) {
    this.model = !model || model.startsWith("mock") ? DEFAULT_MODEL : model.replace(/^models\//, "");
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const key = this.apiKey?.trim();
    if (!key) throw llmError("AUTH", "Falta la clave de Gemini. Ponla en EV_LLM_API_KEY o GEMINI_API_KEY.");
    const { system, turns } = toConversation(request.messages);
    const body = {
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents: this.toWire(turns),
      ...(request.tools?.length ? { tools: [{ functionDeclarations: request.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }] } : {}),
      generationConfig: {
        maxOutputTokens: (request.maxTokens ?? 1024) + THINKING_HEADROOM_TOKENS,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      },
    };

    const guard = new RequestGuard(WHO, request.timeoutMs ?? this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, request.signal);
    try {
      const method = request.onToken ? "streamGenerateContent?alt=sse" : "generateContent";
      const url = `${BASE}/${encodeURIComponent(this.model)}:${method}`;
      const res = await postJson(url, { who: WHO, model: this.model, headers: { "x-goog-api-key": key }, body, guard });
      const events = request.onToken ? sseEvents<WireResponse>(res, guard, WHO) : [await readJson<WireResponse>(res, guard, WHO)];
      return requireContent(await this.collect(events, request.onToken), WHO);
    } finally {
      guard.done();
    }
  }

  stream(request: ChatRequest): AsyncIterable<string> {
    return streamFromChat((r) => this.chat(r), request);
  }

  /** Nothing to load in the cloud: only says whether there is a key. The key itself is not checked. */
  async prewarm(): Promise<boolean> {
    return Boolean(this.apiKey?.trim());
  }

  private async collect(events: AsyncIterable<WireResponse> | WireResponse[], onToken?: (t: string) => void): Promise<ChatResponse> {
    let content = "";
    let finish: string | undefined;
    let usage: ChatResponse["usage"];
    const toolCalls: ToolCall[] = [];
    for await (const data of events) {
      if (data.error) throw httpError(data.error.code ?? 500, data.error.message ?? "", WHO, this.model);
      if (data.promptFeedback?.blockReason) throw llmError("BAD_RESPONSE", "Gemini no quiso responder a esa petición.", data.promptFeedback.blockReason);
      const u = data.usageMetadata;
      if (u) usage = { promptTokens: u.promptTokenCount ?? 0, completionTokens: u.candidatesTokenCount ?? 0 };
      const candidate = data.candidates?.[0];
      finish = candidate?.finishReason ?? finish;
      for (const part of candidate?.content?.parts ?? []) {
        if (part.functionCall) toolCalls.push(this.remember(part));
        else if (part.text && !part.thought) {
          content += part.text;
          onToken?.(part.text);
        }
      }
    }
    if (!finish) throw llmError("UNREACHABLE", "Se cortó la conexión con Gemini.");
    if (finish !== "STOP" && finish !== "MAX_TOKENS") throw llmError("BAD_RESPONSE", "Gemini no quiso o no pudo responder a esa petición.", finish);
    return { content, ...(toolCalls.length > 0 ? { toolCalls } : {}), ...(usage ? { usage } : {}) };
  }

  private remember(part: Part): ToolCall {
    const call = part.functionCall!;
    const id = call.id || `call_${randomUUID()}`;
    this.calls.set(id, { wireId: call.id, signature: part.thoughtSignature });
    if (this.calls.size > MAX_REMEMBERED_CALLS) this.calls.delete(this.calls.keys().next().value!);
    return { id, name: call.name, arguments: call.args ?? {} };
  }

  private toWire(turns: ChatMessage[]): Array<{ role: "user" | "model"; parts: Part[] }> {
    const out: Array<{ role: "user" | "model"; parts: Part[] }> = [];
    // A group of calls made by another model has no signature, so the whole group is retold as text
    let native = false;
    for (const m of turns) {
      const role = m.role === "assistant" ? "model" : "user";
      const parts: Part[] = [];
      if (m.role === "tool") {
        const known = this.calls.get(m.toolCallId!);
        if (native) parts.push({ functionResponse: { ...(known?.wireId ? { id: known.wireId } : {}), name: m.toolName ?? "", response: { result: m.content } } });
        else parts.push({ text: `[Resultado de ${m.toolName}] ${m.content}` });
      } else {
        if (m.content.trim()) parts.push({ text: m.content });
        native = Boolean(m.toolCalls?.length) && m.toolCalls!.every((c) => this.calls.has(c.id));
        for (const c of m.toolCalls ?? []) {
          const known = this.calls.get(c.id);
          if (!native) parts.push({ text: `[Usé ${c.name} con ${JSON.stringify(c.arguments ?? {})}]` });
          else parts.push({ functionCall: { ...(known?.wireId ? { id: known.wireId } : {}), name: c.name, args: c.arguments ?? {} }, ...(known?.signature ? { thoughtSignature: known.signature } : {}) });
        }
      }
      const last = out.at(-1);
      if (last?.role === role) last.parts.push(...parts);
      else out.push({ role, parts });
    }
    return out;
  }
}
