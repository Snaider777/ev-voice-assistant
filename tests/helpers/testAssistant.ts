import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { z } from "zod";
import { loadConfig, type AppConfig } from "../../src/config/index.js";
import { Agent } from "../../src/core/agent/agent.js";
import { Assistant, type AssistantEvent, type AssistantOptions } from "../../src/core/assistant/index.js";
import { MemoryStore } from "../../src/core/memory/store.js";
import { PermissionManager } from "../../src/core/permissions/manager.js";
import type { RiskLevel } from "../../src/core/permissions/types.js";
import { Planner } from "../../src/core/planner/planner.js";
import { createPrimaryProfile, createSecondaryProfile } from "../../src/core/users/defaults.js";
import { PronunciationDictionary } from "../../src/core/users/pronunciation.js";
import { UserRegistry } from "../../src/core/users/registry.js";
import { SessionManager } from "../../src/core/users/session.js";
import { createLogger } from "../../src/logging/index.js";
import type { ChatRequest, ChatResponse } from "../../src/providers/llm/types.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import type { EVTool, ToolContext, ToolResult } from "../../src/tools/types.js";

export interface FakeToolOptions {
  risk?: RiskLevel;
  schema?: z.ZodTypeAny;
  result?: ToolResult | ((input: unknown, context?: ToolContext) => Promise<ToolResult> | ToolResult);
  confirmation?: string;
  describe?: string | ((data: unknown) => string);
}

/** A tool that records its calls. By default it succeeds and says "<name> listo.". */
export function fakeTool(name: string, options: FakeToolOptions = {}) {
  const calls: Array<{ input: unknown; userId?: string | null }> = [];
  const tool = {
    name,
    description: `Prueba ${name}`,
    inputSchema: options.schema ?? z.object({}).passthrough(),
    riskLevel: options.risk ?? "LOW",
    ...(options.confirmation ? { confirmation: () => options.confirmation! } : {}),
    describe: (data: unknown) => (typeof options.describe === "function" ? options.describe(data) : (options.describe ?? `${name} listo.`)),
    execute: async (input: unknown, context?: ToolContext) => {
      calls.push({ input, userId: context?.userId });
      const { result } = options;
      return typeof result === "function" ? result(input, context) : (result ?? { success: true as const, tool: name, data: { ok: true } });
    },
  } as unknown as EVTool<unknown, unknown>;
  return { tool, calls };
}

export const callTool = (name: string, args: unknown = {}, id = "c1"): ChatResponse => ({ content: "", toolCalls: [{ id, name, arguments: args }] });

export interface TestAssistantOptions extends Partial<AssistantOptions> {
  /** Answers of the model, in order. A function decides per request. */
  model?: ChatResponse[] | ((request: ChatRequest) => Promise<ChatResponse>);
  toolList?: Array<{ tool: EVTool<unknown, unknown> }>;
  /** Who is in front; null for nobody. */
  user?: "alex" | "sam" | null;
  configure?: (config: AppConfig) => void;
}

/** The real assistant with a scripted model, fake tools and a temporary memory folder. */
export function testAssistant(options: TestAssistantOptions = {}) {
  const { model = [], toolList = [], user = "alex", configure, ...overrides } = options;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-assistant-"));
  const config = loadConfig(path.resolve("config/default.json"));
  config.memory.basePath = dir;
  configure?.(config);
  const logger = createLogger({ level: "error" });
  const users = new UserRegistry();
  users.register(createPrimaryProfile());
  users.register(createSecondaryProfile());
  const sessions = new SessionManager(user ?? undefined);
  const pronunciation = new PronunciationDictionary();
  pronunciation.addProfiles(users.getAll());
  const tools = new ToolRegistry();
  for (const { tool } of toolList) tools.register(tool);
  const permissions = new PermissionManager();
  const memory = new MemoryStore({ basePath: dir });

  const queue = Array.isArray(model) ? [...model] : [];
  const requests: ChatRequest[] = [];
  const chat = vi.fn(async (request: ChatRequest): Promise<ChatResponse> => {
    requests.push({ ...request, messages: [...request.messages] });
    const response = typeof model === "function" ? await model(request) : (queue.shift() ?? { content: "Respuesta del modelo." });
    if (response.content) request.onToken?.(response.content);
    return response;
  });

  const events: AssistantEvent[] = [];
  const assistant = new Assistant({
    config, logger, users, sessions, memory, tools, permissions, pronunciation,
    llm: { name: "fake", chat },
    planner: new Planner(),
    agent: new Agent({ logger, tools, permissions, retryDelayMs: 1 }),
    copyText: async () => true,
    onEvent: (e) => events.push(e),
    ...overrides,
  });
  return { assistant, memory, sessions, tools, requests, chat, events, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
