import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Assistant } from "../../src/core/assistant/index.js";
import { UserRegistry } from "../../src/core/users/registry.js";
import { createPrimaryProfile, createSecondaryProfile } from "../../src/core/users/defaults.js";
import { SessionManager } from "../../src/core/users/session.js";
import { PronunciationDictionary } from "../../src/core/users/pronunciation.js";
import { MemoryStore } from "../../src/core/memory/store.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { PermissionManager } from "../../src/core/permissions/manager.js";
import { MockLLMProvider } from "../../src/providers/llm/mock.js";
import { MockBrowserService } from "../../src/tools/browser/mock.js";
import { createLogger } from "../../src/logging/index.js";
import { loadConfig } from "../../src/config/index.js";

const memoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-test-"));
afterAll(() => fs.rmSync(memoryDir, { recursive: true, force: true }));

describe("Assistant — AI Web Integration Intents & Drafting", () => {
  let assistant: Assistant;
  let sessions: SessionManager;
  let browser: MockBrowserService;

  beforeEach(() => {
    const config = loadConfig();
    const logger = createLogger({ debugEnabled: false, prefix: "test" });
    const users = new UserRegistry();
    users.register(createPrimaryProfile());
    users.register(createSecondaryProfile());

    sessions = new SessionManager();
    sessions.switchUser("alex");

    const pronunciation = new PronunciationDictionary();
    const memory = new MemoryStore({ basePath: memoryDir });
    const tools = new ToolRegistry();
    const permissions = new PermissionManager();
    const llm = new MockLLMProvider();
    browser = new MockBrowserService();

    assistant = new Assistant({
      config,
      logger,
      llm,
      users,
      sessions,
      memory,
      tools,
      permissions,
      pronunciation,
      browser,
    });
  });

  describe("Browser Intent Detection for ChatGPT and Gemini", () => {
    it("detects opening ChatGPT", () => {
      const intent = (assistant as any).detectBrowserIntent("EV, abre ChatGPT");
      expect(intent?.action).toBe("open_chatgpt");
    });

    it("detects opening ChatGPT and creating new chat", () => {
      const intent = (assistant as any).detectBrowserIntent("EV, abre ChatGPT y crea un chat nuevo");
      expect(intent?.action).toBe("chatgpt_new_chat");
    });

    it("detects search in ChatGPT", () => {
      const intent = (assistant as any).detectBrowserIntent("EV, busca la conversación sobre el proyecto POA en ChatGPT");
      expect(intent?.action).toBe("chatgpt_search");
      expect(intent?.query).toBe("el proyecto POA");
    });

    it("detects Thinking controls in ChatGPT", () => {
      const onIntent = (assistant as any).detectBrowserIntent("EV, activa pensar");
      expect(onIntent?.action).toBe("chatgpt_thinking");
      expect(onIntent?.query).toBe("true");

      const offIntent = (assistant as any).detectBrowserIntent("EV, desactiva thinking");
      expect(offIntent?.action).toBe("chatgpt_thinking");
      expect(offIntent?.query).toBe("false");
    });

    it("detects opening Gemini account 1 by default", () => {
      const intent = (assistant as any).detectBrowserIntent("EV, abre Gemini");
      expect(intent?.action).toBe("open_gemini");
      expect(intent?.query).toBe("primera");
    });

    it("detects opening Gemini second account", () => {
      const intent = (assistant as any).detectBrowserIntent("EV, abre Gemini en la segunda cuenta");
      expect(intent?.action).toBe("open_gemini");
      expect(intent?.query).toBe("segunda");

      const numIntent = (assistant as any).detectBrowserIntent("EV, abre Gemini 2");
      expect(numIntent?.action).toBe("open_gemini");
      expect(numIntent?.query).toBe("segunda");
    });

    it("detects reading conversation intents", () => {
      const summaryIntent = (assistant as any).detectBrowserIntent("EV, qué dice esta conversación");
      expect(summaryIntent?.action).toBe("read_ai_conversation");
      expect(summaryIntent?.query).toBe("summary");

      const latestIntent = (assistant as any).detectBrowserIntent("EV, léeme el último mensaje");
      expect(latestIntent?.action).toBe("read_ai_conversation");
      expect(latestIntent?.query).toBe("latest");

      const fullIntent = (assistant as any).detectBrowserIntent("EV, léemela completa");
      expect(fullIntent?.action).toBe("read_ai_conversation");
      expect(fullIntent?.query).toBe("full");
    });
  });

  describe("Prompt Drafting Session Mode", () => {
    it("activates DRAFT_MODE and handles speech continuation", async () => {
      const r1 = await assistant.handleText("EV, quiero escribir un prompt para ChatGPT");
      expect(r1.text).toContain("Modo de redacción activado para chatgpt");

      const session = assistant.getPromptSession("alex");
      expect(session.getMode()).toBe("DRAFT");

      // Continuous dictation
      const r2 = await assistant.handleText("Quiero que revises mi código de React");
      expect(r2.text).toContain("Agregado al borrador");
      expect(session.getText()).toBe("Quiero que revises mi código de React");

      const r3 = await assistant.handleText("y encuentres el error del login.");
      expect(session.getText()).toBe("Quiero que revises mi código de React y encuentres el error del login.");
    });

    it("handles word deletion and parenthesis by voice", async () => {
      await assistant.handleText("EV, quiero escribir un prompt para Gemini");
      await assistant.handleText("Revisa el componente de login y no toques el backend");

      const session = assistant.getPromptSession("alex");
      expect(session.getText()).toContain("no toques el backend");

      // Delete last 2 words
      await assistant.handleText("borra las últimas dos palabras");
      expect(session.getText()).not.toContain("el backend");

      // Wrap in parentheses
      await assistant.handleText("pon esa parte entre paréntesis");
      expect(session.getText()).toContain("(");
    });

    it("cancels draft and returns to COMMAND_MODE", async () => {
      await assistant.handleText("EV, quiero escribir un prompt para ChatGPT");
      await assistant.handleText("Texto temporal");
      const session = assistant.getPromptSession("alex");
      expect(session.getMode()).toBe("DRAFT");

      const res = await assistant.handleText("cancela el borrador");
      expect(res.text).toContain("Borrador cancelado");
      expect(session.getMode()).toBe("COMMAND");
      expect(session.getText()).toBe("");
    });
  });
});
