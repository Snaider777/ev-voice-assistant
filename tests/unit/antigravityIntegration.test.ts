import { createFakeSpawn } from "../helpers/fakeSpawn.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { AntigravityTranscriptReader } from "../../src/tools/antigravity/transcriptReader.js";
import { AntigravityController } from "../../src/tools/antigravity/controller.js";
import { createAntigravityTools } from "../../src/tools/antigravity/tools.js";
import { Allowlist } from "../../src/security/allowlist.js";

describe("11.5 Integración con Google Antigravity IDE", () => {
  const testBrain = path.resolve("./data/test_antigravity_brain");
  const testProject = path.resolve("./data/test_antigravity_project");
  let allowlist: Allowlist;

  beforeEach(async () => {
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
      allowedRoots: [testBrain, testProject, path.resolve(".")],
    });
  });

  afterEach(async () => {
    try {
      await fs.promises.rm(testBrain, { recursive: true, force: true });
      await fs.promises.rm(testProject, { recursive: true, force: true });
    } catch {}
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

  it("detecta si un proyecto es nuevo al abrirlo", async () => {
    const controller = new AntigravityController(undefined, createFakeSpawn().spawnImpl);
    const newProjectPath = path.join(testProject, "nuevo_subproyecto");

    const res = await controller.openProject(newProjectPath, { allowlist });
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

    await expect(
      tools.open_antigravity_project.execute({ projectPath: "C:\\Windows\\System32" })
    ).rejects.toThrow("PATH_NOT_ALLOWED");
  });
});
