import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Microphone } from "../../src/voice/microphone.js";
import { LearnedCalls } from "../../src/voice/learnedCalls.js";
import { MicrophoneSelector } from "../../src/voice/microphoneSelector.js";
import { parseMicrophones } from "../../src/voice/microphones.js";

const tone = (ms: number, amplitude: number) => {
  const b = Buffer.alloc(ms * 32);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(i % 4 ? amplitude : -amplitude, i);
  return b;
};
const BUDS = { index: 0, name: "Audífonos", isDefault: true };
const LAPTOP = { index: 1, name: "Laptop", isDefault: false };

function setup(choice: string | null = null, isSpeaking = () => false) {
  const mics: Array<EventEmitter & { device: number | null; stop: ReturnType<typeof vi.fn> }> = [];
  const selector = new MicrophoneSelector({
    choice, isSpeaking, flatMs: 1000, list: async () => [BUDS, LAPTOP],
    create: (device) => {
      const mic = Object.assign(new EventEmitter(), { device, start: async () => {}, stop: vi.fn(async () => {}), isActive: () => true });
      mics.push(mic);
      return mic as unknown as Microphone;
    },
  });
  return { selector, mics };
}
afterEach(() => vi.restoreAllMocks());

describe("MicrophoneSelector", () => {
  it("changes to the microphone that hears a voice when the default one is mute, and keeps that sentence", async () => {
    const { selector, mics } = setup();
    const changed = vi.fn();
    selector.on("changed", changed);
    await selector.start();
    mics[0]!.emit("data", Buffer.alloc(1000 * 32));
    await vi.waitFor(() => expect(mics).toHaveLength(2));
    const heard: number[] = [];
    selector.on("data", (d: Uint8Array) => heard.push(d.length));
    mics[1]!.emit("data", tone(1500, 40));
    expect(changed).not.toHaveBeenCalled();
    mics[1]!.emit("data", tone(700, 4000));
    expect(changed).toHaveBeenCalledWith("Laptop", "Audífonos");
    expect(heard).toEqual([1500 * 32, 700 * 32]);
    expect(mics[0]!.stop).toHaveBeenCalled();
    expect(selector.getState()).toMatchObject({ name: "Laptop", flat: false });
  });
  it("never replaces a chosen microphone, nor reacts to EV's own voice", async () => {
    const chosen = setup("Laptop");
    await chosen.selector.start();
    expect(chosen.mics[0]!.device).toBe(1);
    chosen.mics[0]!.emit("data", Buffer.alloc(2000 * 32));
    await new Promise((r) => setTimeout(r, 10));
    expect(chosen.mics).toHaveLength(1);
    const speaking = setup(null, () => true);
    await speaking.selector.start();
    speaking.mics[0]!.emit("data", Buffer.alloc(1000 * 32));
    await vi.waitFor(() => expect(speaking.mics).toHaveLength(2));
    speaking.mics[1]!.emit("data", Buffer.concat([tone(1500, 40), tone(900, 4000)]));
    expect(speaking.selector.getState().name).toBe("Audífonos");
  });
  it("uses the default one when the chosen one fails, keeps trying, and takes a chosen one that comes back", async () => {
    let devices = [BUDS];
    let broken = true;
    const opened: Array<number | null> = [];
    const selector = new MicrophoneSelector({
      choice: "Laptop", lookAgainMs: 10, list: async () => devices,
      create: (device) => {
        opened.push(device);
        return Object.assign(new EventEmitter(), { start: async () => { if (broken && device === 1) throw new Error("MIC_START_FAILED"); }, stop: async () => {}, isActive: () => true }) as unknown as Microphone;
      },
    });
    await selector.start();
    expect(selector.getState()).toMatchObject({ name: "Audífonos", choice: "Laptop" });
    broken = false;
    devices = [BUDS, LAPTOP];
    await vi.waitFor(() => expect(selector.getState().name).toBe("Laptop"));
    broken = true;
    await selector.choose("Laptop");
    expect(selector.getState().name).toBe("Audífonos");
    await selector.stop();
  });
  it("looks again when a microphone is plugged in later", async () => {
    let devices = [BUDS];
    const mics: EventEmitter[] = [];
    const selector = new MicrophoneSelector({
      flatMs: 500, lookAgainMs: 500, list: async () => devices,
      create: () => { const m = Object.assign(new EventEmitter(), { start: async () => {}, stop: async () => {}, isActive: () => true }); mics.push(m); return m as unknown as Microphone; },
    });
    await selector.start();
    mics[0]!.emit("data", Buffer.alloc(600 * 32));
    await new Promise((r) => setTimeout(r, 5));
    devices = [BUDS, LAPTOP];
    mics[0]!.emit("data", Buffer.alloc(600 * 32));
    await vi.waitFor(() => expect(mics).toHaveLength(2));
    expect(selector.getState().names).toContain("Laptop");
    await selector.stop();
  });
  it("joins the cut names with the full ones", () => {
    const json = JSON.stringify({ numbered: ["Auriculares con micrófono (REDM", "Microphone Array (Realtek(R) Au"], full: ["Microphone Array (Realtek(R) Audio)", "Auriculares con micrófono (REDMI Buds)"], default: "Auriculares con micrófono (REDMI Buds)" });
    expect(parseMicrophones(json)).toEqual([
      { index: 0, name: "Auriculares con micrófono (REDMI Buds)", isDefault: true },
      { index: 1, name: "Microphone Array (Realtek(R) Audio)", isDefault: false },
    ]);
    expect(parseMicrophones("x")).toEqual([]);
  });
});

describe("LearnedCalls", () => {
  it("counts only alone or before an order", () => {
    const calls = new LearnedCalls();
    expect(calls.add(["Oye, vi", "hola", "oye alivia"])).toBe(2);
    expect(calls.after("oye vi")).toBe("");
    expect(calls.after("Oye alivia, abre Spotify")).toBe("abre Spotify");
    expect(calls.after("oye vi que llegaste tarde")).toBeNull();
  });
});
