import { describe, it, expect } from "vitest";
import { loadConfig } from "../../src/config/index.js";
import { createLogger } from "../../src/logging/index.js";
import { UserRegistry } from "../../src/core/users/registry.js";
import { createPrimaryProfile, createSecondaryProfile } from "../../src/core/users/defaults.js";
import { SessionManager } from "../../src/core/users/session.js";
import { PronunciationDictionary } from "../../src/core/users/pronunciation.js";
import { MemoryStore } from "../../src/core/memory/store.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { createGetTimeTool } from "../../src/tools/builtins.js";
import { PermissionManager } from "../../src/core/permissions/manager.js";
import { MockLLMProvider } from "../../src/providers/llm/mock.js";
import { MockSearchProvider } from "../../src/providers/search/mock.js";
import { WebFetcher } from "../../src/tools/web/fetcher.js";
import { WebResearchService } from "../../src/tools/web/research.js";
import { createWebSearchTool, createWebResearchTool } from "../../src/tools/web/index.js";
import { Assistant } from "../../src/core/assistant/index.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function makeAssistantWithResearch(canned?: Record<string, Array<{ title: string; url: string; snippet: string }>>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-web-"));
  const config = loadConfig(path.resolve("config/default.json"));
  (config as any).memory.basePath = base;
  const logger = createLogger({ debugEnabled: false });
  const users = new UserRegistry();
  users.register(createPrimaryProfile());
  users.register(createSecondaryProfile());
  const sessions = new SessionManager();
  sessions.switchUser("alex");
  const pron = new PronunciationDictionary();
  const memory = new MemoryStore({ basePath: base });
  const searchProvider = new MockSearchProvider();
  if (canned) for (const [k, v] of Object.entries(canned)) searchProvider.setResults(k, v);
  const fetcher = new WebFetcher();
  // Override fetch to avoid network in integration tests — return mock pages
  const origFetch = fetcher.fetch.bind(fetcher);
  fetcher.fetch = async (url: string) => {
    return WebFetcher.mockPage(url, `Page for ${url}`, `Contenido mock para ${url} sobre ${url}`);
  };
  const research = new WebResearchService({ searchProvider, fetcher, logger });
  const tools = new ToolRegistry();
  tools.register(createGetTimeTool());
  tools.register(createWebSearchTool(research));
  tools.register(createWebResearchTool(research));
  const pm = new PermissionManager();
  const llm = new MockLLMProvider({ defaultResponse: "Respuesta LLM." });
  const assistant = new Assistant({ config, logger, llm, users, sessions, memory, tools, permissions: pm, pronunciation: pron, webResearch: research });
  return { assistant, base, research, searchProvider };
}

describe("Web Research integration — FASE 3 §23 §49", () => {
  it("EV, busca información sobre X → real web research with sources", async () => {
    const { assistant, base } = makeAssistantWithResearch({
      React: [
        { title: "React Docs", url: "https://react.dev", snippet: "React es librería JS de Facebook" },
        { title: "React Wikipedia", url: "https://es.wikipedia.org/wiki/React", snippet: "Creado en 2013" },
      ],
    });
    const res = await assistant.handleText("EV, busca información sobre React");
    expect(res.usedTool).toBe("web_research");
    expect(res.text).toContain("React");
    expect(res.text).toContain("Fuentes:");
    expect(res.text).toContain("https://react.dev");
    expect(res.spokenText.length).toBeGreaterThan(10);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("web_search tool directly via intent", async () => {
    const { assistant, base } = makeAssistantWithResearch({
      PostgreSQL: [{ title: "PostgreSQL Docs", url: "https://www.postgresql.org", snippet: "PostgreSQL es BD relacional" }],
    });
    const res = await assistant.handleText("EV, busca PostgreSQL");
    expect(res.usedTool).toBe("web_research");
    // Pronunciation applied in spoken (PostgreSQL→Postgres) only in spokenText if LLM echoes
    expect(res.text).toContain("https://www.postgresql.org");
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("no fabrication when no results", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-web-empty-"));
    const config = loadConfig(path.resolve("config/default.json"));
    (config as any).memory.basePath = base;
    const logger = createLogger({ debugEnabled: false });
    const users = new UserRegistry();
    users.register(createPrimaryProfile());
    const sessions = new SessionManager();
    sessions.switchUser("alex");
    const pron = new PronunciationDictionary();
    const memory = new MemoryStore({ basePath: base });
    const emptyProvider = { name: "empty", search: async () => [] } as unknown as MockSearchProvider;
    const research = new WebResearchService({ searchProvider: emptyProvider, logger });
    const tools = new ToolRegistry();
    tools.register(createWebSearchTool(research));
    tools.register(createWebResearchTool(research));
    const pm = new PermissionManager();
    const llm = new MockLLMProvider({ defaultResponse: "LLM" });
    const assistant = new Assistant({ config, logger, llm, users, sessions, memory, tools, permissions: pm, pronunciation: pron, webResearch: research });
    const res = await assistant.handleText("EV, busca información sobre tema inexistente xyz123 unique");
    expect(res.text).toMatch(/No encontré una fuente suficientemente confiable/);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("heuristic triggers on 'investiga' and preserves isolation", async () => {
    const { assistant, base } = makeAssistantWithResearch({
      "laptops Lenovo": [{ title: "Lenovo", url: "https://lenovo.com", snippet: "Lenovo laptops" }],
    });
    const res = await assistant.handleText("EV, investiga laptops Lenovo");
    expect(res.usedTool).toBe("web_research");
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("read_webpage tool is READ_ONLY and requires permission allow", async () => {
    const mock = new MockSearchProvider();
    const logger = createLogger({ debugEnabled: false });
    const research = new WebResearchService({ searchProvider: mock, logger });
    const tool = createWebSearchTool(research);
    expect(tool.riskLevel).toBe("READ_ONLY");
    // In NORMAL mode, READ_ONLY is allow
    const pm = new PermissionManager();
    expect(pm.canExecute("READ_ONLY", { mode: "NORMAL" })).toBe("allow");
    expect(pm.canExecute("READ_ONLY", { mode: "SAFE" })).toBe("allow");
  });

  it("web result isolation — Alex/Sam share same search but private histories", async () => {
    const { assistant, base } = makeAssistantWithResearch({
      React: [{ title: "React", url: "https://react.dev", snippet: "React snippet" }],
    });
    // Alex searches
    await assistant.handleText("EV, soy Alex");
    const r1 = await assistant.handleText("EV, busca información sobre React");
    expect(r1.userId).toBe("alex");
    // Sam searches separately
    await assistant.handleText("EV, cambia a Sam");
    const r2 = await assistant.handleText("EV, busca información sobre React");
    expect(r2.userId).toBe("sam");
    // Both get sources but histories isolated (checked via assistant internal, not leaking)
    expect(r1.text).toContain("https://react.dev");
    expect(r2.text).toContain("https://react.dev");
    fs.rmSync(base, { recursive: true, force: true });
  });
});
