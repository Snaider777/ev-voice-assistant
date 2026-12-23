import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AnthropicProvider, FallbackLLMProvider, GeminiLLMProvider, LLMError, MockLLMProvider, OpenAICompatibleProvider, createLLMProvider, prewarmLLM,
  type ChatMessage, type ChatRequest, type LLMProvider, type ToolSpec,
} from "../../src/providers/llm/index.js";
import type { AppConfig } from "../../src/config/index.js";

interface Sent { url: string; init: RequestInit; body: any; headers: Record<string, string> }

function stubFetch(...replies: Array<Response | Error | ((s: Sent) => Response | Promise<Response>)>): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const s = { url: String(url), init, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> };
    sent.push(s);
    const reply = replies[Math.min(sent.length - 1, replies.length - 1)]!;
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply(s) : reply;
  });
  return sent;
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** Sends the text in tiny pieces so events are split across chunks. */
function sse(events: unknown[], opts: { hang?: boolean; piece?: number } = {}): Response {
  const bytes = new TextEncoder().encode(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\r\n\r\n`).join(""));
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < bytes.length) c.enqueue(bytes.slice(i, (i += opts.piece ?? 7)));
      else if (opts.hang) return new Promise(() => {});
      else c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
const hang = () => new Promise<Response>(() => {});
const user = (content: string): ChatMessage => ({ role: "user", content });
const ask: ChatRequest = { messages: [user("hola")] };
const tool: ToolSpec = { name: "get_time", description: "Hora", parameters: { type: "object", properties: { zone: { type: "string" } } } };
const codeOf = (p: Promise<unknown>) => p.then(() => "OK", (e) => (e instanceof LLMError ? e.code : `not an LLMError: ${e}`));

const local = (extra = {}) => new OpenAICompatibleProvider({ baseUrl: "http://localhost:11434/v1", model: "qwen", label: "Ollama", ...extra });
const claude = () => new AnthropicProvider({ apiKey: "test-key", model: "claude-test" });

/** Ask, call a tool, answer, ask again: the shape every provider must translate. */
const toolTurn = (id: string): ChatMessage[] => [
  { role: "system", content: "Eres EV." },
  user("¿qué hora es?"),
  { role: "assistant", content: "", toolCalls: [{ id, name: "get_time", arguments: { zone: "UTC" } }, { id: "lost", name: "get_time", arguments: {} }] },
  { role: "tool", content: "10:00", toolCallId: id, toolName: "get_time" },
];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("OpenAI-compatible provider", () => {
  it("sends tools and the tool result, and returns tool calls with parsed arguments", async () => {
    const sent = stubFetch(json({ choices: [{ message: { content: null, tool_calls: [{ id: "c1", function: { name: "get_time", arguments: '{"zone":"UTC"}' } }] } }], usage: { prompt_tokens: 3, completion_tokens: 4 } }));
    const res = await local().chat({ messages: toolTurn("a"), tools: [tool] });
    expect(res).toEqual({ content: "", toolCalls: [{ id: "c1", name: "get_time", arguments: { zone: "UTC" } }], usage: { promptTokens: 3, completionTokens: 4 } });
    expect(sent[0]!.url).toBe("http://localhost:11434/v1/chat/completions");
    expect(sent[0]!.body.tools[0]).toEqual({ type: "function", function: tool });
    // The unanswered call was dropped: strict servers reject it
    expect(sent[0]!.body.messages.slice(2)).toEqual([
      { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "get_time", arguments: '{"zone":"UTC"}' } }] },
      { role: "tool", tool_call_id: "a", content: "10:00" },
    ]);
  });

  it("streams text through onToken and joins tool calls that arrive in fragments", async () => {
    stubFetch(sse([
      { choices: [{ delta: { content: "Ma" } }] },
      { choices: [{ delta: { content: "ñana" } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "get_time", arguments: '{"zo' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ne":"UTC"}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "c2", function: { name: "get_time", arguments: "" } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } },
      "[DONE]",
    ]));
    const tokens: string[] = [];
    const res = await local().chat({ ...ask, onToken: (t) => tokens.push(t) });
    expect(tokens).toEqual(["Ma", "ñana"]);
    expect(res.content).toBe("Mañana");
    expect(res.toolCalls).toEqual([{ id: "c1", name: "get_time", arguments: { zone: "UTC" } }, { id: "c2", name: "get_time", arguments: {} }]);
    expect(res.usage).toEqual({ promptTokens: 1, completionTokens: 2 });
  });

  it("rejects cut streams, broken tool arguments, error events and empty answers", async () => {
    const onToken = () => {};
    stubFetch(sse([{ choices: [{ delta: { content: "a medias" } }] }]));
    expect(await codeOf(local().chat({ ...ask, onToken }))).toBe("UNREACHABLE");
    stubFetch(json({ choices: [{ message: { tool_calls: [{ id: "x", function: { name: "t", arguments: '{"a":' } }] } }] }));
    expect(await codeOf(local().chat(ask))).toBe("BAD_RESPONSE");
    stubFetch(sse([{ error: { message: "out of memory" } }]));
    expect(await codeOf(local().chat({ ...ask, onToken }))).toBe("BAD_RESPONSE");
    stubFetch(json({ choices: [{ message: { content: "" } }] }));
    expect(await codeOf(local().chat(ask))).toBe("BAD_RESPONSE");
  });

  it.each([[401, "AUTH"], [402, "RATE_LIMIT"], [403, "AUTH"], [404, "MODEL_NOT_FOUND"], [429, "RATE_LIMIT"], [500, "BAD_RESPONSE"], [504, "TIMEOUT"]])("maps HTTP %i to %s without showing the raw body", async (status, code) => {
    stubFetch(json({ error: "secret-body" }, status));
    const e = await local().chat(ask).catch((err) => err);
    expect(e).toBeInstanceOf(LLMError);
    expect(e.code).toBe(code);
    expect(e.message).not.toContain("secret-body");
  });

  it("retries once when the service is overloaded", async () => {
    vi.useFakeTimers();
    const sent = stubFetch(json({}, 503), json({ choices: [{ message: { content: "listo" } }] }));
    const res = local().chat(ask);
    await vi.advanceTimersByTimeAsync(1500);
    expect((await res).content).toBe("listo");
    expect(sent).toHaveLength(2);
  });

  it("reports an unreachable server, a cancel and a missing model or key", async () => {
    stubFetch(new TypeError("fetch failed"));
    expect(await codeOf(local().chat(ask))).toBe("UNREACHABLE");
    stubFetch(hang);
    const c = new AbortController();
    const pending = codeOf(local().chat({ ...ask, signal: c.signal }));
    c.abort();
    expect(await pending).toBe("ABORTED");
    expect(await codeOf(local().chat({ ...ask, signal: AbortSignal.abort() }))).toBe("ABORTED");
    expect(await codeOf(local({ model: "mock-model" }).chat(ask))).toBe("MODEL_NOT_FOUND");
    expect(await codeOf(new OpenAICompatibleProvider({ baseUrl: "https://api.example.com/v1", model: "m" }).chat(ask))).toBe("AUTH");
  });

  it("gives a cold model 180 s, a warm one 60 s, and an idle one 180 s again", async () => {
    vi.useFakeTimers();
    const ok = () => json({ choices: [{ message: { content: "ok" } }] });
    const p = local();
    const settleAfter = async (ms: number) => {
      let code = "";
      void codeOf(p.chat(ask)).then((c) => (code = c));
      await vi.advanceTimersByTimeAsync(ms - 1000);
      expect(code).toBe("");
      await vi.advanceTimersByTimeAsync(1000);
      return code;
    };
    stubFetch(hang);
    expect(await settleAfter(180_000)).toBe("TIMEOUT");
    stubFetch(ok);
    await p.chat(ask);
    stubFetch(hang);
    expect(await settleAfter(60_000)).toBe("TIMEOUT");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await settleAfter(180_000)).toBe("TIMEOUT");
  });

  it("limits the silence between chunks, also after the headers arrived", async () => {
    stubFetch(sse([{ choices: [{ delta: { content: "hola" } }] }], { hang: true }));
    expect(await codeOf(local().chat({ ...ask, timeoutMs: 60, onToken: () => {} }))).toBe("TIMEOUT");
  });

  it("prewarm loads an Ollama model without generating text and never throws", async () => {
    const sent = stubFetch(json({ done: true }));
    expect(await prewarmLLM(local())).toBe(true);
    expect(sent[0]!.url).toBe("http://localhost:11434/api/generate");
    expect(sent[0]!.body.prompt).toBeUndefined();
    stubFetch(new TypeError("fetch failed"));
    expect(await prewarmLLM(local())).toBe(false);
    expect(await prewarmLLM(claude())).toBe(true);
    expect(await prewarmLLM(new GeminiLLMProvider())).toBe(false);
  });

  it("stream() yields text, and leaving it early cancels the request", async () => {
    let signal: AbortSignal | null | undefined;
    stubFetch((s) => ((signal = s.init.signal), sse([{ choices: [{ delta: { content: "uno" } }] }], { hang: true })));
    for await (const t of local().stream(ask)) {
      expect(t).toBe("uno");
      break;
    }
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });
});

describe("Anthropic provider", () => {
  it("uses the Messages API: key header, system on top, tool results in one user message, no temperature", async () => {
    const sent = stubFetch(json({ content: [{ type: "thinking" }, { type: "text", text: "Son las 10." }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 6 } }));
    const res = await claude().chat({ messages: [...toolTurn("a"), user("gracias")], tools: [tool], temperature: 0.2, maxTokens: 100 });
    expect(res).toEqual({ content: "Son las 10.", usage: { promptTokens: 5, completionTokens: 6 } });
    const { url, headers, body, init } = sent[0]!;
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(headers["x-api-key"]).toBe("test-key");
    expect(headers["anthropic-version"]).toBe("2026-10-21");
    expect(init.redirect).toBe("error");
    expect(body).not.toHaveProperty("temperature");
    expect(body.max_tokens).toBeGreaterThan(1000); // room for thinking
    expect(body.system).toBe("Eres EV.");
    expect(body.tools).toEqual([{ name: "get_time", description: "Hora", input_schema: tool.parameters }]);
    expect(body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "¿qué hora es?" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "get_time", input: { zone: "UTC" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "10:00" }, { type: "text", text: "gracias" }] },
    ]);
  });

  it("streams text and tool input", async () => {
    stubFetch(sse([
      { type: "message_start", message: { usage: { input_tokens: 9 } } },
      { type: "ping" },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Miro" } },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "get_time", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"zone":' } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"UTC"}' } },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
      { type: "message_stop" },
    ]));
    const tokens: string[] = [];
    const res = await claude().chat({ ...ask, onToken: (t) => tokens.push(t) });
    expect(tokens).toEqual(["Miro"]);
    expect(res).toEqual({ content: "Miro", toolCalls: [{ id: "t1", name: "get_time", arguments: { zone: "UTC" } }], usage: { promptTokens: 9, completionTokens: 7 } });
  });

  it("never runs a call cut by the output limit, and reports refusals and stream errors", async () => {
    stubFetch(json({ content: [{ type: "tool_use", id: "t", name: "x", input: {} }], stop_reason: "max_tokens" }));
    expect(await codeOf(claude().chat(ask))).toBe("BAD_RESPONSE");
    stubFetch(json({ content: [], stop_reason: "refusal" }));
    expect(await codeOf(claude().chat(ask))).toBe("BAD_RESPONSE");
    stubFetch(sse([{ type: "error", error: { type: "overloaded_error", message: "x" } }]));
    expect(await codeOf(claude().chat({ ...ask, onToken: () => {} }))).toBe("UNREACHABLE");
    expect(await codeOf(new AnthropicProvider({ model: "claude-test" }).chat(ask))).toBe("AUTH");
  });
});

describe("Gemini provider", () => {
  const answer = (parts: unknown[], finishReason = "STOP") => json({ candidates: [{ content: { parts }, finishReason }] });
  const gemini = (model = "gemini-3.6-flash") => new GeminiLLMProvider("test-key", model);

  it("uses the configured model as is and keeps the key out of the URL", async () => {
    const sent = stubFetch(answer([{ text: "pensando", thought: true }, { text: "hola" }]));
    expect((await gemini().chat(ask)).content).toBe("hola");
    expect(sent[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent");
    expect(sent[0]!.headers["x-goog-api-key"]).toBe("test-key");
    stubFetch(json({}, 404));
    expect(await codeOf(gemini("gemini-nope").chat(ask))).toBe("MODEL_NOT_FOUND");
    stubFetch(json({ error: { message: "API key not valid. Please pass a valid API key." } }, 400));
    expect(await codeOf(gemini().chat(ask))).toBe("AUTH");
  });

  it("accepts a history that was trimmed to start with the assistant", async () => {
    const history: ChatMessage[] = Array.from({ length: 21 }, (_, i) => ({ role: i % 2 === 0 ? "assistant" : "user", content: `m${i}` }));
    const sent = stubFetch(answer([{ text: "ok" }]));
    await gemini().chat({ messages: [{ role: "system", content: "Eres EV." }, ...history, user("fin")] });
    const { contents, systemInstruction } = sent[0]!.body;
    expect(systemInstruction).toEqual({ parts: [{ text: "Eres EV." }] });
    expect(contents[0]).toEqual({ role: "user", parts: [{ text: "m1" }] });
    expect(contents.at(-1)).toEqual({ role: "user", parts: [{ text: "fin" }] });
  });

  it("returns its own calls with their signature, and retells calls made by another model as text", async () => {
    const p = gemini();
    stubFetch(answer([{ functionCall: { id: "g1", name: "get_time", args: { zone: "UTC" } }, thoughtSignature: "sig" }]));
    const first = await p.chat({ ...ask, tools: [tool] });
    expect(first.toolCalls).toEqual([{ id: "g1", name: "get_time", arguments: { zone: "UTC" } }]);

    const sent = stubFetch(() => answer([{ text: "ok" }]));
    await p.chat({ messages: toolTurn("g1") });
    expect(sent[0]!.body.contents.slice(1)).toEqual([
      { role: "model", parts: [{ functionCall: { id: "g1", name: "get_time", args: { zone: "UTC" } }, thoughtSignature: "sig" }] },
      { role: "user", parts: [{ functionResponse: { id: "g1", name: "get_time", response: { result: "10:00" } } }] },
    ]);
    await p.chat({ messages: toolTurn("other") });
    expect(JSON.stringify(sent[1]!.body.contents)).not.toContain("functionCall");
    expect(JSON.stringify(sent[1]!.body.contents)).toContain("10:00");
  });

  it("streams, and reports blocked answers", async () => {
    const sent = stubFetch(sse([{ candidates: [{ content: { parts: [{ text: "ho" }] } }] }, { candidates: [{ content: { parts: [{ text: "la" }] }, finishReason: "STOP" }] }]));
    const tokens: string[] = [];
    expect((await gemini().chat({ ...ask, onToken: (t) => tokens.push(t) })).content).toBe("hola");
    expect(tokens).toEqual(["ho", "la"]);
    expect(sent[0]!.url).toMatch(/:streamGenerateContent\?alt=sse$/);
    stubFetch(json({ promptFeedback: { blockReason: "SAFETY" } }));
    expect(await codeOf(gemini().chat(ask))).toBe("BAD_RESPONSE");
  });
});

describe("FallbackLLMProvider", () => {
  const failing = (code: LLMError["code"], before?: string) => {
    const p = { name: "first", calls: 0, chat: async (r: ChatRequest) => { p.calls++; if (before) r.onToken?.(before); throw new LLMError(code, code); } };
    return p satisfies LLMProvider & { calls: number };
  };
  const second = () => new MockLLMProvider({ defaultResponse: "respaldo" });

  it("uses the next provider, reports its name and lets the failed one rest", async () => {
    const first = failing("UNREACHABLE");
    const llm = new FallbackLLMProvider([first, second()]);
    expect(llm.name).toBe("first");
    expect((await llm.chat({ messages: [user("x")] })).content).toBe("respaldo");
    expect(llm.name).toBe("mock");
    await llm.chat({ messages: [user("x")] });
    expect(first.calls).toBe(1);
  });

  it("does not switch after a cancel or when part of the answer was already spoken", async () => {
    expect(await codeOf(new FallbackLLMProvider([failing("ABORTED"), second()]).chat(ask))).toBe("ABORTED");
    expect(await codeOf(new FallbackLLMProvider([failing("UNREACHABLE", "Hol"), second()]).chat({ ...ask, onToken: () => {} }))).toBe("UNREACHABLE");
  });

  it("throws the primary's error when all fail", async () => {
    expect(await codeOf(new FallbackLLMProvider([failing("AUTH"), failing("TIMEOUT")]).chat(ask))).toBe("AUTH");
  });
});

describe("createLLMProvider", () => {
  const make = (llm: Record<string, unknown>) => createLLMProvider({ llm: { model: "m", ...llm } } as unknown as AppConfig);

  it.each([
    ["ollama", "http://localhost:11434/v1/chat/completions"],
    ["openai", "https://api.openai.com/v1/chat/completions"],
    ["anthropic", "https://api.anthropic.com/v1/messages"],
    ["gemini", "https://generativelanguage.googleapis.com/v1beta/models/m:generateContent"],
  ])("%s goes to its own address", async (provider, url) => {
    const sent = stubFetch(json({}));
    await make({ provider, apiKey: "test-key" }).chat(ask).catch(() => {});
    expect(sent[0]!.url).toBe(url);
  });

  it("never sends the Claude key to a leftover base URL, nor a cloud key to a local Ollama", async () => {
    const sent = stubFetch(json({}));
    await make({ provider: "anthropic", apiKey: "test-key", baseUrl: "http://localhost:11434/v1" }).chat(ask).catch(() => {});
    await make({ provider: "ollama", apiKey: "test-key" }).chat(ask).catch(() => {});
    expect(new URL(sent[0]!.url).hostname).toBe("api.anthropic.com");
    expect(JSON.stringify(sent[1]!.headers)).not.toContain("test-key");
  });

  it("a fallback never receives the primary's key", async () => {
    for (const name of ["ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY"]) vi.stubEnv(name, "");
    const sent = stubFetch(json({}, 401));
    const llm = make({ provider: "openai", apiKey: "test-key", fallbacks: [{ provider: "anthropic", model: "c" }] });
    expect(await codeOf(llm.chat(ask))).toBe("AUTH");
    expect(sent.map((s) => new URL(s.url).hostname)).toEqual(["api.openai.com"]);
  });
});
