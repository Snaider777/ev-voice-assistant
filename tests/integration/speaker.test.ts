import { describe, it, expect } from "vitest";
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
import { PersistentSpeakerService } from "../../src/voice/speaker/persistent.js";
import { MockWakeWordDetector } from "../../src/voice/wakeword/detector.js";
import { MockSTTProvider } from "../../src/providers/stt/mock.js";
import { MockTTSProvider } from "../../src/providers/tts/mock.js";
import { VoicePipeline } from "../../src/voice/pipeline.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function makeAssistantWithSpeaker() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-speaker-int-"));
  const speakerBase = path.join(base, "speaker");
  const config = loadConfig(path.resolve("config/default.json"));
  (config as any).memory.basePath = path.join(base, "memory");
  const logger = createLogger({ debugEnabled: false });
  const users = new UserRegistry();
  users.register(createPrimaryProfile());
  users.register(createSecondaryProfile());
  const sessions = new SessionManager();
  const pron = new PronunciationDictionary();
  const memory = new SQLiteMemoryStore({ basePath: (config as any).memory.basePath });
  const tools = new ToolRegistry();
  const pm = new PermissionManager();
  const llm = new MockLLMProvider({ defaultResponse: "Respuesta." });
  const speaker = new PersistentSpeakerService({ basePath: speakerBase });
  const assistant = new Assistant({ config, logger, llm, users, sessions, memory, tools, permissions: pm, pronunciation: pron, speakerService: speaker });
  return { assistant, speaker, base, sessions, logger, config };
}

describe("FASE 9 — Speaker Recognition §6", () => {
  it("EV, registra mi voz → enrolls active user (local)", async () => {
    const { assistant, speaker, base } = makeAssistantWithSpeaker();
    await assistant.handleText("EV, soy Alex");
    const res = await assistant.handleText("EV, registra mi voz");
    expect(res.text).toContain("Registré tu voz, Alex");
    expect(speaker.isEnrolled("alex")).toBe(true);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("enrollment requires active user, else asks clarification", async () => {
    const { assistant, base } = makeAssistantWithSpeaker();
    const res = await assistant.handleText("EV, registra mi voz");
    expect(res.text).toContain("¿Eres Alex o Sam?");
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("EV, ¿quién soy? → identifies active user", async () => {
    const { assistant, base } = makeAssistantWithSpeaker();
    await assistant.handleText("EV, soy Sam");
    const res = await assistant.handleText("EV, ¿quién soy?");
    expect(res.text).toContain("Sam");
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("VoicePipeline with speaker: high confidence auto-identifies, low asks", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-voice-speaker-"));
    const config = loadConfig(path.resolve("config/default.json"));
    (config as any).memory.basePath = path.join(base, "memory");
    const logger = createLogger({ debugEnabled: false });
    const users = new UserRegistry();
    users.register(createPrimaryProfile());
    users.register(createSecondaryProfile());
    const sessions = new SessionManager();
    const pron = new PronunciationDictionary();
    const memory = new SQLiteMemoryStore({ basePath: (config as any).memory.basePath });
    const tools = new ToolRegistry();
    const pm = new PermissionManager();
    const llm = new MockLLMProvider({ defaultResponse: "Respuesta." });
    const speaker = new PersistentSpeakerService({ basePath: path.join(base, "speaker") });
    speaker.setHint("voz de alex", "alex", 0.95);
    speaker.setHint("voz de sam", "sam", 0.9);
    const assistant = new Assistant({ config, logger, llm, users, sessions, memory, tools, permissions: pm, pronunciation: pron, speakerService: speaker });
    const wake = new MockWakeWordDetector(config.wakeWord.phrases, config.wakeWord.sensitivity);
    const stt = new MockSTTProvider();
    const tts = new MockTTSProvider();
    const pipeline = new VoicePipeline({ logger, assistant, wakeWordDetector: wake, sttProvider: stt, ttsProvider: tts, speakerService: speaker, pronunciation: pron });

    // No active user, voice contains hint → auto-identifies
    const res = await pipeline.handleVoiceText("Hola EV, voz de alex hola");
    expect(assistant.getActiveUserId()).toBe("alex");
    expect(res).not.toBeNull();

    // Without hint and with enrollments, low confidence → ask
    const speaker2 = new PersistentSpeakerService({ basePath: path.join(base, "speaker2") });
    await speaker2.enroll("alex", new Uint8Array([1]));
    await speaker2.enroll("sam", new Uint8Array([2]));
    const assistant2 = new Assistant({ config, logger, llm, users, sessions: new SessionManager(), memory, tools, permissions: pm, pronunciation: pron, speakerService: speaker2 });
    const pipeline2 = new VoicePipeline({ logger, assistant: assistant2, wakeWordDetector: wake, sttProvider: stt, ttsProvider: tts, speakerService: speaker2, pronunciation: pron });
    const res2 = await pipeline2.handleVoiceText("Hola EV, texto sin pista");
    expect(assistant2.getActiveUserId()).toBeNull();
    expect(res2!.spokenText).toContain("¿Eres");

    fs.rmSync(base, { recursive: true, force: true });
  });

  it("enrollment is local and privacy-preserving (§6)", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-speaker-priv-"));
    const speaker = new PersistentSpeakerService({ basePath: base });
    await speaker.enroll("alex", new Uint8Array([1, 2, 3]));
    // File should be local, not uploaded
    expect(fs.existsSync(path.join(base, "alex.json"))).toBe(true);
    // Not treated as infallible
    const res = await speaker.identifyText("texto desconocido");
    expect(res.confidence).toBeLessThan(0.5);
    fs.rmSync(base, { recursive: true, force: true });
  });
});
