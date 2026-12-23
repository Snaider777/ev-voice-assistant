import { randomUUID } from "node:crypto";
import { isLocalHostname } from "../../tools/web/address.js";
import {
  COLD_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, RequestGuard, httpError, llmError, parseToolArguments, postJson, readJson,
  requireContent, requireModel, sseEvents, streamFromChat,
} from "./http.js";
import { toConversation } from "./messages.js";
import { LLMError, type ChatRequest, type ChatResponse, type LLMProvider, type ToolCall } from "./types.js";

export interface OpenAICompatibleOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Name used in messages to the user. */
  label?: string;
  timeoutMs?: number;
  /** Limit while the model may still be loading. */
  coldTimeoutMs?: number;
}

/** Local servers unload an idle model (Ollama after 5 minutes), so the next call is slow again. */
const IDLE_UNLOAD_MS = 4 * 60_000;

interface WireToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}
interface WireChunk {
  choices?: Array<{ message?: { content?: string | null; tool_calls?: WireToolCall[] }; delta?: { content?: string | null; tool_calls?: WireToolCall[] }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  error?: { message?: string; code?: string | number } | string;
}

/** Chat Completions client for OpenAI, Ollama, LM Studio and any compatible server (§21). */
export class OpenAICompatibleProvider implements LLMProvider {
  readonly name = "openai-compatible";
  readonly label: string;
  readonly model: string;
  private url: URL;
  private local: boolean;
  private ollama: boolean;
  private lastSuccessAt = 0;

  constructor(private opts: OpenAICompatibleOptions) {
    this.url = new URL(opts.baseUrl.replace(/\/+$/, "") + "/");
    this.local = isLocalHostname(this.url.hostname);
    this.ollama = this.url.port === "11434" || opts.label === "Ollama";
    this.label = opts.label ?? (this.ollama ? "Ollama" : "el modelo");
    this.model = opts.model;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const model = requireModel(this.model, this.label);
    if (!this.opts.apiKey && !this.local) throw llmError("AUTH", `Falta la clave de ${this.label}. Ponla en EV_LLM_API_KEY.`);

    const guard = new RequestGuard(this.label, request.timeoutMs ?? this.defaultTimeout(), request.signal);
    try {
      const res = await this.post(this.body(request, model), model, guard);
      // Some servers ignore `stream` and answer with plain JSON
      const streamed = request.onToken && !(res.headers.get("content-type") ?? "").includes("application/json");
      const result = streamed ? await this.readStream(res, request.onToken!, guard) : this.readFull(await readJson<WireChunk>(res, guard, this.label));
      if (!streamed && result.content) request.onToken?.(result.content);
      this.lastSuccessAt = Date.now();
      return requireContent(result, this.label);
    } finally {
      guard.done();
    }
  }

  stream(request: ChatRequest): AsyncIterable<string> {
    return streamFromChat((r) => this.chat(r), request);
  }

  /** Loads a local model into memory so the first question is fast. Returns whether it is ready; never throws. */
  async prewarm(signal?: AbortSignal): Promise<boolean> {
    if (!this.local) return Boolean(this.opts.apiKey);
    try {
      if (this.ollama) {
        const guard = new RequestGuard(this.label, this.opts.coldTimeoutMs ?? COLD_TIMEOUT_MS, signal);
        try {
          const model = requireModel(this.model, this.label);
          // Without a prompt Ollama only loads the model
          const res = await postJson(new URL("/api/generate", this.url).href, { who: this.label, model, headers: this.headers(), body: { model, keep_alive: "30m", stream: false }, guard });
          await readJson(res, guard, this.label);
        } finally {
          guard.done();
        }
      } else await this.chat({ messages: [{ role: "user", content: "Hola" }], maxTokens: 1, signal, timeoutMs: COLD_TIMEOUT_MS });
      this.lastSuccessAt = Date.now();
      return true;
    } catch {
      return false;
    }
  }

  private defaultTimeout(): number {
    const cold = this.lastSuccessAt === 0 || (this.local && Date.now() - this.lastSuccessAt > IDLE_UNLOAD_MS);
    return cold ? (this.opts.coldTimeoutMs ?? Math.max(COLD_TIMEOUT_MS, this.opts.timeoutMs ?? 0)) : (this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  private headers(): Record<string, string> {
    return this.opts.apiKey ? { Authorization: `Bearer ${this.opts.apiKey}` } : {};
  }

  private body(request: ChatRequest, model: string): Record<string, unknown> {
    const { system, turns } = toConversation(request.messages);
    const messages = turns.map((m) => {
      if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
      if (!m.toolCalls) return { role: m.role, content: m.content };
      const tool_calls = m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) } }));
      return { role: "assistant", content: m.content || null, tool_calls };
    });
    // OpenAI's own API renamed the limit, counts reasoning in it, and rejects a custom temperature on reasoning models
    const openai = this.url.hostname === "api.openai.com";
    const limits = openai
      ? { max_completion_tokens: request.maxTokens ?? 2048, ...(request.temperature !== undefined ? { temperature: request.temperature } : {}) }
      : { max_tokens: request.maxTokens ?? (request.tools?.length ? 1024 : 350), temperature: request.temperature ?? (request.tools?.length ? 0.2 : 0.6) };
    return {
      model,
      messages: [...(system ? [{ role: "system", content: system }] : []), ...messages],
      ...limits,
      stream: Boolean(request.onToken),
      ...(request.onToken ? { stream_options: { include_usage: true } } : {}),
      ...(request.tools?.length ? { tools: request.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })) } : {}),
      ...(this.ollama ? { keep_alive: "30m" } : {}),
    };
  }

  private async post(body: Record<string, unknown>, model: string, guard: RequestGuard): Promise<Response> {
    return postJson(new URL("chat/completions", this.url).href, { who: this.label, model, headers: this.headers(), body, guard });
  }

  private checkError(data: WireChunk): void {
    if (!data.error) return;
    const detail = typeof data.error === "string" ? { message: data.error, code: undefined } : data.error;
    throw httpError(Number(detail.code) || 500, detail.message ?? "", this.label, this.model);
  }

  private readFull(data: WireChunk): ChatResponse {
    this.checkError(data);
    const choice = data.choices?.[0];
    const calls = (choice?.message?.tool_calls ?? []).map((c) => ({ id: c.id ?? "", name: c.function?.name ?? "", args: c.function?.arguments ?? "" }));
    return this.build(choice?.message?.content ?? "", calls, data.usage);
  }

  private async readStream(res: Response, onToken: (t: string) => void, guard: RequestGuard): Promise<ChatResponse> {
    let content = "";
    let usage: WireChunk["usage"];
    let complete = false;
    const calls: Array<{ index?: number; id: string; name: string; args: string }> = [];

    for await (const data of sseEvents<WireChunk>(res, guard, this.label, () => (complete = true))) {
      this.checkError(data);
      if (data.usage) usage = data.usage;
      const choice = data.choices?.[0];
      if (choice?.finish_reason) complete = true;
      for (const part of choice?.delta?.tool_calls ?? []) {
        // Later fragments carry only the index; a new id means a new call even if a server repeats index 0
        let call = part.index === undefined ? calls.at(-1) : calls.filter((c) => c.index === part.index).at(-1);
        if (!call || (part.id && call.id && part.id !== call.id)) calls.push((call = { index: part.index, id: "", name: "", args: "" }));
        if (part.id) call.id = part.id;
        if (part.function?.name && !call.name) call.name = part.function.name;
        call.args += part.function?.arguments ?? "";
      }
      const delta = choice?.delta?.content;
      if (delta) {
        content += delta;
        onToken(delta);
      }
    }
    if (!complete) throw llmError("UNREACHABLE", `Se cortó la conexión con ${this.label}.`);
    return this.build(content, calls, usage);
  }

  private build(content: string, calls: Array<{ id: string; name: string; args: unknown }>, usage: WireChunk["usage"]): ChatResponse {
    const toolCalls: ToolCall[] = calls.map((c) => {
      if (!c.name) throw new LLMError("BAD_RESPONSE", `${this.label} pidió una acción con datos incompletos.`);
      return {
        id: c.id || `call_${randomUUID()}`,
        name: c.name,
        arguments: typeof c.args === "string" ? parseToolArguments(c.args, this.label) : c.args,
      };
    });
    return {
      content,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(usage ? { usage: { promptTokens: usage.prompt_tokens ?? 0, completionTokens: usage.completion_tokens ?? 0 } } : {}),
    };
  }
}
