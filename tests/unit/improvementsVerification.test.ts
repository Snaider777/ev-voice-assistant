import { createFakeSpawn } from "../helpers/fakeSpawn.js";
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Assistant } from "../../src/core/assistant/index.js";
import { UserRegistry } from "../../src/core/users/registry.js";
import { createPrimaryProfile, createSecondaryProfile } from "../../src/core/users/defaults.js";
import { SessionManager } from "../../src/core/users/session.js";
import { PronunciationDictionary } from "../../src/core/users/pronunciation.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { PermissionManager } from "../../src/core/permissions/manager.js";
import { createGetTimeTool } from "../../src/tools/builtins.js";
import { MockLLMProvider } from "../../src/providers/llm/mock.js";
import { MemoryStore } from "../../src/core/memory/store.js";
import { createLogger } from "../../src/logging/index.js";
import { Allowlist } from "../../src/security/allowlist.js";
import { createFilesystemTools } from "../../src/tools/filesystem/tools.js";
import { createAntigravityTools } from "../../src/tools/antigravity/tools.js";
import { MockBrowserService } from "../../src/tools/browser/mock.js";
import type { AppConfig } from "../../src/config/index.js";

const memoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-test-"));
// Never the real conversations of whoever runs the tests
const brainPath = path.join(memoryDir, "brain");
const logs = path.join(brainPath, "sesion-1", ".system_generated", "logs");
fs.mkdirSync(logs, { recursive: true });
fs.writeFileSync(path.join(logs, "transcript.jsonl"), JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Listo el endpoint." }));
afterAll(() => fs.rmSync(memoryDir, { recursive: true, force: true }));

const mockConfig = {
  llm: { provider: "mock", model: "mock-model" },
  stt: { provider: "mock" },
  tts: { provider: "mock", voice: "default", speed: 1, pitch: 1, volume: 1 },
  wakeWord: { phrases: ["EV"], sensitivity: 0.5 },
  browser: { profileBase: "./data/browser", allowPersonalBrowser: true },
  permissions: { defaultMode: "NORMAL" },
  search: { provider: "mock", apiKey: null },
  memory: { enabled: true, basePath: memoryDir },
  language: "es",
  debugLogging: false,
  autoStart: false,
  users: ["alex", "sam"],
  geminiAccounts: [
    { id: "gemini-primary", label: "primera", accountIndex: 2, url: "https://gemini.google.com/u/2/app" },
    { id: "gemini-secondary", label: "segunda", accountIndex: 3, url: "https://gemini.google.com/u/3/app" },
  ],
} as unknown as AppConfig;

describe("Improvements Verification — Conversation, Edge, Antigravity, Time & Files", () => {
  let assistant: Assistant;
  let browser: MockBrowserService;

  beforeEach(() => {
    const logger = createLogger({ debugEnabled: false, prefix: "test" });
    const users = new UserRegistry();
    users.register(createPrimaryProfile());
    users.register(createSecondaryProfile());
    const sessions = new SessionManager();
    sessions.switchUser("alex");

    const tools = new ToolRegistry();
    tools.register(createGetTimeTool());

    const allowlist = new Allowlist([process.cwd()]);
    // A temporary home: the search never looks at real files
    const fsTools = createFilesystemTools(allowlist, { homeDir: memoryDir, projectRoot: memoryDir, platform: "win32" });
    for (const t of Object.values(fsTools)) tools.register(t as any);

    const antigravityTools = createAntigravityTools(allowlist, { brainPath, spawnImpl: createFakeSpawn().spawnImpl });
    for (const t of Object.values(antigravityTools)) tools.register(t as any);

    browser = new MockBrowserService();

    assistant = new Assistant({
      config: mockConfig,
      logger,
      llm: new MockLLMProvider(),
      users,
      sessions,
      memory: new MemoryStore({ basePath: memoryDir }),
      tools,
      permissions: new PermissionManager(),
      pronunciation: new PronunciationDictionary(),
      browser,
    });
  });

  describe("Time and Date Handling", () => {
    it("responds with natural local time for various query phrases", async () => {
      const phrases = [
        "dime la hora",
        "qué hora es",
        "qué horas son",
        "tienes la hora",
        "la hora",
        "hora",
      ];
      for (const phrase of phrases) {
        const res = await assistant.handleText(phrase);
        expect(res.usedTool).toBe("get_time");
        expect(res.text).toMatch(/(?:Son las|Es la) \d{1,2}:\d{2}\s*(?:a\.\s*m\.|p\.\s*m\.)/i);
      }
    });

    it("responds with current day, month, and year correctly", async () => {
      const resDay = await assistant.handleText("qué día es hoy");
      expect(resDay.text).toContain("Hoy es");

      const resMonth = await assistant.handleText("en qué mes estamos");
      expect(resMonth.text).toContain("Estamos en el mes de");

      const resYear = await assistant.handleText("en qué año estamos");
      expect(resYear.text).toContain("Estamos en el año 202");
    });
  });

  describe("Fuzzy File Search without Dot Extension", () => {
    it("recognizes search for files without mandatory dot extension", async () => {
      const res = await assistant.handleText("busca el archivo package");
      expect(res.usedTool).toBe("search_files_fuzzy");
    });

    it("recognizes search for documents with folder specification", async () => {
      const res = await assistant.handleText("busca el documento tsconfig en la carpeta src");
      expect(res.usedTool).toBe("search_files_fuzzy");
    });
  });

  describe("Antigravity IDE Integration", () => {
    it("detects opening Antigravity IDE and reports status", async () => {
      const res = await assistant.handleText("abre Antigravity");
      expect(res.usedTool).toBe("open_antigravity_project");
      expect(res.text).toMatch(/Antigravity|Google Antigravity/i);
    });

    it("detects checking if Antigravity is open", async () => {
      const res = await assistant.handleText("revisa si Antigravity está abierto");
      expect(res.usedTool).toBe("open_antigravity_project");
    });

    it("detects listing Antigravity sessions", async () => {
      const res = await assistant.handleText("revisa las sesiones de Antigravity");
      expect(res.usedTool).toBe("list_antigravity_sessions");
    });

    it("detects reading Antigravity response or chat", async () => {
      const res = await assistant.handleText("qué dice Antigravity");
      expect(res.usedTool).toBe("read_antigravity_response");
    });
  });

  describe("Direct Prompt Writing & Advisory for Gemini & ChatGPT", () => {
    it("allows direct inline prompt writing to Gemini", async () => {
      const res = await assistant.handleText("escribe en gemini: genera un endpoint en Express");
      expect(res.text).toContain('Escribí en Gemini: "genera un endpoint en Express"');
      const session = assistant.getPromptSession("alex");
      expect(session.getMode()).toBe("DRAFT");
      expect(session.getTargetAI()).toBe("gemini");
      expect(session.getText()).toBe("genera un endpoint en Express");
    });

    it("allows direct inline prompt writing to ChatGPT", async () => {
      const res = await assistant.handleText("escribe en chatgpt: explica la arquitectura de microservicios");
      expect(res.text).toContain('Escribí en ChatGPT: "explica la arquitectura de microservicios"');
      const session = assistant.getPromptSession("alex");
      expect(session.getMode()).toBe("DRAFT");
      expect(session.getTargetAI()).toBe("chatgpt");
      expect(session.getText()).toBe("explica la arquitectura de microservicios");
    });

    it("activates advisory mode with flexible phrasing for Gemini", async () => {
      const res = await assistant.handleText("ayúdame con un prompt para gemini");
      expect(res.text).toContain("preparar el prompt para Gemini");
      const session = assistant.getPromptSession("alex");
      expect(session.getMode()).toBe("ADVISORY");
      expect(session.getTargetAI()).toBe("gemini");
    });

    it("allows immediate command escape from DRAFT mode to open Antigravity", async () => {
      // 1. Iniciar redacción en Gemini
      await assistant.handleText("escribe en gemini: genera un test con vitest");
      const session = assistant.getPromptSession("alex");
      expect(session.getMode()).toBe("DRAFT");
      expect(session.getText()).toBe("genera un test con vitest");

      // 2. Usuario dice un comando sin quedar atrapado en el borrador
      const res = await assistant.handleText("abre Antigravity");
      expect(res.usedTool).toBe("open_antigravity_project");
      expect(session.getMode()).toBe("COMMAND");
      // El borrador anterior no fue corrompido con el comando
      expect(session.getText()).toBe("genera un test con vitest");
    });

    it("allows immediate command escape from DRAFT mode to check time", async () => {
      await assistant.handleText("escribe en chatgpt: resume este código");
      const session = assistant.getPromptSession("alex");
      expect(session.getMode()).toBe("DRAFT");

      const res = await assistant.handleText("qué hora es");
      expect(res.usedTool).toBe("get_time");
      expect(session.getMode()).toBe("COMMAND");
    });

    it("allows natural exit from DRAFT mode preserving the drafted prompt", async () => {
      await assistant.handleText("escribe en gemini: crea un script en bash");
      const session = assistant.getPromptSession("alex");
      expect(session.getMode()).toBe("DRAFT");

      const exitRes = await assistant.handleText("ya terminé");
      expect(exitRes.text).toContain("Listo, salí del modo de redacción");
      expect(exitRes.text).toContain("crea un script en bash");
      expect(session.getMode()).toBe("COMMAND");
      expect(session.getText()).toBe("crea un script en bash");
    });
  });
});
