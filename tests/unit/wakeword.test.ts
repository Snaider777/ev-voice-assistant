import { describe, it, expect } from "vitest";
import { MockWakeWordDetector } from "../../src/voice/wakeword/detector.js";

describe("WakeWordDetector §18", () => {
  it("detects EV, Hola EV, Hey EV", async () => {
    const d = new MockWakeWordDetector(["EV", "Hola EV", "Hey EV"], 0.5);
    expect((await d.detect("Hola EV, abre GitHub")).detected).toBe(true);
    expect((await d.detect("Hola EV, abre GitHub")).phrase).toBe("Hola EV");
    expect((await d.detect("Hey EV, busca React")).detected).toBe(true);
    expect((await d.detect("EV, soy Alex")).detected).toBe(true);
    expect((await d.detect("hola como estas")).detected).toBe(false);
  });

  it("EV short word uses word boundary — no false positive inside 'sevilla'", async () => {
    const d = new MockWakeWordDetector(["EV"], 0.5);
    expect((await d.detect("sevilla es bonita")).detected).toBe(false);
    expect((await d.detect("EV es bonito")).detected).toBe(true);
  });

  it("sensitivity configurable", async () => {
    const dLow = new MockWakeWordDetector(["EV", "Hola EV"], 0.2);
    // low sensitivity + short EV should be rejected as false positive guard
    expect((await dLow.detect("EV")).detected).toBe(false);
    // but longer phrase still passes
    expect((await dLow.detect("Hola EV")).detected).toBe(true);

    const dHigh = new MockWakeWordDetector(["EV"], 0.9);
    expect((await dHigh.detect("EV")).detected).toBe(true);
  });

  it("configurable phrases", async () => {
    const d = new MockWakeWordDetector(["EV"], 0.5);
    d.configure(["Oye EV"], 0.5);
    expect(d.getPhrases()).toEqual(["Oye EV"]);
    expect((await d.detect("Oye EV, hola")).detected).toBe(true);
    expect((await d.detect("Hola EV, hola")).detected).toBe(false);
  });

  it("detect from Uint8Array", async () => {
    const d = new MockWakeWordDetector(["EV"], 0.5);
    const audio = new TextEncoder().encode("Hola EV");
    expect((await d.detect(audio)).detected).toBe(true);
  });
});
