import { fork, type ForkOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecognizerProcess, type RecognizerMessage, type RecognizerRequest } from "../../src/voice/recognizerProcess.js";

class FakeChild extends EventEmitter {
  connected = true;
  sent: RecognizerRequest[] = [];
  hung = false;
  kill = vi.fn(() => { this.exit(null); return true; });
  send(message: RecognizerRequest) {
    if (message.type !== "check") this.sent.push(message);
    else if (!this.hung) this.say({ type: "alive" });
    return true;
  }
  say(message: RecognizerMessage) { this.emit("message", message); }
  exit(code: number | null) {
    if (!this.connected) return;
    this.connected = false;
    this.emit("exit", code);
  }
}

function setup(maxRestarts = 2) {
  const children: FakeChild[] = [];
  const forkImpl = vi.fn((_file: string, _args: string[], _options: ForkOptions) => {
    children.push(new FakeChild());
    return children.at(-1)!;
  });
  const events = { onPartial: vi.fn(), onUtterance: vi.fn(), onDown: vi.fn(), onUp: vi.fn() };
  const recognizer = new RecognizerProcess({ modelPath: "modelo", ...events, forkImpl: forkImpl as unknown as typeof fork, maxRestarts, restartMs: 100 });
  const start = async () => {
    const started = recognizer.start();
    children[0]!.say({ type: "ready" });
    await started;
  };
  return { recognizer, children, forkImpl, start, ...events };
}
const chunk = new Uint8Array(3200);

describe("RecognizerProcess", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("starts only when the model is loaded, and drops the audio from before", async () => {
    const t = setup();
    const started = t.recognizer.start();
    t.recognizer.write(chunk, false);
    expect(t.recognizer.isReady()).toBe(false);
    expect(t.children[0]!.sent).toEqual([]);
    t.children[0]!.say({ type: "ready" });
    await started;
    t.recognizer.write(chunk, true);
    expect(t.children[0]!.sent).toEqual([{ type: "reset", epoch: 0 }, { type: "audio", chunk, speaking: true }]);
    const [file, args, options] = t.forkImpl.mock.calls[0]!;
    expect(file).toMatch(/recognizerChild\.ts$/);
    expect(args).toEqual(["modelo"]);
    expect(options).toMatchObject({ serialization: "advanced" });
  });

  it("passes on what it hears, except what was said before a reset", async () => {
    const t = setup();
    await t.start();
    const [child] = t.children;
    child!.say({ type: "partial", text: "oye ev", epoch: 0 });
    child!.say({ type: "utterance", text: "oye ev para", audio: new Uint8Array([1, 2]), overlapped: true, epoch: 0 });
    expect(t.onPartial).toHaveBeenCalledExactlyOnceWith("oye ev");
    expect(t.onUtterance).toHaveBeenCalledExactlyOnceWith("oye ev para", Buffer.from([1, 2]), true);
    t.recognizer.reset();
    child!.say({ type: "utterance", text: "palabras de EV", audio: undefined, overlapped: false, epoch: 0 });
    child!.say({ type: "partial", text: "palabras de EV", epoch: 0 });
    child!.say({ type: "utterance", text: "abre Gemini", audio: undefined, overlapped: false, epoch: 1 });
    expect(t.onPartial).toHaveBeenCalledTimes(1);
    expect(t.onUtterance.mock.calls.map((c) => c[0])).toEqual(["oye ev para", "abre Gemini"]);
  });

  it("explains a model that cannot load, and does not try again", async () => {
    const failed = setup();
    const loading = failed.recognizer.start();
    failed.children[0]!.say({ type: "failed", error: "VOSK_MODEL_NOT_FOUND: x" });
    failed.children[0]!.exit(1);
    await expect(loading).rejects.toThrow("VOSK_MODEL_NOT_FOUND");
    const crashed = setup();
    const crash = crashed.recognizer.start();
    crashed.children[0]!.exit(3221225477);
    await expect(crash).rejects.toThrow(/^VOSK_LOAD_FAILED/);
    await vi.advanceTimersByTimeAsync(1000);
    expect([failed.children.length, crashed.children.length]).toEqual([1, 1]);
    expect(crashed.onDown).not.toHaveBeenCalled();
  });

  it("comes back after a crash, a limited number of times", async () => {
    const t = setup(2);
    await t.start();
    t.recognizer.reset();
    t.children[0]!.exit(1);
    expect(t.onDown).toHaveBeenLastCalledWith(true, expect.stringContaining("código 1"));
    await vi.advanceTimersByTimeAsync(100);
    // Its results are accepted at once: it learns the current epoch
    t.children[1]!.say({ type: "ready" });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.children[1]!.sent).toEqual([{ type: "reset", epoch: 1 }]);
    expect(t.onUp).toHaveBeenCalledTimes(1);
    t.children[1]!.exit(1);
    await vi.advanceTimersByTimeAsync(100);
    t.children[2]!.exit(1); // While loading
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.children).toHaveLength(3);
    expect(t.onDown.mock.calls.map((c) => c[0])).toEqual([true, true, false]);
  });

  it("restarts a process that stops answering, and leaves alone one that is only slow", async () => {
    const t = setup();
    await t.start();
    const [child] = t.children;
    child!.hung = true;
    await vi.advanceTimersByTimeAsync(40_000);
    child!.say({ type: "partial", text: "oye", epoch: 0 }); // late, but it works
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.onDown).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(child!.kill).toHaveBeenCalledTimes(1);
    expect(t.onDown).toHaveBeenCalledExactlyOnceWith(true, expect.stringContaining("dejó de responder"));
    await vi.advanceTimersByTimeAsync(100);
    t.children[1]!.say({ type: "ready" });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(t.onUp).toHaveBeenCalledTimes(1);
    expect(t.children).toHaveLength(2);
  });

  it("crashes far apart do not use up the attempts", async () => {
    const t = setup(1);
    await t.start();
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(3_600_000);
      t.children[i]!.exit(1);
      await vi.advanceTimersByTimeAsync(100);
      t.children[i + 1]!.say({ type: "ready" });
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(t.onDown.mock.calls.map((c) => c[0])).toEqual([true, true, true]);
    expect(t.recognizer.isReady()).toBe(true);
  });

  it.each(["loading", "working", "waiting to restart"])("stop() while %s leaves nothing running", async (moment) => {
    const t = setup();
    const started = t.recognizer.start();
    const outcome = started.catch((e: Error) => e.message);
    if (moment !== "loading") t.children[0]!.say({ type: "ready" });
    if (moment === "waiting to restart") {
      await started;
      t.children[0]!.exit(1);
      t.onDown.mockClear();
    }
    t.recognizer.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.children).toHaveLength(1);
    expect(t.children[0]!.connected).toBe(false);
    expect(t.onDown).not.toHaveBeenCalled();
    if (moment === "loading") expect(await outcome).toMatch(/^VOSK_LOAD_FAILED/);
  });
});

it("the real process starts, reports a missing model and ends", async () => {
  let child!: ReturnType<typeof fork>;
  const forkImpl = ((file: string, args: string[], options: ForkOptions) => (child = fork(file, args, { ...options, execArgv: ["--import", "tsx"] }))) as typeof fork;
  const recognizer = new RecognizerProcess({ modelPath: "no-existe", onPartial: vi.fn(), onUtterance: vi.fn(), onDown: vi.fn(), onUp: vi.fn(), forkImpl });
  await expect(recognizer.start()).rejects.toThrow("VOSK_MODEL_NOT_FOUND");
  await vi.waitFor(() => expect(child.exitCode).toBe(1), { timeout: 5000 });
});
