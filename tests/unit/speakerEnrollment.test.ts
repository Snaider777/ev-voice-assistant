import { describe, it, expect } from "vitest";
import { PersistentSpeakerService } from "../../src/voice/speaker/persistent.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("PersistentSpeakerService — FASE 9 §6", () => {
  it("enroll persists and isEnrolled", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-speaker-"));
    const svc = new PersistentSpeakerService({ basePath: base });
    await svc.enroll("alex", new TextEncoder().encode("audio alex"));
    expect(svc.isEnrolled("alex")).toBe(true);
    expect(svc.enrolledCount()).toBe(1);
    expect(fs.existsSync(path.join(base, "alex.json"))).toBe(true);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("persists hints and reloads", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-speaker-"));
    const svc = new PersistentSpeakerService({ basePath: base });
    await svc.enroll("sam", new Uint8Array([1, 2, 3]));
    svc.setHint("hola sam", "sam", 0.95);
    // New instance should reload
    const svc2 = new PersistentSpeakerService({ basePath: base });
    expect(svc2.isEnrolled("sam")).toBe(true);
    const res = await svc2.identifyText("hola sam, como estas");
    expect(res.userId).toBe("sam");
    expect(res.confidence).toBe(0.95);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("low confidence when no hint matches (§6)", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-speaker-"));
    const svc = new PersistentSpeakerService({ basePath: base });
    await svc.enroll("alex", new Uint8Array([1]));
    await svc.enroll("sam", new Uint8Array([2]));
    const res = await svc.identifyText("texto desconocido sin pista");
    expect(res.confidence).toBeLessThan(0.5);
    expect(res.userId).toBeNull();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("high confidence via hint", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-speaker-"));
    const svc = new PersistentSpeakerService({ basePath: base });
    svc.setHint("voz de alex", "alex", 0.92);
    const res = await svc.identifyText("esta es la voz de alex");
    expect(res.userId).toBe("alex");
    expect(res.confidence).toBe(0.92);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("local-only, never treated as infallible", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-speaker-"));
    const svc = new PersistentSpeakerService({ basePath: base });
    svc.setHint("alex", "alex", 0.3); // low
    const res = await svc.identifyText("alex");
    expect(res.confidence).toBe(0.3);
    // Caller must ask clarification when <0.5, not silently choose
    const shouldAsk = res.confidence < 0.5;
    expect(shouldAsk).toBe(true);
    fs.rmSync(base, { recursive: true, force: true });
  });
});
