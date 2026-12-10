import { describe, it, expect } from "vitest";
import { loadConfig } from "../../src/config/index.js";
import { createLogger } from "../../src/logging/index.js";
import { UserRegistry } from "../../src/core/users/registry.js";
import { createPrimaryProfile, createSecondaryProfile } from "../../src/core/users/defaults.js";
import { SessionManager } from "../../src/core/users/session.js";
import { PronunciationDictionary } from "../../src/core/users/pronunciation.js";
import { SQLiteMemoryStore } from "../../src/core/memory/sqlite.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { createGetTimeTool } from "../../src/tools/builtins.js";
import { PermissionManager } from "../../src/core/permissions/manager.js";
import { MockLLMProvider } from "../../src/providers/llm/mock.js";
import { Assistant } from "../../src/core/assistant/index.js";
import { Planner } from "../../src/core/planner/planner.js";
import { Agent } from "../../src/core/agent/agent.js";
import { MockBrowserService } from "../../src/tools/browser/mock.js";
import { createBrowserTools } from "../../src/tools/browser/tools.js";
import { MockSearchProvider } from "../../src/providers/search/mock.js";
import { WebFetcher } from "../../src/tools/web/fetcher.js";
import { WebResearchService } from "../../src/tools/web/research.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function makeAssistant() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-"));
  const config = loadConfig(path.resolve("config/default.json"));
  (config as any).memory.basePath = base;
  (config as any).browser.profileBase = path.join(base, "browser");
  const logger = createLogger({ debugEnabled: false });
  const users = new UserRegistry();
  users.register(createPrimaryProfile());
  users.register(createSecondaryProfile());
  const sessions = new SessionManager();
  const pron = new PronunciationDictionary();
  const memory = new SQLiteMemoryStore({ basePath: base });
  const browser = new MockBrowserService((config as any).browser.profileBase);
  const searchProvider = new MockSearchProvider();
  searchProvider.setResults("laptops", [{ title: "Lenovo", url: "https://lenovo.com", snippet: "laptops" }]);
  const fetcher = new WebFetcher();
  const research = new WebResearchService({ searchProvider, fetcher, logger });
  const tools = new ToolRegistry();
  tools.register(createGetTimeTool());
  const bTools = createBrowserTools(browser, () => sessions.getActiveUserId());
  for (const t of Object.values(bTools)) tools.register(t as never);
  // Register web_search for planner steps (mock) — browser_search already in bTools
  tools.register({
    name: "web_search",
    description: "mock web_search",
    inputSchema: { safeParse: (x: unknown) => ({ success: true, data: x }), parse: (x: unknown) => x } as never,
    riskLevel: "READ_ONLY" as const,
    async execute() {
      return { success: true as const, tool: "web_search", data: { summary: "mock", sources: [] } };
    },
  } as never);

  const planner = new Planner();
  const pm = new PermissionManager();
  const agent = new Agent({ logger, tools, permissions: pm });
  const llm = new MockLLMProvider({ defaultResponse: "Respuesta." });
  const assistant = new Assistant({ config, logger, llm, users, sessions, memory, tools, permissions: pm, pronunciation: pron, webResearch: research, browser, planner, agent });
  return { assistant, agent, browser, base, sessions };
}

describe("FASE 8 — Advanced Agent §36 §37", () => {
  it("multi-step: investiga tres laptops → agent executes isolated per user", async () => {
    const { assistant, agent, base } = makeAssistant();
    await assistant.handleText("EV, soy Alex");
    const res = await assistant.handleText("EV, investiga tres laptops para programación, compara precios y déjame abiertas las páginas.");
    expect(res.usedTool).toBe("agent");
    expect(res.text).toContain("TaskId:");
    expect(res.text).toContain("investiga tres laptops");

    // Agent should have task for alex only
    const tasks = agent.listTasks("alex");
    expect(tasks.length).toBe(1);
    expect(tasks[0]!.userId).toBe("alex");
    expect(tasks[0]!.status).toBe("completed");
    expect(agent.listTasks("sam").length).toBe(0);

    // Sam's separate task
    await assistant.handleText("EV, cambia a Sam");
    const res2 = await assistant.handleText("EV, investiga tres laptops para programación, compara precios y déjame abiertas las páginas.");
    expect(res2.usedTool).toBe("agent");
    expect(agent.listTasks("sam").length).toBe(1);
    expect(agent.listTasks("alex").length).toBe(1); // still 1

    fs.rmSync(base, { recursive: true, force: true });
  });

  it("task ownership prevents cross-user contamination (§37)", async () => {
    const { assistant, agent, base } = makeAssistant();
    await assistant.handleText("EV, soy Alex");
    const res = await assistant.handleText("EV, investiga tres laptops para programación, compara precios y déjame abiertas las páginas.");
    const taskId = res.text.match(/TaskId:\s*([a-f0-9-]+)/i)?.[1];
    expect(taskId).toBeDefined();
    // Sam cannot cancel Alex's task
    await assistant.handleText("EV, cambia a Sam");
    expect(() => agent.cancel(taskId!, "sam")).toThrow(/FORBIDDEN/);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("cancellation via EV, cancela", async () => {
    const { assistant, agent, base } = makeAssistant();
    // Create a long task manually and cancel before execute
    const planner = new Planner();
    const plan = planner.plan("investiga tres laptops para programación, compara precios y déjame abiertas las páginas.", "alex");
    const task = agent.createTask("alex", plan);
    expect(agent.cancel(task.taskId, "alex")).toBe(true);
    expect(agent.getTask(task.taskId)?.status).toBe("cancelled");
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("single step goes to LLM, not agent", async () => {
    const { assistant, agent, base } = makeAssistant();
    await assistant.handleText("EV, soy Sam");
    const before = agent.listTasks("sam").length;
    await assistant.handleText("hola EV, ¿cómo estás?");
    expect(agent.listTasks("sam").length).toBe(before); // no new task
    fs.rmSync(base, { recursive: true, force: true });
  });
});
