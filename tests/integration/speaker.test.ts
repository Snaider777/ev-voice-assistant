import { describe, it, expect, afterEach } from "vitest";
import { loadConfig } from "../../src/config/index.js";
import { createLogger } from "../../src/logging/index.js";
import { UserRegistry } from "../../src/core/users/registry.js";
import { createPrimaryProfile, createSecondaryProfile } from "../../src/core/users/defaults.js";
import { SessionManager } from "../../src/core/users/session.js";
import { PronunciationDictionary } from "../../src/core/users/pronunciation.js";
import { SQLiteMemoryStore } from "../../src/core/memory/sqlite.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { PermissionManager } from "../../src/core/permissions/manager.js";
import { MockLLMProvider } from "../../src/providers/llm/mock.js";
import { Assistant } from "../../src/core/assistant/index.js";
import { MockSpeakerIdentificationService } from "../../src/voice/speaker/mock.js";
import { MockWakeWordDetector } from "../../src/voice/wakeword/detector.js";
import { MockSTTProvider } from "../../src/providers/stt/mock.js";
import { MockTTSProvider } from "../../src/providers/tts/mock.js";
import { VoicePipeline } from "../../src/voice/pipeline.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-speaker-int-"));
  dirs.push(base);
  const config = loadConfig(path.resolve("config/default.json"));
  config.memory.basePath = path.join(base, "memory");
  const logger = createLogger({ level: "error" });
  const users = new UserRegistry();
  users.register(createPrimaryProfile());
  users.register(createSecondaryProfile());
  const pronunciation = new PronunciationDictionary();
  const assistant = new Assistant({
    config,
    logger,
    llm: new MockLLMProvider({ defaultResponse: "Respuesta." }),
    users,
    sessions: new SessionManager(),
    memory: new SQLiteMemoryStore({ basePath: config.memory.basePath }),
    tools: new ToolRegistry(),
    permissions: new PermissionManager(),
    pronunciation,
  });
  const pipelineWith = (speakerService: MockSpeakerIdentificationService) =>
    new VoicePipeline({
      logger,
      assistant,
      wakeWordDetector: new MockWakeWordDetector(config.wakeWord.phrases, config.wakeWord.sensitivity),
      sttProvider: new MockSTTProvider(),
      ttsProvider: new MockTTSProvider(),
      speakerService,
      pronunciation,
    });
  return { assistant, pipelineWith };
}

describe("Speaker recognition §6", () => {
  // EV runs without a speaker service (see src/bootstrap/engine.ts)
  it("without an engine, EV never claims to have registered a voice", async () => {
    const { assistant } = setup();
    await assistant.handleText("EV, soy Alex");
    const res = await assistant.handleText("EV, registra mi voz");
    expect(res.text).not.toMatch(/registr[eé] tu voz|identificarte mejor/i);
    expect(res.text).toMatch(/no\b/i);
  });

  it("asks who is speaking when nobody is active", async () => {
    const { assistant } = setup();
    expect((await assistant.handleText("EV, abre GitHub")).text).toContain("¿Eres Alex o Sam?");
  });

  it("¿quién soy? answers with the active profile", async () => {
    const { assistant } = setup();
    await assistant.handleText("EV, soy Sam");
    expect((await assistant.handleText("EV, ¿quién soy?")).text).toContain("Sam");
  });

  it("the pipeline uses a confident result and asks when it is not confident", async () => {
    const sure = setup();
    const speaker = new MockSpeakerIdentificationService();
    speaker.setHint("voz de alex", "alex", 0.95);
    await sure.pipelineWith(speaker).handleVoiceText("Hola EV, voz de alex hola");
    expect(sure.assistant.getActiveUserId()).toBe("alex");

    const unsure = setup();
    const res = await unsure.pipelineWith(new MockSpeakerIdentificationService()).handleVoiceText("Hola EV, texto sin pista");
    expect(unsure.assistant.getActiveUserId()).toBeNull();
    expect(res!.spokenText).toContain("¿Eres");
  });
});
