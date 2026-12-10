import { describe, it, expect } from "vitest";
import { MockLLMProvider } from "../../src/providers/llm/mock.js";
import { createLLMProvider } from "../../src/providers/llm/index.js";
import type { AppConfig } from "../../src/config/index.js";

describe("LLMProvider", () => {
  it("MockLLM returns trigger-based response", async () => {
    const llm = new MockLLMProvider({ responses: { hola: "Hola Alex" }, defaultResponse: "default" });
    const res = await llm.chat({ messages: [{ role: "user", content: "hola EV" }] });
    expect(res.content).toBe("Hola Alex");
    const res2 = await llm.chat({ messages: [{ role: "user", content: "otra cosa" }] });
    expect(res2.content).toBe("default");
  });

  it("MockLLM stream yields chunks", async () => {
    const llm = new MockLLMProvider({ defaultResponse: "a b c" });
    const chunks: string[] = [];
    for await (const c of llm.stream!({ messages: [{ role: "user", content: "hi" }] })) chunks.push(c);
    expect(chunks.join("").trim()).toBe("a b c");
  });

  it("createLLMProvider respects config", () => {
    const cfg = {
      llm: { provider: "mock", model: "x", baseUrl: null },
      stt: { provider: "mock" },
      tts: { provider: "mock", voice: "default", speed: 1, pitch: 1, volume: 1 },
      wakeWord: { phrases: ["EV"], sensitivity: 0.5 },
      browser: { profileBase: "./data/browser", allowPersonalBrowser: false },
      permissions: { defaultMode: "NORMAL" },
      memory: { enabled: true, basePath: "./data/memory" },
      language: "es",
      debugLogging: false,
      autoStart: false,
      users: ["alex"],
    } as unknown as AppConfig;
    const p = createLLMProvider(cfg);
    expect(p.name).toBe("mock");
  });

  it("LLM interface not expose arbitrary shell", async () => {
    // Ensure MockLLM does not have execute_any_command style
    const llm = new MockLLMProvider();
    expect((llm as unknown as Record<string, unknown>)["execute"]).toBeUndefined();
    expect(typeof llm.chat).toBe("function");
  });
});
