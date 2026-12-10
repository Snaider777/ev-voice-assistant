import type { LLMProvider, ChatRequest, ChatResponse } from "./types.js";

export interface MockLLMOptions {
  responses?: Map<string, string> | Record<string, string>;
  defaultResponse?: string;
}

/**
 * Mock LLM for tests/CI — no paid API required §55.
 * Returns canned responses by substring match on last user message.
 */
export class MockLLMProvider implements LLMProvider {
  readonly name = "mock";
  private map: Map<string, string>;
  private defaultResponse: string;

  constructor(opts: MockLLMOptions = {}) {
    if (opts.responses instanceof Map) this.map = new Map(opts.responses);
    else if (opts.responses) this.map = new Map(Object.entries(opts.responses));
    else this.map = new Map();
    this.defaultResponse = opts.defaultResponse ?? "Respuesta mock de EV.";
  }

  setResponse(trigger: string, response: string): void {
    this.map.set(trigger.toLowerCase(), response);
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const lastUser = [...request.messages].reverse().find((m) => m.role === "user");
    const text = (lastUser?.content ?? "").toLowerCase();

    for (const [trigger, response] of this.map.entries()) {
      if (text.includes(trigger.toLowerCase())) {
        return { content: response };
      }
    }

    // Minimal contextual behavior for demo
    if (text.includes("hola") || text.includes("hey")) {
      const userId = request.userId ?? "usuario";
      return { content: `Hola, ${userId}. ¿En qué puedo ayudarte?` };
    }

    return { content: this.defaultResponse };
  }

  async *stream(request: ChatRequest): AsyncIterable<string> {
    const res = await this.chat(request);
    // chunk by words
    for (const word of res.content.split(" ")) {
      yield word + " ";
    }
  }
}
