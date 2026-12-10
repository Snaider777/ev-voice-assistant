export * from "./types.js";
export * from "./mock.js";
export * from "./openai-compatible.js";
export * from "./gemini.js";

import type { AppConfig } from "../../config/index.js";
import type { LLMProvider } from "./types.js";
import { MockLLMProvider } from "./mock.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import { GeminiLLMProvider } from "./gemini.js";

export function createLLMProvider(config: AppConfig): LLMProvider {
  switch (config.llm.provider) {
    case "mock":
      return new MockLLMProvider();
    case "gemini": {
      // Nativo Gemini — nunca va a OpenAI
      const key = config.llm.apiKey ?? process.env.GEMINI_API_KEY ?? process.env.EV_LLM_API_KEY ?? process.env.GOOGLE_API_KEY;
      if (!key) throw new Error("GEMINI_NO_API_KEY: Pon GEMINI_API_KEY o EV_LLM_API_KEY en .env");
      return new GeminiLLMProvider(key, config.llm.model);
    }
    case "openai":
    case "openai-compatible":
    case "ollama":
      return new OpenAICompatibleProvider({
        baseUrl: config.llm.baseUrl ?? "http://localhost:11434/v1",
        apiKey: config.llm.apiKey ?? process.env["EV_LLM_API_KEY"] ?? "ollama",
        model: config.llm.model,
      });
    case "anthropic":
      return new OpenAICompatibleProvider({
        baseUrl: config.llm.baseUrl ?? "https://api.openai.com/v1",
        apiKey: config.llm.apiKey,
        model: config.llm.model,
      });
    default:
      return new MockLLMProvider();
  }
}
