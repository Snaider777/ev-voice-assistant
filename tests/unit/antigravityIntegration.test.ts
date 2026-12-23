import { createFakeSpawn } from "../helpers/fakeSpawn.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AntigravityTranscriptReader } from "../../src/tools/antigravity/transcriptReader.js";
import { AntigravityController } from "../../src/tools/antigravity/controller.js";
import { createAntigravityTools } from "../../src/tools/antigravity/tools.js";
import { Allowlist } from "../../src/security/allowlist.js";

describe("11.5 Integración con Google Antigravity IDE", () => {
  let base: string;
  let testBrain: string;
  let testProject: string;
  let allowlist: Allowlist;

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-antigravity-"));
    testBrain = path.join(base, "brain");
    testProject = path.join(base, "projects");
    await fs.promises.mkdir(testBrain, { recursive: true });
    await fs.promises.mkdir(testProject, { recursive: true });

    // Crear una sesión de prueba en el brain
    const sessionDir = path.join(testBrain, "session-123", ".system_generated", "logs");
    await fs.promises.mkdir(sessionDir, { recursive: true });

    const transcriptLines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>Crea un endpoint de autenticación con JWT</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "He creado el endpoint de autenticación con JWT y verificado los tests correspondientes.",
      }),
    ];

    await fs.promises.writeFile(
      path.join(sessionDir, "transcript.jsonl"),
      transcriptLines.join("\n"),
      "utf-8"
    );

    allowlist = new Allowlist({
      allowedRoots: [testBrain, testProject],
    });
  });

  afterEach(async () => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("lee sesiones y extrae el prompt inicial y la última respuesta", async () => {
    const reader = new AntigravityTranscriptReader(testBrain);
    const sessions = await reader.listSessions();

    expect(sessions.length).toBe(1);
    expect(sessions[0].conversationId).toBe("session-123");
    expect(sessions[0].firstUserPrompt).toContain("Crea un endpoint de autenticación");
    expect(sessions[0].lastResponse).toContain("He creado el endpoint de autenticación");
  });

  it("extrae la respuesta para lectura por voz", async () => {
    const reader = new AntigravityTranscriptReader(testBrain);
    const res = await reader.getLatestAssistantResponse("session-123");

    expect(res.conversationId).toBe("session-123");
    expect(res.summaryForVoice).toContain("En Antigravity, la respuesta generada dice");
    expect(res.summaryForVoice).toContain("He creado el endpoint");
  });

  it("quita los pensamientos y no se bloquea con etiquetas sin cerrar", async () => {
    const answer = `<thought>duda</thought>Listo.<THOUGHT>otra</THOUGHT> Hecho.${"<thought>".repeat(200_000)}`;
    const dir = path.join(testBrain, "session-456");
    fs.mkdirSync(dir);
    const lines = [
      { type: "USER_INPUT", content: `Hola ${"<USER_REQUEST>".repeat(200_000)}` },
      { type: "PLANNER_RESPONSE", content: answer },
    ];
    fs.writeFileSync(path.join(dir, "transcript.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
    const reader = new AntigravityTranscriptReader(testBrain);
    const start = performance.now();
    expect((await reader.getLatestAssistantResponse("session-456")).summaryForVoice).toContain("dice: Listo. Hecho.<thought>");
    expect((await reader.searchSessions("hola"))[0]?.firstUserPrompt).toContain("Hola <USER_REQUEST>");
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it("detecta si un proyecto es nuevo al abrirlo", async () => {
    const controller = new AntigravityController(undefined, createFakeSpawn().spawnImpl);
    const newProjectPath = path.join(testProject, "nuevo_subproyecto");

    const res = await controller.openProject(newProjectPath, { isNewProject: true, allowlist });
    expect(res.isNew).toBe(true);
    expect(fs.existsSync(newProjectPath)).toBe(true);
  });

  it("ejecuta herramientas de Antigravity respetando allowlist", async () => {
    const tools = createAntigravityTools(allowlist, { brainPath: testBrain, spawnImpl: createFakeSpawn().spawnImpl });

    const listRes = await tools.list_antigravity_sessions.execute({});
    expect(listRes.success).toBe(true);
    expect(listRes.data.sessions.length).toBe(1);

    const readRes = await tools.read_antigravity_response.execute({});
    expect(readRes.success).toBe(true);
    expect(readRes.data.summaryForVoice).toContain("He creado el endpoint");

    expect(await tools.open_antigravity_project.execute({ projectPath: "C:\\Windows\\System32" })).toMatchObject({
      success: false,
      error: { code: "PATH_NOT_ALLOWED" },
    });
  });

  const alex = { userId: "alex" };
  const setup = (fail = false) => {
    const spawn = createFakeSpawn({ fail });
    return { spawn, tools: createAntigravityTools(allowlist, { brainPath: testBrain, projectRoots: [testProject], spawnImpl: spawn.spawnImpl }) as Record<string, any> };
  };

  it("a misheard name does not create a folder and suggests the closest project", async () => {
    fs.mkdirSync(path.join(testProject, "Revista"));
    const { tools, spawn } = setup();
    const res = await tools["open_antigravity_project"].execute({ projectPath: "Rebista", isNew: false }, alex);
    expect(res).toMatchObject({ success: false, error: { code: "PROJECT_NOT_FOUND" } });
    expect(res.error.message).toContain("Revista");
    expect(spawn.calls).toHaveLength(0);
    expect(fs.existsSync(path.resolve("Rebista"))).toBe(false);
    expect(fs.readdirSync(testProject)).toEqual(["Revista"]);
  });

  it("creates a new project only on request, inside the projects folder, and undoes it if the IDE does not open", async () => {
    const failed = await setup(true).tools["open_antigravity_project"].execute({ projectPath: "Tienda", isNew: true }, alex);
    expect(failed).toMatchObject({ success: false, error: { code: "ANTIGRAVITY_NOT_AVAILABLE" } });
    expect(fs.readdirSync(testProject)).toEqual([]);

    const { tools } = setup();
    const res = await tools["open_antigravity_project"].execute({ projectPath: "Tienda", isNew: true }, alex);
    expect(res).toMatchObject({ success: true, data: { isNew: true, projectPath: path.join(testProject, "Tienda") } });
    expect(await tools["open_antigravity_project"].execute({ projectPath: "Tienda", isNew: true }, alex)).toMatchObject({ error: { code: "PROJECT_EXISTS" } });
    expect(await tools["open_antigravity_project"].execute({ projectPath: "../fuera", isNew: true }, alex)).toMatchObject({ error: { code: "INVALID_NAME" } });
  });

  it("switching project reports a failed launch and an unknown name", async () => {
    fs.mkdirSync(path.join(testProject, "Revista"));
    const { tools } = setup(true);
    expect(await tools["switch_antigravity_project"].execute({ projectName: "revista" }, alex)).toMatchObject({ success: false, error: { code: "ANTIGRAVITY_NOT_AVAILABLE" } });
    expect(await tools["switch_antigravity_project"].execute({ projectName: "zzz-no-existe" }, alex)).toMatchObject({ success: false, error: { code: "PROJECT_NOT_FOUND" } });
  });

  it("the chosen conversation is the one read later, for that user only", async () => {
    const dir = path.join(testBrain, "session-new");
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, "transcript.jsonl"),
      [JSON.stringify({ type: "USER_INPUT", content: "Tema nuevo" }), JSON.stringify({ type: "PLANNER_RESPONSE", content: "Respuesta nueva" })].join("\n"),
    );
    const old = path.join(testBrain, "session-123", ".system_generated", "logs", "transcript.jsonl");
    fs.utimesSync(old, new Date(2020, 1, 1), new Date(2020, 1, 1));

    const { tools } = setup();
    const read = async (ctx: { userId: string }) => (await tools["read_antigravity_response"].execute({}, ctx)).data.conversationId;
    expect(await read(alex)).toBe("session-new");
    const chosen = await tools["switch_antigravity_conversation"].execute({ query: "la segunda" }, alex);
    expect(chosen.data.speechSummary).toContain("La ventana de Antigravity no cambia");
    expect(await read(alex)).toBe("session-123");
    expect(await read({ userId: "sam" })).toBe("session-new");
    expect(await tools["switch_antigravity_conversation"].execute({ query: "recetas de cocina" }, alex)).toMatchObject({ success: false, error: { code: "CONVERSATION_NOT_FOUND" } });
  });

  it("says that it cannot create conversations, and never leaves the brain folder", async () => {
    const { tools } = setup();
    expect(await tools["new_antigravity_conversation"].execute({}, alex)).toMatchObject({ success: false, error: { code: "NOT_SUPPORTED" } });
    expect(await tools["read_antigravity_response"].execute({ conversationId: "../projects" }, alex)).toMatchObject({ success: false, error: { code: "TRANSCRIPT_NOT_FOUND" } });
  });
});
