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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function makeAssistant() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-sqlite-assist-"));
  const config = loadConfig(path.resolve("config/default.json"));
  (config as any).memory.basePath = base;
  const logger = createLogger({ debugEnabled: false });
  const users = new UserRegistry();
  users.register(createPrimaryProfile());
  users.register(createSecondaryProfile());
  const sessions = new SessionManager();
  const pron = new PronunciationDictionary();
  const memory = new SQLiteMemoryStore({ basePath: base });
  const tools = new ToolRegistry();
  tools.register(createGetTimeTool());
  const pm = new PermissionManager();
  const llm = new MockLLMProvider({ defaultResponse: "Respuesta." });
  const assistant = new Assistant({ config, logger, llm, users, sessions, memory, tools, permissions: pm, pronunciation: pron });
  return { assistant, memory, base };
}

describe("SQLite Assistant integration — FASE 6 §29", () => {
  it("Alex stores, Sam cannot see (SQLite)", async () => {
    const { assistant, base } = makeAssistant();
    await assistant.handleText("EV, soy Alex");
    await assistant.handleText("EV, recuerda que prefiero respuestas técnicas y cortas");
    let res = await assistant.handleText("EV, ¿qué recuerdas de mí?");
    expect(res.text).toContain("técnicas y cortas");
    await assistant.handleText("EV, cambia a Sam");
    res = await assistant.handleText("EV, ¿qué recuerdas de mí?");
    expect(res.text).not.toContain("técnicas y cortas");
    expect(res.text).toMatch(/No tengo recuerdos/);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("persist across reload (SQLite file)", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-sqlite-persist-"));
    const config = loadConfig(path.resolve("config/default.json"));
    (config as any).memory.basePath = base;
    const logger = createLogger({ debugEnabled: false });
    const users = new UserRegistry();
    users.register(createPrimaryProfile());
    const sessions = new SessionManager();
    sessions.switchUser("alex");
    const pron = new PronunciationDictionary();
    const memory = new SQLiteMemoryStore({ basePath: base });
    await memory.load();
    await memory.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "persist me" });

    // Simulate restart
    const memory2 = new SQLiteMemoryStore({ basePath: base });
    await memory2.load();
    expect(memory2.recallForUser("alex").some((e) => e.content.includes("persist me"))).toBe(true);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("borra toda mi memoria via SQLite", async () => {
    const { assistant, memory, base } = makeAssistant();
    await assistant.handleText("EV, soy Alex");
    await assistant.handleText("EV, recuerda que prefiero A");
    await assistant.handleText("EV, recuerda que prefiero B");
    expect(memory.recallForUser("alex").length).toBe(2);
    // Deleting everything cannot be undone, so EV asks first
    const res = await assistant.handleText("EV, borra toda mi memoria");
    expect(res.text).toMatch(/2 recuerdos.*¿Los borro\?/);
    expect(memory.recallForUser("alex").length).toBe(2);
    await assistant.handleText("Sí");
    expect(memory.recallForUser("alex").length).toBe(0);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("shared memory via SQLite visible to both", async () => {
    const { assistant, base } = makeAssistant();
    await assistant.handleText("EV, soy Alex");
    await assistant.handleText("EV, recuerda esto para los dos: reunion viernes 10am");
    await assistant.handleText("EV, cambia a Sam");
    const res = await assistant.handleText("EV, ¿qué recuerdas de mí?");
    expect(res.text).toContain("reunion viernes");
    fs.rmSync(base, { recursive: true, force: true });
  });
});
