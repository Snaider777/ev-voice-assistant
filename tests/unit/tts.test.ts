import { createPrimaryProfile, createSecondaryProfile } from "../../src/core/users/defaults.js";
import { describe, it, expect } from "vitest";
import { MockTTSProvider } from "../../src/providers/tts/mock.js";
import { PronunciationDictionary } from "../../src/core/users/pronunciation.js";

describe("TextToSpeechProvider §20", () => {
  it("synthesize returns audio, text, duration, voice", async () => {
    const tts = new MockTTSProvider();
    const res = await tts.synthesize("Hola Alex", { voice: "default", speed: 1, pitch: 1, volume: 1 });
    expect(res.text).toBe("Hola Alex");
    expect(res.audio.length).toBeGreaterThan(0);
    expect(res.duration).toBeGreaterThan(0);
    expect(res.voice).toBe("default");
  });

  it("supports different voice per user", async () => {
    const tts = new MockTTSProvider();
    const r1 = await tts.synthesize("Hola", { voice: "voiceA" });
    const r2 = await tts.synthesize("Hola", { voice: "voiceB" });
    expect(r1.voice).toBe("voiceA");
    expect(r2.voice).toBe("voiceB");
  });

  it("stop() aborts speaking", async () => {
    const tts = new MockTTSProvider();
    await tts.synthesize("hola");
    await tts.stop();
    expect(tts.isSpeaking()).toBe(false);
  });

  it("pronunciation applied before TTS — Alex→Álex", async () => {
    const dict = new PronunciationDictionary();
    dict.addProfiles([createPrimaryProfile(), createSecondaryProfile()]);
    const spoken = dict.applyToText("Hola Alex");
    const tts = new MockTTSProvider();
    const res = await tts.synthesize(spoken);
    expect(res.text).toBe("Hola Álex");
    expect(res.text).not.toContain("Alex");
  });

  it("long answer summarized verbally pattern", async () => {
    // EV should not speak excessively long — for FASE 2 we verify TTS handles long text
    const tts = new MockTTSProvider();
    const long = "a".repeat(500);
    const res = await tts.synthesize(long);
    expect(res.duration).toBeGreaterThan(1);
  });
});
