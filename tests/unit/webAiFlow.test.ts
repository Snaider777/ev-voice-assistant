import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Assistant } from "../../src/core/assistant/index.js";
import { UserRegistry } from "../../src/core/users/registry.js";
import { createPrimaryProfile } from "../../src/core/users/defaults.js";
import { SessionManager } from "../../src/core/users/session.js";
import { PronunciationDictionary } from "../../src/core/users/pronunciation.js";
import { MemoryStore } from "../../src/core/memory/store.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { PermissionManager } from "../../src/core/permissions/manager.js";
import { MockLLMProvider } from "../../src/providers/llm/mock.js";
import { MockBrowserService } from "../../src/tools/browser/mock.js";
import { createLogger } from "../../src/logging/index.js";
import { loadConfig } from "../../src/config/index.js";
import { Allowlist } from "../../src/security/allowlist.js";
import { PlaywrightBrowserService } from "../../src/tools/browser/playwright.js";
import { createBrowserTools } from "../../src/tools/browser/tools.js";
import { createGetTimeTool } from "../../src/tools/builtins.js";

const memoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-test-"));
afterAll(() => fs.rmSync(memoryDir, { recursive: true, force: true }));

describe("Integración de Gemini y ChatGPT en Brave (Prompt Drafting & Sending)", () => {
  let assistant: Assistant;
  let mockBrowser: MockBrowserService;
  let sessions: SessionManager;
  let tools: ToolRegistry;

  beforeEach(() => {
    const config = loadConfig();
    const logger = createLogger({ debugEnabled: false, prefix: "test" });
    const users = new UserRegistry();
    users.register(createPrimaryProfile());

    sessions = new SessionManager();
    sessions.switchUser("alex");

    const pronunciation = new PronunciationDictionary();
    const memory = new MemoryStore({ basePath: memoryDir });
    tools = new ToolRegistry();
    const permissions = new PermissionManager();
    const llm = new MockLLMProvider();
    mockBrowser = new MockBrowserService();
    const allowlist = new Allowlist();

    tools.register(createGetTimeTool());
    const browserTools = createBrowserTools(mockBrowser, () => sessions.getActiveUserId());
    for (const t of Object.values(browserTools)) tools.register(t as never);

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
      browser: mockBrowser,
      allowlist,
    });
  });

  it("garantiza que PlaywrightBrowserService configure ChatGPT, Gemini y Spotify sobre Brave", () => {
    const playwrightService = new PlaywrightBrowserService();
    expect(playwrightService.getBrowserName()).toBe("Brave");
    expect(playwrightService.getBraveController()).toBeDefined();
    expect(playwrightService.getSpotify()).toBeDefined();
    expect(playwrightService.getChatGPTAdapter()).toBeDefined();
    expect(playwrightService.getGeminiAdapter()).toBeDefined();
  });

  it("abre Gemini en la cuenta configurada", async () => {
    const res = await assistant.handleText("EV, abre gemini");
    expect(res.text).toContain("Gemini");
    expect(res.text).not.toMatch(/Edge/);
  });

  it("abre Gemini aunque se pida otra cuenta (solo hay una configurada)", async () => {
    const res = await assistant.handleText("EV, abre gemini en mi segunda cuenta");
    expect(res.text).toContain("Gemini");
  });

  it("abre ChatGPT con sesión activa", async () => {
    const res = await assistant.handleText("EV, abre chatgpt");
    expect(res.text).toContain("ChatGPT");
    expect(res.text).not.toMatch(/sesión iniciada/);
  });

  it("permite redactar, editar y enviar prompt en Gemini con envío directo por confirmación natural", async () => {
    // 1. Iniciar redacción directa
    const res1 = await assistant.handleText("EV, escribe en gemini: analiza esta consulta sql");
    expect(res1.text).toContain("Gemini");
    expect(res1.text).toContain("analiza esta consulta sql");
    const session = assistant.getPromptSession("alex");
    expect(session.getMode()).toBe("DRAFT");
    expect(session.getText()).toBe("analiza esta consulta sql");

    // 2. Dictado continuo / Agregar texto
    const res2 = await assistant.handleText("agrega que optimice los índices");
    expect(session.getText()).toContain("analiza esta consulta sql");
    expect(session.getText()).toContain("que optimice los índices");
    expect(res2.text).toContain("¿Quieres agregar algo más, editarlo o que lo envíe?");

    // 3. Edición: Reemplazar
    const res3 = await assistant.handleText("reemplaza consulta por procedimiento");
    expect(session.getText()).toContain("procedimiento sql");
    expect(res3.text).toContain("Reemplacé");

    // 4. Edición: Borrar palabras
    await assistant.handleText("borra las últimas dos palabras");
    expect(session.getText()).not.toContain("los índices");

    // 5. Enviar con orden natural ("envíalo" o "sí")
    const resSend = await assistant.handleText("envíalo");
    expect(resSend.text).toContain("Listo, envié el prompt a Gemini");
    expect(session.getMode()).toBe("COMMAND");
    expect(session.getText()).toBe("");
  });

  it("permite enviar inmediatamente cuando el usuario dice 'sí' al preguntar EV si lo envía", async () => {
    await assistant.handleText("EV, escribe en chatgpt: explica microservicios");
    const session = assistant.getPromptSession("alex");
    expect(session.getMode()).toBe("DRAFT");

    // Usuario responde simplemente "sí"
    const resSend = await assistant.handleText("sí");
    expect(resSend.text).toContain("Listo, envié el prompt a ChatGPT");
    expect(session.getMode()).toBe("COMMAND");
    expect(session.getText()).toBe("");
  });

  it("permite borrar todo el borrador y colocar nuevo texto", async () => {
    await assistant.handleText("EV, escribe en gemini: texto inicial erróneo");
    const session = assistant.getPromptSession("alex");
    expect(session.getText()).toBe("texto inicial erróneo");

    const resClear = await assistant.handleText("borra todo eso y coloca lo siguiente: cómo funciona docker");
    expect(session.getText()).toBe("cómo funciona docker");
    expect(resClear.text).toContain("cómo funciona docker");

    await assistant.handleText("envíalo");
    expect(session.getMode()).toBe("COMMAND");
  });

  it("escapa del modo borrador si el usuario da una orden de otra herramienta", async () => {
    await assistant.handleText("EV, escribe en gemini: borrador pendiente");
    const session = assistant.getPromptSession("alex");
    expect(session.getMode()).toBe("DRAFT");

    // Usuario pide la hora en lugar de seguir dictando
    const resTime = await assistant.handleText("EV, qué hora es");
    expect(resTime.usedTool).toBe("get_time");
    // Se salió del modo DRAFT
    expect(session.getMode()).toBe("COMMAND");
  });
});
