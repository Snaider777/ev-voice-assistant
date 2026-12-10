import { describe, it, expect } from "vitest";
import { MockSTTProvider } from "../../src/providers/stt/mock.js";

describe("SpeechRecognitionProvider §19", () => {
  it("transcribeText returns text, language, confidence, duration", async () => {
    const stt = new MockSTTProvider();
    const tr = await stt.transcribeText("Hola EV, abre GitHub");
    expect(tr.text).toBeDefined();
    expect(tr.language).toBe("es");
    expect(tr.confidence).toBeGreaterThan(0.5);
    expect(tr.duration).toBeGreaterThan(0);
  });

  it("detects language en/es", async () => {
    const stt = new MockSTTProvider();
    expect((await stt.transcribeText("Hola como estas")).language).toBe("es");
    expect((await stt.transcribeText("Hello how are you")).language).toBe("en");
  });

  it("contextual correction Evi→EV and Git→GitHub", async () => {
    const stt = new MockSTTProvider();
    expect((await stt.transcribeText("Evi abre Git")).text).toBe("EV abre GitHub");
    expect((await stt.transcribeText("Evy abre Git")).text).toBe("EV abre GitHub");
  });

  it("transcribe Uint8Array decodes text", async () => {
    const stt = new MockSTTProvider();
    const audio = new TextEncoder().encode("Hola EV");
    const tr = await stt.transcribe(audio);
    expect(tr.text).toContain("Hola EV");
  });

  it("interface has required fields", () => {
    const stt = new MockSTTProvider();
    expect(stt.name).toBe("mock");
    expect(typeof stt.transcribe).toBe("function");
  });
});
