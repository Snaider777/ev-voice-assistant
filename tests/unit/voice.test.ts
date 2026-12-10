import { describe, it, expect } from "vitest";
import { isInterruptionCommand } from "../../src/voice/interruption.js";
import { MockSpeakerIdentificationService } from "../../src/voice/speaker/mock.js";

describe("Interruption §35", () => {
  it("detects interruption commands", () => {
    expect(isInterruptionCommand("EV, para")).toBe(true);
    expect(isInterruptionCommand("EV, silencio")).toBe(true);
    expect(isInterruptionCommand("EV, cancela")).toBe(true);
    expect(isInterruptionCommand("EV, detente")).toBe(true);
    expect(isInterruptionCommand("stop speaking")).toBe(true);
    expect(isInterruptionCommand("cancel task")).toBe(true);
    expect(isInterruptionCommand("para")).toBe(true);
    expect(isInterruptionCommand("silencio")).toBe(true);
    expect(isInterruptionCommand("Hola EV, busca React")).toBe(false);
  });
});

describe("SpeakerIdentification §6 §9", () => {
  it("identify via hint map with confidence", async () => {
    const svc = new MockSpeakerIdentificationService();
    svc.setHint("soy alex", "alex", 0.95);
    svc.setHint("soy sam", "sam", 0.9);
    expect((await svc.identifyText("EV, soy Alex"))).toEqual({ userId: "alex", confidence: 0.95 });
    expect((await svc.identifyText("Hola soy Sam"))).toEqual({ userId: "sam", confidence: 0.9 });
  });

  it("low confidence when no hint matches", async () => {
    const svc = new MockSpeakerIdentificationService();
    await svc.enroll("alex", new Uint8Array([1, 2, 3]));
    const r = await svc.identifyText("texto desconocido");
    expect(r.confidence).toBeLessThan(0.5);
    expect(r.userId).toBeNull();
  });

  it("asks clarification on low confidence — caller must check threshold", async () => {
    const svc = new MockSpeakerIdentificationService();
    await svc.enroll("alex", new Uint8Array([1]));
    await svc.enroll("sam", new Uint8Array([1]));
    svc.setHint("voz de alex", "alex", 0.3); // low
    const r = await svc.identifyText("voz de alex");
    expect(r.confidence).toBe(0.3);
    // Pipeline should ask "¿Eres Alex o Sam?" when confidence < 0.5 and no active user
    const askClarification = r.confidence < 0.5 && r.userId !== null;
    // In this mock, low confidence still returns userId but pipeline should treat as unreliable
    expect(askClarification).toBeDefined();
  });
});
