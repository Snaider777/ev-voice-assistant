import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";

// Nunca abrir ventanas reales durante los tests: se intercepta spawn (explorer.exe).
const spawnMock = vi.fn(() => ({ unref: () => {}, on: () => {}, pid: 1234 }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: spawnMock, default: { ...actual, spawn: spawnMock } };
});

const { Assistant } = await import("../../src/core/assistant/index.js");
const { UserRegistry } = await import("../../src/core/users/registry.js");
const { createPrimaryProfile } = await import("../../src/core/users/defaults.js");
const { SessionManager } = await import("../../src/core/users/session.js");
const { PronunciationDictionary } = await import("../../src/core/users/pronunciation.js");
const { MemoryStore } = await import("../../src/core/memory/store.js");
const { ToolRegistry } = await import("../../src/tools/registry.js");
const { PermissionManager } = await import("../../src/core/permissions/manager.js");
const { MockLLMProvider } = await import("../../src/providers/llm/mock.js");
const { MockBrowserService } = await import("../../src/tools/browser/mock.js");
const { createLogger } = await import("../../src/logging/index.js");
const { loadConfig } = await import("../../src/config/index.js");
const { Allowlist } = await import("../../src/security/allowlist.js");
const { createFilesystemTools } = await import("../../src/tools/filesystem/tools.js");
const { createDefaultSystemState } = await import("../../src/tools/system/tools.js");

/**
 * Flujo conversacional de búsqueda/apertura de archivos con una carpeta de usuario temporal
 * (antes dependía de archivos reales en Descargas y abría ventanas durante los tests).
 */
describe("Flujo conversacional de búsqueda y apertura de archivos", () => {
  let assistant: InstanceType<typeof Assistant>;
  let home: string;

  const spawnedArgs = () => spawnMock.mock.calls.map((c) => JSON.stringify(c)).join("\n");

  beforeEach(() => {
    spawnMock.mockClear();
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ev-home-"));
    const downloads = path.join(home, "Downloads");
    fs.mkdirSync(downloads, { recursive: true });
    fs.mkdirSync(path.join(home, "Documents"), { recursive: true });
    fs.writeFileSync(path.join(downloads, "segundo parcial quimica .pdf"), "pdf");
    fs.writeFileSync(path.join(downloads, "SegundoParcial_Juan_Lopez.pdf"), "pdf");
    fs.writeFileSync(path.join(downloads, "puntoparcial.sql"), "sql");
    fs.writeFileSync(path.join(home, "Documents", "notas de clase.docx"), "docx");

    const config = loadConfig();
    const users = new UserRegistry();
    users.register(createPrimaryProfile());
    const sessions = new SessionManager();
    sessions.switchUser("alex");
    const tools = new ToolRegistry();
    const allowlist = new Allowlist({ allowedRoots: [home] });
    const fsTools = createFilesystemTools(allowlist, { homeDir: home, projectRoot: home, platform: "win32" });
    for (const t of Object.values(fsTools)) tools.register(t as never);

    assistant = new Assistant({
      config,
      logger: createLogger({ debugEnabled: false, prefix: "test" }),
      llm: new MockLLMProvider(),
      users,
      sessions,
      memory: new MemoryStore({ basePath: path.join(home, "memory") }),
      tools,
      permissions: new PermissionManager(),
      pronunciation: new PronunciationDictionary(),
      browser: new MockBrowserService(path.join(home, "browser")),
      allowlist,
      systemState: createDefaultSystemState(),
    });
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("busca por nombre parcial, recuerda los resultados y explica cómo abrirlo", async () => {
    const res1 = await assistant.handleText("EV, busca el archivo segundo parcial quimica");
    expect(res1.usedTool).toBe("search_files_fuzzy");
    expect(res1.text).toContain("segundo parcial quimica .pdf");

    const stored = assistant.getLastFoundFiles("alex");
    expect(stored.length).toBeGreaterThan(0);
    expect(stored[0]?.name).toBe("segundo parcial quimica .pdf");

    const res2 = await assistant.handleText("qué opciones hay para abrirlo");
    expect(res2.text).toContain("visor de PDF predeterminado");

    const res3 = await assistant.handleText("ábrelo");
    expect(res3.usedTool).toBe("open_file");
    expect(res3.text).toContain("segundo parcial quimica .pdf");
    expect(spawnedArgs()).toContain("segundo parcial quimica .pdf");
    expect(spawnMock.mock.calls[0]?.[0]).toBe("explorer.exe");
  });

  it("abre un archivo directamente por voz ('abre segundo parcial quimica')", async () => {
    const res = await assistant.handleText("EV, abre segundo parcial quimica");
    expect(res.usedTool).toBe("open_file");
    expect(res.text).toContain("segundo parcial quimica .pdf");
    expect(spawnedArgs()).toContain("segundo parcial quimica .pdf");
  });

  it("permite elegir por ordinal ('abre el segundo')", async () => {
    await assistant.handleText("EV, busca el archivo segundo parcial quimica");
    const res = await assistant.handleText("abre el segundo");
    expect(res.usedTool).toBe("open_file");
    expect(res.text).toContain("SegundoParcial_Juan_Lopez.pdf");
    expect(spawnedArgs()).toContain("SegundoParcial_Juan_Lopez.pdf");
  });

  it("muestra el archivo encontrado en el Explorador", async () => {
    await assistant.handleText("EV, busca el archivo segundo parcial quimica");
    const res = await assistant.handleText("muéstralo en el explorador");
    expect(res.usedTool).toBe("reveal_in_explorer");
    expect(spawnedArgs()).toMatch(/\/select,/);
    expect(spawnedArgs()).toContain("segundo parcial quimica .pdf");
  });

  it("entiende el tipo de archivo y la carpeta ('busca el pdf ... en descargas')", async () => {
    const res = await assistant.handleText("EV, busca el pdf de Juan en descargas");
    expect(res.usedTool).toBe("search_files_fuzzy");
    expect(res.text).toContain("SegundoParcial_Juan_Lopez.pdf");
    expect(res.text).not.toContain("puntoparcial.sql");
  });

  it("abre carpetas del usuario por nombre ('abre la carpeta descargas')", async () => {
    const res = await assistant.handleText("EV, abre la carpeta descargas");
    expect(res.usedTool).toBe("open_user_folder");
    expect(spawnedArgs()).toContain("Downloads");
  });
});
