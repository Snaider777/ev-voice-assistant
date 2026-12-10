import type { LLMProvider, ChatRequest, ChatResponse } from "./types.js";

/**
 * OpenAI-compatible provider stub (§21).
 * Architecture ready; actual HTTP call is minimal and gated behind apiKey.
 * Does NOT hardcode a single provider.
 */
export interface OpenAICompatibleOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
}

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name = "openai-compatible";
  private opts: OpenAICompatibleOptions;

  constructor(opts: OpenAICompatibleOptions) {
    this.opts = opts;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    // Ollama local no requiere API key — usa dummy "ollama"
    const isOllama = this.opts.baseUrl.includes("11434") || this.opts.model.includes("llama");
    if (!this.opts.apiKey && !isOllama) {
      throw new Error("OPENAI_COMPATIBLE_NO_API_KEY: EV_LLM_API_KEY no configurado");
    }

    const url = `${this.opts.baseUrl.replace(/\/$/, "")}/chat/completions`;

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.opts.apiKey) headers["Authorization"] = `Bearer ${this.opts.apiKey}`;
    const isOllamaLocal = this.opts.baseUrl.includes("11434");
    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
      temperature: request.temperature ?? 0.6,
      max_tokens: request.maxTokens ?? 350,
      stream: false,
    };
    if (isOllamaLocal) {
      // Ollama: más rápido, keep alive, num_predict corto para voz
      (body as Record<string, unknown>)["keep_alive"] = "30m";
      (body as Record<string, unknown>)["options"] = { num_predict: 300, temperature: 0.6, top_p: 0.9 };
    }
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`LLM request failed ${res.status}: ${text}`);
    }

    const data = (await res.json()) as {
      choices: Array<{ message: { content: string } }>;
    };

    const content = data.choices?.[0]?.message?.content ?? "";
    return { content };
  }
}
