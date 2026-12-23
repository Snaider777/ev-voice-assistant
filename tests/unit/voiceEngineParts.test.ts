import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PronunciationDictionary } from "../../src/core/users/pronunciation.js";
import { createLogger } from "../../src/logging/index.js";
import { EchoGuard } from "../../src/voice/echoGuard.js";
import { Microphone } from "../../src/voice/microphone.js";
import { cleanForSpeech, shortenForSpeech, SpeechOutput } from "../../src/voice/speechOutput.js";
import { TurnQueue } from "../../src/voice/turnQueue.js";
import { VoiceLoop } from "../../src/voice/voiceLoop.js";
import { hasWakeWord } from "../../src/voice/transcript.js";
import { fakeProcesses } from "../helpers/fakeProcess.js";

const logger = createLogger({ level: "error" });
const later = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("TurnQueue", () => {
  it("runs in order, one at a time, and a failure does not block the next", async () => {
    const q = new TurnQueue();
    const log: string[] = [];
    const a = q.run(async () => { log.push("a1"); await later(20); log.push("a2"); throw new Error("x"); });
    const b = q.run(async () => { log.push("b"); return 7; });
    await expect(a).rejects.toThrow("x");
    expect(await b).toBe(7);
    expect(log).toEqual(["a1", "a2", "b"]);
    expect(q.isBusy()).toBe(false);
    expect(q.abort()).toBe(false);
  });
  it("abort() releases a turn that ignores its signal and drops the waiting ones", async () => {
    const q = new TurnQueue();
    const ran = vi.fn(async () => {});
    const first = q.run(() => new Promise(() => {}));
    const second = q.run(ran);
    await later(5);
    expect(q.abort()).toBe(true);
    await expect(first).rejects.toMatchObject({ reason: "cancelled" });
    await expect(second).rejects.toMatchObject({ reason: "cancelled" });
    expect(ran).not.toHaveBeenCalled();
    expect(await q.run(async () => "sigue")).toBe("sigue");
  });
  it("a turn has a time limit", async () => {
    await expect(new TurnQueue(20).run(() => new Promise(() => {}))).rejects.toMatchObject({ reason: "timeout" });
  });
});

describe("SpeechOutput", () => {
  const result = (cancelled = false) => ({ audio: new Uint8Array(), text: "", duration: 0, voice: "", cancelled });
  const output = (synthesize: (t: string) => Promise<ReturnType<typeof result>>, extra: object = {}) => {
    const onEnd = vi.fn();
    const pronunciation = new PronunciationDictionary();
    pronunciation.set("Alex", "Álex");
    return { onEnd, out: new SpeechOutput({ provider: { name: "p", synthesize, stop: async () => {} }, pronunciation, voiceFor: () => ({}), logger, onEnd, ...extra }) };
  };
  it("waits for the previous answer and applies the pronunciation", async () => {
    const said: string[] = [];
    const { out } = output(async (t) => { said.push(t); await later(5); return result(); });
    expect(await Promise.all([out.speak({ text: "Hola, Alex" }), out.speak({ text: "Dos" })])).toEqual([true, true]);
    expect(said).toEqual(["Hola, Álex", "Dos"]);
  });
  it("stop() drops the queue", async () => {
    let end!: () => void;
    const said: string[] = [];
    const { out, onEnd } = output((t) => { said.push(t); return new Promise((r) => { end = () => r(result(true)); }); });
    const both = Promise.all([out.speak({ text: "uno" }), out.speak({ text: "dos" })]);
    await later(5);
    await out.stop();
    end();
    expect(await both).toEqual([false, false]);
    expect(said).toEqual(["uno"]);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith(true);
  });
  it("uses the fallback voice, and a total failure ends the speaking state", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const broken = async () => { throw new Error("sin audio"); };
    const fallback = { name: "f", synthesize: vi.fn(async () => result()) };
    expect(await output(broken, { fallback }).out.speak({ text: "hola" })).toBe(true);
    const echoGuard = new EchoGuard(0);
    const { out } = output(broken, { echoGuard });
    expect(await out.speak({ text: "hola" })).toBe(false);
    expect([out.isSpeaking(), echoGuard.isActive()]).toEqual([false, false]);
    vi.restoreAllMocks();
  });
  it("does not read marks or full addresses, and shortens at a sentence", () => {
    expect(cleanForSpeech("## Título\n- **uno**\n- [dos](https://x.test/a)\nver https://www.example.com/a?b=1")).toBe("Título. uno. dos. ver example.com");
    expect(cleanForSpeech("usa snake_case y 2 * 3")).toBe("usa snake_case y 2 * 3");
    const long = shortenForSpeech("Una frase completa. ".repeat(60));
    expect(long.length).toBeLessThan(650);
    expect(long).toMatch(/completa\. El resto lo tienes en pantalla\.$/);
  });
});

describe("VoiceLoop", () => {
  const setup = (speaking = false) => {
    const state = { partial: "", final: "", done: "", speaking };
    const recognizer = {
      acceptWaveform: () => state.done !== "",
      result: () => ({ text: state.done }),
      partialResult: () => ({ partial: state.partial }),
      finalResult: () => ({ text: state.final }),
      reset: vi.fn(),
      free: vi.fn(),
    };
    const heard: Array<[string, number, boolean]> = [];
    const loop = new VoiceLoop({ recognizer, onUtterance: (t, a, overlapped) => heard.push([t, a?.length ?? 0, overlapped]), isSpeaking: () => state.speaking, hasWakeWord, silenceMs: 500, stalledMs: 5000 });
    /** Audio of this length, in pieces of 100 ms, as the microphone sends it. */
    const listen = (ms: number) => { for (let t = 0; t < ms; t += 100) loop.handleAudio(new Uint8Array(3200)); };
    return { state, recognizer, heard, loop, listen };
  };
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("ends the sentence after a silence and keeps the wake word of the partial", () => {
    const { state, listen, heard } = setup();
    state.partial = "oye ev abre gemini";
    state.final = "abre gemini";
    listen(500);
    expect(heard).toEqual([]);
    listen(100);
    expect(heard).toEqual([["oye ev abre gemini", 6 * 3200, false]]);
  });
  it("audio that arrives late on a busy PC does not cut the sentence", () => {
    const { state, listen, heard } = setup();
    state.partial = "recuérdame comprar pan";
    listen(200);
    vi.advanceTimersByTime(3000);
    state.partial = state.final = "recuérdame comprar pan en diez minutos";
    listen(600);
    expect(heard.map((h) => h[0])).toEqual(["recuérdame comprar pan en diez minutos"]);
  });
  it("a microphone that stops sending still ends the sentence", () => {
    const { state, listen, heard } = setup();
    state.partial = "abre gemini";
    listen(100);
    vi.advanceTimersByTime(4999);
    expect(heard).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(heard).toHaveLength(1);
  });
  it("marks the sentences that mix with EV's voice, until reset() forgets them", () => {
    const { state, loop, listen, heard } = setup(true);
    state.partial = "según la página";
    listen(100);
    state.speaking = false;
    listen(500);
    expect(heard).toEqual([["según la página", 6 * 3200, true]]);
    state.speaking = true;
    listen(100);
    loop.reset();
    state.speaking = false;
    listen(600);
    expect(heard[1]![2]).toBe(false);
  });
  it("Vosk's own end cancels the timer, so the sentence is not repeated", () => {
    const { state, loop, heard } = setup();
    state.partial = "abre gemini";
    loop.handleAudio(new Uint8Array(3200));
    state.done = "abre gemini";
    loop.handleAudio(new Uint8Array(3200));
    vi.advanceTimersByTime(2000);
    expect(heard).toHaveLength(1);
  });
  it("does not cut by silence while EV speaks, and close() frees the recognizer once", () => {
    const { state, loop, listen, heard, recognizer } = setup(true);
    state.partial = "encontré cinco";
    listen(5000);
    vi.advanceTimersByTime(20_000);
    expect(heard).toEqual([]);
    loop.close();
    loop.close();
    loop.handleAudio(new Uint8Array(3200));
    expect(recognizer.free).toHaveBeenCalledTimes(1);
  });
});

describe("Microphone", () => {
  const mic = (spawnImpl: ReturnType<typeof fakeProcesses>["spawnImpl"], extra: object = {}) =>
    new Microphone({ spawnImpl, soxPath: "sox-de-prueba", settleMs: 10, restartMs: 10, stallMs: 5000, ...extra });
  const events = (m: Microphone) => {
    const log: string[] = [];
    m.on("up", () => log.push("up"));
    m.on("down", (r: string) => log.push(`down ${r}`));
    return log;
  };

  it("says so when SoX closes and recovers alone", async () => {
    const { spawnImpl, children } = fakeProcesses();
    const m = mic(spawnImpl);
    const log = events(m);
    await m.start();
    children[0]!.stdout.emit("data", Buffer.alloc(4));
    expect(m.isActive()).toBe(true);
    children[0]!.stderr.emit("data", Buffer.from("device unplugged"));
    children[0]!.exit(2);
    await vi.waitFor(() => expect(children).toHaveLength(2));
    children[1]!.stdout.emit("data", Buffer.alloc(4));
    expect(log).toEqual(["up", "down device unplugged", "up"]);
    await m.stop();
    expect(children[1]!.killed).toBe(true);
    await later(40);
    expect(children).toHaveLength(2);
  });
  it("restarts a capture that stopped sending audio", async () => {
    const { spawnImpl, children } = fakeProcesses();
    const m = mic(spawnImpl, { stallMs: 60 });
    await m.start();
    await vi.waitFor(() => expect(children.length).toBeGreaterThan(1));
    expect(children[0]!.killed).toBe(true);
    await m.stop();
  });
  it("a failed start rejects, leaves nothing running and can be tried again", async () => {
    let broken = true;
    const { spawnImpl, children } = fakeProcesses((c) => { if (broken) c.exit(1); });
    const m = mic(spawnImpl);
    await expect(m.start()).rejects.toThrow("MIC_START_FAILED");
    await later(30);
    expect(children).toHaveLength(1);
    broken = false;
    await m.start();
    expect(children).toHaveLength(2);
    await m.stop();
  });
});
