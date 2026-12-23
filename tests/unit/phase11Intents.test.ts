import { createFakeSpawn } from "../helpers/fakeSpawn.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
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
import { Allowlist } from "../../src/security/allowlist.js";
import { createFilesystemTools } from "../../src/tools/filesystem/tools.js";
import { createGitTools } from "../../src/tools/git/tools.js";
import { createAntigravityTools } from "../../src/tools/antigravity/tools.js";

describe("11.6 Integración en Assistant — FASE 11 Intents y Flujos", () => {
  let assistant: Assistant;
  let sessions: SessionManager;
  let tools: ToolRegistry;
  let allowlist: Allowlist;
  let testDir: string;

  beforeEach(async () => {
    testDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ev-phase11-"));

    const config = loadConfig();
    const logger = createLogger({ debugEnabled: false, prefix: "test" });
    const users = new UserRegistry();
    users.register(createPrimaryProfile());
    users.register(createSecondaryProfile());

    sessions = new SessionManager();
    sessions.switchUser("alex");

    const pronunciation = new PronunciationDictionary();
    const memory = new MemoryStore({ basePath: path.join(testDir, "memory") });
    tools = new ToolRegistry();
    const permissions = new PermissionManager();
    const llm = new MockLLMProvider();
    const browser = new MockBrowserService();

    allowlist = new Allowlist({
      allowedRoots: [testDir, path.resolve(".")],
    });

    // Stands for the Recycle Bin: the real one is never used in tests
    const recycleBin = { trash: async (p: string) => (await fs.promises.unlink(p), { ok: true as const }) };
    const fsTools = createFilesystemTools(allowlist, { recycleBin });
    for (const t of Object.values(fsTools)) tools.register(t as never);

    const gitTools = createGitTools(allowlist);
    for (const t of Object.values(gitTools)) tools.register(t as never);

    const agTools = createAntigravityTools(allowlist, { brainPath: testDir, spawnImpl: createFakeSpawn().spawnImpl });
    for (const t of Object.values(agTools)) tools.register(t as never);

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
      allowlist,
    });
  });

  afterEach(async () => {
    try {
      await fs.promises.rm(testDir, { recursive: true, force: true });
    } catch {}
  });

  describe("Detección de Intents de Archivos (Filesystem Intelligence)", () => {
    it("detecta búsqueda difusa de archivos", () => {
      const intent = (assistant as any).detectToolIntent("EV, busca el archivo reporte.xlsx en la carpeta documentos");
      expect(intent?.name).toBe("search_files_fuzzy");
      // El tool recibe la frase completa y su parser extrae términos, extensión y carpeta
      expect(intent?.args?.query).toContain("reporte.xlsx");
      expect(intent?.args?.dir).toBe("documentos");
    });

    it("detecta listado guiado de archivos en una carpeta", () => {
      const intent = (assistant as any).detectToolIntent("EV, qué archivos hay en la carpeta proyectos");
      expect(intent?.name).toBe("list_directory_guided");
      expect(intent?.args?.dir).toBe("proyectos");
    });

    it("detecta copiado de archivos", () => {
      const intent = (assistant as any).detectToolIntent("EV, copia el archivo notas.txt a data/backup.txt");
      expect(intent?.name).toBe("copy_file");
      expect(intent?.args?.from).toBe("notas.txt");
      expect(intent?.args?.to).toBe("data/backup.txt");
    });

    it("detecta eliminación de archivo", () => {
      const intent = (assistant as any).detectToolIntent("EV, elimina el archivo temporal.log");
      expect(intent?.name).toBe("delete_file");
      expect(intent?.args?.path).toBe("temporal.log");
    });
  });

  describe("Seguridad y Confirmación Obligatoria en Borrado (delete_file HIGH)", () => {
    it("detiene el borrado y solicita confirmación por voz 'sí/no'", async () => {
      const targetFile = path.join(testDir, "confidencial.txt");
      await fs.promises.writeFile(targetFile, "secreto");

      // Primer llamado: el asistente solicita confirmación porque es HIGH
      const response = await assistant.handleText(`EV, elimina el archivo ${targetFile}`);
      expect(response.text).toMatch(/confidencial\.txt.+Papelera\. ¿Lo borro\?/);
      expect(assistant.getPendingConfirmation("alex")?.message).toBe(response.text);
      expect(response.usedTool).toBe("delete_file");
      expect(fs.existsSync(targetFile)).toBe(true);

      // Segundo llamado: el usuario responde 'sí' y se ejecuta la acción
      const confirmResponse = await assistant.handleText("Sí, confirma");
      expect(confirmResponse.text).toMatch(/Papelera/);
      expect(fs.existsSync(targetFile)).toBe(false);
    });
  });

  describe("Inyección de Archivos a ChatGPT y Gemini", () => {
    it("detecta adjuntar archivo a ChatGPT", () => {
      const intent = (assistant as any).detectBrowserIntent("EV, sube el archivo reporte.pdf a chatgpt y dile que resuma los puntos clave");
      expect(intent?.action).toBe("inject_file_to_ai");
      expect(intent?.url).toBe("reporte.pdf");
      expect(intent?.query).toBe("chatgpt");
      expect(intent?.mode).toBe("attachment");
      expect(intent?.instruction).toBe("resuma los puntos clave");
    });

    it("detecta pegar archivo en Gemini", () => {
      const intent = (assistant as any).detectBrowserIntent("EV, pega el archivo index.ts en gemini para que lo refactorice");
      expect(intent?.action).toBe("inject_file_to_ai");
      expect(intent?.url).toBe("index.ts");
      expect(intent?.query).toBe("gemini");
      expect(intent?.mode).toBe("paste");
    });
  });

  describe("Detección de Intents de Git y VS Code", () => {
    it("detecta consulta de repositorios", () => {
      const intent = (assistant as any).detectToolIntent("EV, ¿qué repositorios tengo?");
      expect(intent?.name).toBe("list_git_repos");
    });

    it("detecta consulta de estado de git", () => {
      const intent = (assistant as any).detectToolIntent("EV, ¿en qué rama está el proyecto?");
      expect(intent?.name).toBe("git_status");
    });

    it("detecta cambio de rama", () => {
      const intent = (assistant as any).detectToolIntent("EV, cambia a la rama feature/login");
      expect(intent?.name).toBe("git_checkout");
      expect(intent?.args?.branch).toBe("feature/login");
    });

    it("detecta pull de cambios", () => {
      const intent = (assistant as any).detectToolIntent("EV, haz un git pull");
      expect(intent?.name).toBe("git_pull");
    });

    it("detecta sugerencia de commit", () => {
      const intent = (assistant as any).detectToolIntent("EV, sugiere un commit para estos cambios");
      expect(intent?.name).toBe("git_suggest_commit");
    });

    it("detecta commit con mensaje dictado", () => {
      const intent = (assistant as any).detectToolIntent("EV, haz commit con el mensaje feat: add authentication");
      expect(intent?.name).toBe("git_commit");
      expect(intent?.args?.message).toBe("feat: add authentication");
    });

    it("detecta apertura de proyecto en Visual Studio Code", () => {
      const intent = (assistant as any).detectToolIntent("EV, abre el proyecto Orion en VS Code");
      expect(intent?.name).toBe("open_in_vscode");
      expect(intent?.args?.path).toBe("Orion");
    });
  });

  describe("Detección de Intents de Google Antigravity IDE", () => {
    it("detecta apertura de proyecto en Antigravity", () => {
      const intent = (assistant as any).detectToolIntent("EV, abre el proyecto EV en Antigravity");
      expect(intent?.name).toBe("open_antigravity_project");
      expect(intent?.args?.projectPath).toBe("EV");
    });

    it("detecta consulta de sesiones de Antigravity", () => {
      const intent = (assistant as any).detectToolIntent("EV, ¿qué sesiones hay en Antigravity?");
      expect(intent?.name).toBe("list_antigravity_sessions");
    });

    it("detecta lectura de la respuesta del chat de Antigravity", () => {
      const intent = (assistant as any).detectToolIntent("EV, léeme la respuesta de Antigravity");
      expect(intent?.name).toBe("read_antigravity_response");
    });

    it("detecta cambio de proyecto en Antigravity (ve al proyecto Bot / cambia al proyecto Revista)", () => {
      const intent1 = (assistant as any).detectToolIntent("EV, ve al proyecto Bot");
      expect(intent1?.name).toBe("switch_antigravity_project");
      expect(intent1?.args?.projectName).toBe("Bot");

      const intent2 = (assistant as any).detectToolIntent("EV, cambia al proyecto Revista");
      expect(intent2?.name).toBe("switch_antigravity_project");
      expect(intent2?.args?.projectName).toBe("Revista");
    });

    it("detecta selección de conversación en Antigravity (ve a la conversación de funciones)", () => {
      const intent = (assistant as any).detectToolIntent("EV, ve a la conversación de funciones");
      expect(intent?.name).toBe("switch_antigravity_conversation");
      expect(intent?.args?.query).toBe("funciones");
    });

    it("detecta creación de nueva conversación", () => {
      const intent = (assistant as any).detectToolIntent("EV, crea una nueva conversación");
      expect(intent?.name).toBe("new_antigravity_conversation");
    });

    it("detecta búsqueda de archivos con 'en mis archivos' y 'en descargas'", () => {
      const intent1 = (assistant as any).detectToolIntent("EV, busca en mis archivos plantilla");
      expect(intent1?.name).toBe("search_files_fuzzy");
      expect(intent1?.args?.query).toContain("plantilla");

      const intent2 = (assistant as any).detectToolIntent("EV, busca en descargas plantilla de equipo");
      expect(intent2?.name).toBe("search_files_fuzzy");
      expect(intent2?.args?.query).toContain("plantilla de equipo");
      expect(intent2?.args?.dir).toBe("descargas");
    });
  });
});
