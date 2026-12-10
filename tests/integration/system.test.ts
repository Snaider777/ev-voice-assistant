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
import { Allowlist } from "../../src/security/allowlist.js";
import { createFilesystemTools } from "../../src/tools/filesystem/tools.js";
import { createSystemTools, createDefaultSystemState } from "../../src/tools/system/tools.js";
import { MockSystemTray } from "../../src/tools/system/tray.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function makeAssistant() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-win-"));
  const config = loadConfig(path.resolve("config/default.json"));
  (config as any).memory.basePath = base;
  const logger = createLogger({ debugEnabled: false });
  const users = new UserRegistry();
  users.register(createPrimaryProfile());
  users.register(createSecondaryProfile());
  const sessions = new SessionManager();
  const pron = new PronunciationDictionary();
  const memory = new SQLiteMemoryStore({ basePath: base });
  const allowlist = new Allowlist({ allowedRoots: [base, path.resolve("data")] });
  const systemState = createDefaultSystemState();
  const tray = new MockSystemTray();
  const tools = new ToolRegistry();
  tools.register(createGetTimeTool());
  const fsTools = createFilesystemTools(allowlist);
  for (const t of Object.values(fsTools)) tools.register(t as never);
  const sysTools = createSystemTools(allowlist, systemState);
  for (const t of Object.values(sysTools)) tools.register(t as never);
  const pm = new PermissionManager();
  const llm = new MockLLMProvider({ defaultResponse: "Respuesta." });
  const assistant = new Assistant({ config, logger, llm, users, sessions, memory, tools, permissions: pm, pronunciation: pron, allowlist, systemState, systemTray: tray });
  return { assistant, base, systemState, tray, allowlist };
}

describe("FASE 7 — Windows Integration §28 §42", () => {
  it("EV, abre Visual Studio Code → launch_application (allowlist, MEDIUM asks)", async () => {
    const { assistant, systemState, base } = makeAssistant();
    await assistant.handleText("EV, soy Alex");
    let res = await assistant.handleText("EV, abre Visual Studio Code");
    // MEDIUM in NORMAL → ask
    expect(res.text).toContain("¿Confirmas?");
    res = await assistant.handleText("Sí");
    expect(systemState.lastApp).toBe("code");
    // Sam SAFE also asks
    await assistant.handleText("EV, cambia a Sam");
    res = await assistant.handleText("EV, abre Visual Studio Code");
    expect(res.text).toContain("¿Confirmas?");
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("EV, baja el volumen al 30% (NORMAL allows LOW)", async () => {
    const { assistant, systemState, base } = makeAssistant();
    await assistant.handleText("EV, soy Alex"); // NORMAL allows LOW without ask
    const res = await assistant.handleText("EV, baja el volumen al 30%");
    expect(res.usedTool).toBe("set_volume");
    expect(systemState.volume).toBe(30);
    // Sam SAFE will ask
    await assistant.handleText("EV, cambia a Sam");
    const res2 = await assistant.handleText("EV, baja el volumen al 30%");
    expect(res2.text).toContain("¿Confirmas?");
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("EV, crea un archivo llamado notas.txt (MEDIUM, allowlist)", async () => {
    const { assistant, base } = makeAssistant();
    await assistant.handleText("EV, soy Alex");
    // Alex NORMAL → MEDIUM asks, so first will ask confirmation
    let res = await assistant.handleText("EV, crea un archivo llamado notas.txt");
    expect(res.text).toContain("¿Confirmas?");
    // Confirm
    res = await assistant.handleText("Sí");
    expect(res.text).toContain("create_file");
    const created = path.join(base, "notas.txt"); // assistant maps to ./data/notas.txt → resolves under allowedRoots? Our allowlist includes base, so ./data/notas.txt may not be under base; but tmp base includes data? Actually path ./data/notas.txt resolves to project data, not tmp base. Our allowlist includes base and data, so both allowed.
    // Check file exists in project data or tmp
    const exists = fs.existsSync(created) || fs.existsSync(path.resolve("./data/notas.txt"));
    expect(exists).toBe(true);
    // Cleanup
    if (fs.existsSync(created)) fs.unlinkSync(created);
    if (fs.existsSync(path.resolve("./data/notas.txt"))) fs.unlinkSync(path.resolve("./data/notas.txt"));
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("filesystem blocked outside allowlist", async () => {
    const { assistant, base } = makeAssistant();
    await assistant.handleText("EV, soy Alex");
    // Try to create outside allowlist via direct tool would be blocked, but via assistant's intent it maps to ./data/ so safe
    // Direct tool test already covers block; here we ensure assistant doesn't allow traversal
    // "abre la carpeta X" abre carpetas reales del usuario (open_user_folder), siempre dentro de la allowlist.
    const intent = (assistant as any).detectSystemIntent("EV, abre mi carpeta de proyectos");
    expect(intent?.action).toBe("open_user_folder");
    // Una carpeta fuera de las raíces permitidas se rechaza antes de abrir nada.
    const res = await assistant.handleText("EV, abre la carpeta C:\\Windows\\System32");
    expect(res.usedTool).toBeUndefined();
    expect(res.text).toMatch(/No pude|no existe|no está permitid|PATH_NOT_ALLOWED|CARPETA/i);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("EV, pausar escucha / reanudar escucha via tray", async () => {
    const { assistant, tray, base } = makeAssistant();
    await assistant.handleText("EV, soy Alex");
    let res = await assistant.handleText("EV, pausa escucha");
    expect(tray.getStatus().isListening).toBe(false);
    expect(res.text).toContain("Pausé");
    res = await assistant.handleText("EV, reanuda escucha");
    expect(tray.getStatus().isListening).toBe(true);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("never exposes raw shell (§28)", async () => {
    const allowlist = new Allowlist();
    expect(allowlist.getAllowedApps()).not.toContain("cmd");
    expect(allowlist.getAllowedApps()).not.toContain("powershell");
    // Assistant should not have execute_any_command
    const { assistant } = makeAssistant();
    const names = (assistant as unknown as { tools: ToolRegistry }).tools.names();
    expect(names).not.toContain("execute_any_command");
    expect(names).not.toContain("execute_system_command");
  });
});
