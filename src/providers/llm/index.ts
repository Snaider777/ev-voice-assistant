export * from "./types.js";
export * from "./mock.js";
export * from "./openai-compatible.js";
export * from "./anthropic.js";
export * from "./gemini.js";
export * from "./fallback.js";

import type { AppConfig } from "../../config/index.js";
import { isLocalHostname } from "../../tools/web/address.js";
import type { LLMProvider } from "./types.js";
import { AnthropicProvider } from "./anthropic.js";
import { FallbackLLMProvider } from "./fallback.js";
import { GeminiLLMProvider } from "./gemini.js";
import { MockLLMProvider } from "./mock.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";

type LLMEntry = Pick<AppConfig["llm"], "provider" | "model" | "baseUrl" | "apiKey"> & { timeoutMs?: number };

/** Builds the configured provider. `llm.fallbacks` (optional) lists others to try when it fails. */
export function createLLMProvider(config: AppConfig): LLMProvider {
  const primary = createOne(config.llm);
  const fallbacks: LLMEntry[] = (config.llm as { fallbacks?: LLMEntry[] }).fallbacks ?? [];
  if (fallbacks.length === 0 || config.llm.provider === "mock") return primary;
  // Each entry uses only its own key: the primary's key must not reach another company
  return new FallbackLLMProvider([primary, ...fallbacks.filter((f) => f.provider !== "mock").map(createOne)]);
}

function createOne(llm: LLMEntry): LLMProvider {
  const { model, timeoutMs } = llm;
  const env = (name: string) => process.env[name]?.trim() || undefined;
  const apiKey = llm.apiKey?.trim() || undefined;
  switch (llm.provider) {
    case "gemini":
      return new GeminiLLMProvider(apiKey ?? env("GEMINI_API_KEY") ?? env("GOOGLE_API_KEY"), model, { timeoutMs });
    case "anthropic":
      return new AnthropicProvider({ apiKey: apiKey ?? env("ANTHROPIC_API_KEY"), model, timeoutMs });
    case "openai":
      return new OpenAICompatibleProvider({ baseUrl: llm.baseUrl || "https://api.openai.com/v1", apiKey: apiKey ?? env("OPENAI_API_KEY"), model, label: "OpenAI", timeoutMs });
    case "ollama": {
      const baseUrl = llm.baseUrl || "http://localhost:11434/v1";
      // A local Ollama needs no key, so one meant for another service is not sent to it
      return new OpenAICompatibleProvider({ baseUrl, apiKey: isLocalHostname(new URL(baseUrl).hostname) ? undefined : apiKey, model, label: "Ollama", timeoutMs });
    }
    case "openai-compatible":
      return new OpenAICompatibleProvider({ baseUrl: llm.baseUrl || "http://localhost:11434/v1", apiKey, model, timeoutMs });
    default:
      return new MockLLMProvider({ defaultResponse: "No tengo un modelo de IA configurado, así que no puedo conversar todavía. Configura EV_LLM_PROVIDER." });
  }
}
