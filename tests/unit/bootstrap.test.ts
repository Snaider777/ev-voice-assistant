import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import { EngineHeartbeat, handleUIAction, type BridgeActionDeps } from "../../src/bootstrap/bridgeActions.js";
import { voiceOptionsFor } from "../../src/bootstrap/engine.js";
import { lockDataFolder } from "../../src/bootstrap/instanceLock.js";
import { LLMHealth } from "../../src/bootstrap/llmHealth.js";
import { createReminderAnnouncer } from "../../src/bootstrap/reminders.js";
import { startRepl } from "../../src/bootstrap/repl.js";
import { createShutdown } from "../../src/bootstrap/shutdown.js";
import { Snapshots } from "../../src/bootstrap/snapshots.js";
import { createToolServices, productivityDir } from "../../src/bootstrap/tools.js";
import { isVoiceRequested, startVoice, voiceFailureMessage, type VoiceDeps } from "../../src/bootstrap/voice.js";
import { loadConfig } from "../../src/config/index.js";
import { MemoryStore } from "../../src/core/memory/store.js";
import { createPrimaryProfile, createSecondaryProfile } from "../../src/core/users/defaults.js";
import { createLogger } from "../../src/logging/index.js";
import { MockLLMProvider } from "../../src/providers/llm/mock.js";
import { LLMError, type LLMProvider } from "../../src/providers/llm/types.js";
import { NoteStore, ReminderStore } from "../../src/tools/productivity/index.js";
import type { DesktopEvent } from "../../src/ui/desktopBridge.js";
import { EchoGuard } from "../../src/voice/echoGuard.js";
import { Microphone } from "../../src/voice/microphone.js";
import type { RecognizerEvents } from "../../src/voice/recognizerProcess.js";
import { fakeProcesses } from "../helpers/fakeProcess.js";

const logger = createLogger({ level: "error" });
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-boot-")); });
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("Snapshots: only the active user's data and the shared items", () => {
  async function setup() {
    const memory = new MemoryStore({ basePath: path.join(dir, "memory") });
    const notes = new NoteStore(path.join(dir, "p"));
    const reminders = new ReminderStore(path.join(dir, "p"));
    const add = (ownerType: "USER" | "SHARED", content: string, ownerId?: string) =>
      memory.remember({ ownerType, ownerId, content, category: ownerType === "SHARED" ? "SHARED_MEMORY" : "USER_PREFERENCE" });
    const ids = {
      alexMemory: (await add("USER", "respuestas cortas", "alex")).id,
      samMemory: (await add("USER", "secreto de Sam", "sam")).id,
      shared: (await add("SHARED", "wifi del salón")).id,
      samNote: notes.add("sam", "nota de Sam").id,
      sharedNote: notes.add("sam", "comprar pan", true).id,
      samReminder: reminders.add("sam", "médico", new Date(Date.now() + 3_600_000)).id,
    };
    return { ids, snapshots: new Snapshots({ memory, notes, reminders }) };
  }
  it("lists", async () => {
    const { snapshots } = await setup();
    expect(snapshots.list("memory", "alex").map((i) => i.text).sort()).toEqual(["respuestas cortas", "wifi del salón"]);
    expect(snapshots.list("notes", "alex")).toEqual([expect.objectContaining({ text: "comprar pan", shared: true })]);
    expect(snapshots.list("reminders", "alex")).toEqual([]);
    expect(snapshots.list("reminders", "sam")[0]).toMatchObject({ text: "médico", detail: expect.any(String) });
  });
  it("deletes", async () => {
    const { snapshots, ids } = await setup();
    expect(await snapshots.remove("memory", ids.samMemory, "alex")).toBe(false);
    expect(await snapshots.remove("notes", ids.samNote, "alex")).toBe(false);
    expect(await snapshots.remove("reminders", ids.samReminder, "alex")).toBe(false);
    expect(snapshots.list("memory", "sam").map((i) => i.id)).toContain(ids.samMemory);
    expect(await snapshots.remove("memory", ids.alexMemory, "alex")).toBe(true);
    expect(await snapshots.remove("memory", ids.shared, "alex")).toBe(true);
    expect(snapshots.list("memory", "alex")).toEqual([]);
  });
  it("shows no memories when memory is off", async () => {
    const off = new Snapshots({ memory: null, notes: new NoteStore(dir), reminders: new ReminderStore(dir) });
    expect(off.list("memory", "alex")).toEqual([]);
    expect(await off.remove("memory", "x", "alex")).toBe(false);
  });
});

describe("window actions", () => {
  function deps(user: string | null = "alex") {
    const events: DesktopEvent[] = [];
    const conversation = { handleTyped: vi.fn(async () => {}), confirm: vi.fn(async () => {}), stop: vi.fn(async () => {}), setPaused: vi.fn(), sendState: vi.fn(), close: vi.fn(async () => {}) };
    const snapshots = { list: vi.fn(() => [{ id: "1", text: "uno" }]), remove: vi.fn(async () => true) };
    const d: BridgeActionDeps = { conversation, snapshots, getActiveUserId: () => user, emit: (e) => events.push(e), sendEngineInfo: vi.fn(), sendNowPlaying: vi.fn(), logger };
    return { d, events, conversation, snapshots };
  }
  it("routes each one", async () => {
    const { d, conversation } = deps();
    await handleUIAction({ type: "command", text: "hola" }, d);
    await handleUIAction({ type: "confirm", id: "q", accept: true }, d);
    await handleUIAction({ type: "stop" }, d);
    await handleUIAction({ type: "pause", paused: true }, d);
    await handleUIAction({ type: "hello" }, d);
    await handleUIAction({ type: "shutdown" }, d);
    expect(conversation.handleTyped).toHaveBeenCalledWith("hola");
    expect(conversation.confirm).toHaveBeenCalledWith("q", true);
    expect(conversation.stop).toHaveBeenCalled();
    expect(conversation.setPaused).toHaveBeenCalledWith(true);
    expect(conversation.sendState).toHaveBeenCalled();
    expect(d.sendEngineInfo).toHaveBeenCalled();
    expect(d.sendNowPlaying).toHaveBeenCalledTimes(1);
    expect(conversation.close).toHaveBeenCalled();
  });
  it("a ping has no answer", async () => {
    const { d, events, conversation } = deps();
    await handleUIAction({ type: "ping" }, d);
    expect(events).toEqual([]);
    expect(d.sendEngineInfo).not.toHaveBeenCalled();
    expect(conversation.sendState).not.toHaveBeenCalled();
  });
  it("delete uses the active user and answers with the new list", async () => {
    const { d, events, snapshots } = deps("sam");
    await handleUIAction({ type: "delete", topic: "notes", id: "n" }, d);
    expect(snapshots.remove).toHaveBeenCalledWith("notes", "n", "sam");
    expect(events).toEqual([{ type: "activity", text: "Eliminado" }, { type: "snapshot", topic: "notes", userId: "sam", items: [{ id: "1", text: "uno" }] }]);
  });
  it("without an active user nothing is read or deleted", async () => {
    const { d, events, snapshots } = deps(null);
    await handleUIAction({ type: "query", topic: "memory" }, d);
    await handleUIAction({ type: "delete", topic: "memory", id: "m" }, d);
    expect(snapshots.list).not.toHaveBeenCalled();
    expect(snapshots.remove).not.toHaveBeenCalled();
    expect(events[0]).toEqual({ type: "snapshot", topic: "memory", userId: null, items: [] });
    expect(events[1]).toMatchObject({ text: expect.stringContaining("No pude") });
  });
  it("heartbeat every 5 seconds", () => {
    vi.useFakeTimers();
    const emit = vi.fn();
    const beat = new EngineHeartbeat(() => ({ llm: { provider: "mock", model: "m", ready: false }, voice: { ready: false }, activeUserId: null, permissionsMode: null }), emit);
    beat.start();
    vi.advanceTimersByTime(10_000);
    beat.stop();
    vi.advanceTimersByTime(10_000);
    expect(emit).toHaveBeenCalledTimes(3);
  });
});

it("a reminder is told only to its owner", () => {
  let active = "sam";
  let question = true;
  const conversation = { announce: vi.fn(), notify: vi.fn(), hasQuestion: () => question };
  const onDue = createReminderAnnouncer({ conversation, getActiveUserId: () => active, getProfile: () => createPrimaryProfile() });
  const reminder = { id: "r", ownerId: "alex", text: "llamar al banco", dueAt: new Date().toISOString(), createdAt: new Date().toISOString() } as Parameters<typeof onDue>[0];
  // Not even the hint: whoever answers "vale" to it would answer EV's question
  expect(onDue(reminder)).toBe(false);
  expect(conversation.notify).not.toHaveBeenCalled();
  question = false;
  expect([onDue(reminder), onDue(reminder)]).toEqual([false, false]);
  expect(conversation.notify).toHaveBeenCalledExactlyOnceWith("Hay un recordatorio para Alex.");
  expect(conversation.announce).not.toHaveBeenCalled();
  active = "alex";
  expect(onDue(reminder)).toBe(true);
  expect(conversation.announce).toHaveBeenCalledWith({ text: expect.stringContaining("llamar al banco"), userId: "alex" });
});

describe("LLMHealth", () => {
  const provider = (chat: LLMProvider["chat"]): LLMProvider => ({ name: "x", chat });
  it("follows the real answers", async () => {
    const onChange = vi.fn();
    let error: Error | null = null;
    const health = new LLMHealth(provider(async () => { if (error) throw error; return { content: "ok" }; }), onChange);
    await health.chat({ messages: [] });
    expect(health.ready).toBe(true);
    error = new LLMError("ABORTED", "x");
    await expect(health.chat({ messages: [] })).rejects.toThrow();
    expect(health.ready).toBe(true);
    error = new Error("ECONNREFUSED");
    await expect(health.chat({ messages: [] })).rejects.toThrow();
    expect(health.ready).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);
  });
  it("the mock is never ready", async () => {
    const health = new LLMHealth(new MockLLMProvider(), vi.fn());
    health.start();
    await new Promise((r) => setTimeout(r, 10));
    expect(health.ready).toBe(false);
    health.stop();
  });
});

describe("terminal", () => {
  it("runs lines in order, 'cancela' does not wait, and the end of input closes EV", async () => {
    const log: string[] = [];
    let release!: () => void;
    const conversation = {
      handleTyped: async (t: string) => {
        log.push(t);
        if (t === "uno") await new Promise<void>((r) => { release = r; });
      },
      idle: async () => {},
      close: async () => void log.push("close"),
    };
    const input = new PassThrough();
    startRepl({ conversation, input, output: new PassThrough() });
    input.write("uno\n");
    await vi.waitFor(() => expect(log).toEqual(["uno"]));
    input.write("dos\ncancela\n");
    await vi.waitFor(() => expect(log).toEqual(["uno", "cancela"]));
    release();
    input.end();
    await vi.waitFor(() => expect(log).toEqual(["uno", "cancela", "dos", "close"]));
  });

  it.each([
    ["at the keyboard 'salir' does not wait for the running task", true, ["uno", "close"]],
    ["in redirected input 'salir' waits for the answers", false, ["uno"]],
  ])("%s", async (_name, isTTY, expected) => {
    const log: string[] = [];
    const conversation = {
      handleTyped: (t: string) => { log.push(t); return new Promise<void>(() => {}); },
      idle: async () => {},
      close: async () => void log.push("close"),
    };
    const input = Object.assign(new PassThrough(), { isTTY });
    const repl = startRepl({ conversation, input, output: new PassThrough() });
    input.write("uno\n");
    await vi.waitFor(() => expect(log).toEqual(["uno"]));
    input.write("salir\n");
    await new Promise((r) => setTimeout(r, 50));
    expect(log).toEqual(expected);
    repl.stop();
  });
});

describe.runIf(process.platform === "win32")("starting EV twice", () => {
  it("only the first one gets the data folder", async () => {
    expect(await lockDataFolder(path.join(dir, "memory"))).toBe(true);
    expect(await lockDataFolder(path.join(dir, "MEMORY"))).toBe(false);
    expect(await lockDataFolder(path.join(dir, "other"))).toBe(true);
    // The same data through a link
    fs.symlinkSync(path.join(dir, "memory"), path.join(dir, "link"), "junction");
    expect(await lockDataFolder(path.join(dir, "link"))).toBe(false);
  });

  it.each([
    [0, { closesWindow: true, pauses: false }],
    [1, { closesWindow: true, pauses: true }],
    [3, { closesWindow: false, pauses: false }],
  ])("Iniciar_EV.bat with exit code %i", (code, { closesWindow, pauses }) => {
    // Only the end of the file, with harmless commands instead of the engine, taskkill and the waits
    const bat = fs.readFileSync(path.resolve("Iniciar_EV.bat"), "utf-8");
    const tail = bat
      .slice(bat.indexOf("call npx tsx"))
      .replace("call npx tsx src/index.ts", `cmd /c exit ${code}`)
      .replace(/^taskkill .*$/m, "echo CLOSES_WINDOW& ver > nul")
      .replace(/\bpause\b/, "echo PAUSES")
      .replace(/^\s*timeout .*$/m, "rem wait");
    expect(tail).not.toMatch(/taskkill|tsx/);
    const file = path.join(dir, "end.bat");
    fs.writeFileSync(file, `@echo off\r\n${tail}`);
    const run = spawnSync("cmd.exe", ["/c", file], { encoding: "utf-8", windowsHide: true });
    expect(run.status).toBe(code);
    expect(run.stdout.includes("CLOSES_WINDOW")).toBe(closesWindow);
    expect(run.stdout.includes("PAUSES")).toBe(pauses);
  });
});

it("shutdown runs once, and a step that hangs or fails does not block the exit", async () => {
  const log: string[] = [];
  const exit = vi.fn();
  const stop = createShutdown(
    [{ name: "a", run: () => { throw new Error("x"); } }, { name: "b", run: () => new Promise(() => {}) }, { name: "c", run: () => log.push("c") }],
    exit,
    (name) => log.push(`error ${name}`),
    20,
  );
  await Promise.all([stop(), stop()]);
  expect(log).toEqual(["error a", "error b", "c"]);
  expect(exit).toHaveBeenCalledExactlyOnceWith(0);
});

it("each user has their own voice settings", () => {
  const tts = { provider: "piper" as const, voice: "general", speed: 1.2, pitch: 1, volume: 0.8 };
  const own = createSecondaryProfile();
  own.preferences = { ...own.preferences, voice: "voz_sam", speechRate: 0.5 };
  expect(voiceOptionsFor(own, tts, "es")).toMatchObject({ voice: "voz_sam", speed: 0.6, volume: 0.8 });
  expect(voiceOptionsFor(undefined, tts, "es")).toEqual({ voice: "general", speed: 1.2, volume: 0.8, language: "es" });
});

it("registers every tool once and keeps notes next to the memory", () => {
  const config = loadConfig(path.resolve("config/default.json"));
  config.memory.basePath = path.join(dir, "memory");
  const { tools } = createToolServices(config, logger, new MockLLMProvider(), () => null);
  const names = tools.list().map((t) => t.name);
  expect(new Set(names).size).toBe(names.length);
  for (const name of ["get_time", "web_search", "get_weather", "open_browser", "prepare_message", "delete_file"]) expect(names).toContain(name);
  expect(names.some((n) => n.includes("reminder"))).toBe(true);
  expect(productivityDir(config)).toBe(path.join(dir, "productivity"));
});

describe("startVoice", () => {
  /** Hears the same sentence in every piece of audio. */
  function recognizer(start: () => Promise<void> = async () => {}) {
    let events!: RecognizerEvents;
    let ready = false;
    const fake = {
      start: async () => { await start(); ready = true; },
      stop: vi.fn(() => { ready = false; }),
      isReady: () => ready,
      write: vi.fn(() => events.onUtterance("oye ev abre gemini", undefined, false)),
      reset: vi.fn(),
    };
    return {
      fake,
      create: (e: RecognizerEvents) => { events = e; return fake; },
      crash: (restarting: boolean) => { ready = false; events.onDown(restarting, "código 1"); },
      recover: () => { ready = true; events.onUp(); },
    };
  }
  function deps(): VoiceDeps & { heard: string[]; micStates: boolean[]; reasons: Array<string | undefined>; loading: boolean[] } {
    const heard: string[] = [];
    const micStates: boolean[] = [];
    const reasons: Array<string | undefined> = [];
    const loading: boolean[] = [];
    const conversation = { handleSpoken: async (t: string) => void heard.push(t), handlePartial: vi.fn(), attachVoice: vi.fn(), setListening: vi.fn() };
    return {
      heard, micStates, reasons, loading, logger, config: loadConfig(path.resolve("config/default.json")), assistant: {} as never, conversation: conversation as never,
      pronunciation: {} as never, profiles: [], tts: { name: "mock" } as never, echoGuard: new EchoGuard(), isSpeaking: () => false,
      onMicrophone: (w, reason, l = false) => { micStates.push(w); reasons.push(reason); loading.push(l); },
    };
  }
  it("a microphone that fails leaves nothing running", async () => {
    const d = deps();
    const r = recognizer();
    const createWhisper = vi.fn(() => null);
    const { spawnImpl } = fakeProcesses((c) => c.exit(1));
    await expect(
      startVoice(d, { createRecognizer: r.create, createMicrophone: () => new Microphone({ spawnImpl, soxPath: "x", settleMs: 20 }), createWhisper }),
    ).rejects.toThrow("MIC_START_FAILED");
    expect(r.fake.stop).toHaveBeenCalled();
    expect(createWhisper).not.toHaveBeenCalled();
    expect(d.conversation.attachVoice).not.toHaveBeenCalled();
  });
  it("hears, reports a lost microphone and stops everything", async () => {
    const d = deps();
    const r = recognizer();
    const { spawnImpl, children } = fakeProcesses();
    const voice = await startVoice(d, { createRecognizer: r.create, createMicrophone: () => new Microphone({ spawnImpl, soxPath: "x", settleMs: 5, restartMs: 5 }), createWhisper: () => null });
    children[0]!.stdout.emit("data", Buffer.alloc(320));
    expect(d.heard).toEqual(["oye ev abre gemini"]);
    children[0]!.exit(1);
    await vi.waitFor(() => expect(children).toHaveLength(2));
    children[1]!.stdout.emit("data", Buffer.alloc(320));
    expect(d.micStates).toEqual([true, false, true]);
    await voice.stop();
    expect(children[1]!.killed).toBe(true);
    expect(r.fake.stop).toHaveBeenCalledTimes(1);
  });
  it("closing EV while the model loads stops the recognizer and never opens the microphone", async () => {
    const closing = new AbortController();
    const r = recognizer(() => new Promise((_, reject) => closing.signal.addEventListener("abort", () => setTimeout(() => reject(new Error("VOSK_LOAD_FAILED")), 1))));
    const { spawnImpl, children } = fakeProcesses();
    const starting = startVoice({ ...deps(), signal: closing.signal }, { createRecognizer: r.create, createMicrophone: () => new Microphone({ spawnImpl, soxPath: "x", settleMs: 5 }), createWhisper: () => null });
    closing.abort();
    expect(r.fake.stop).toHaveBeenCalled();
    await expect(starting).rejects.toThrow();
    expect(children).toHaveLength(0);
  });
  it("does not say that it can hear when the recognizer ends while the microphone opens", async () => {
    const d = deps();
    const r = recognizer();
    const { spawnImpl, children } = fakeProcesses();
    const starting = startVoice(d, { createRecognizer: r.create, createMicrophone: () => new Microphone({ spawnImpl, soxPath: "x", settleMs: 20 }), createWhisper: () => null });
    setTimeout(() => r.crash(true), 5);
    await expect(starting).rejects.toThrow("VOSK_LOAD_FAILED");
    expect(d.conversation.setListening).not.toHaveBeenCalled();
    expect(children[0]!.killed).toBe(true);
  });
  it("reports a recognizer that crashes, comes back and finally gives up", async () => {
    const d = deps();
    const r = recognizer();
    const { spawnImpl, children } = fakeProcesses();
    await startVoice(d, { createRecognizer: r.create, createMicrophone: () => new Microphone({ spawnImpl, soxPath: "x", settleMs: 5, restartMs: 5 }), createWhisper: () => null });
    children[0]!.stdout.emit("data", Buffer.alloc(320));
    r.crash(true);
    r.recover();
    r.crash(false);
    expect(d.micStates).toEqual([true, false, true, false]);
    expect(d.loading).toEqual([false, true, false, false]);
    expect(d.reasons[3]).toMatch(/Cierra EV/);
    // Without a recognizer the microphone does not stay open
    expect(children[0]!.killed).toBe(true);
  });
  it.each([["whisper", undefined], ["whisper", "porcupine"], ["vosk", "porcupine"], ["faster-whisper", undefined]] as const)("with stt=%s and wake=%s, 'oye ivi' still wakes EV", async (stt, wake) => {
    vi.stubEnv("EV_WAKE_PROVIDER", wake);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const d = deps();
    d.config.stt.provider = stt;
    const { spawnImpl } = fakeProcesses();
    const voice = await startVoice(d, { createRecognizer: recognizer().create, createMicrophone: () => new Microphone({ spawnImpl, soxPath: "x", settleMs: 5 }), createWhisper: () => null });
    const attached = vi.mocked(d.conversation.attachVoice).mock.calls[0]![0];
    expect((await attached.wake.detect("oye ivi abre spotify")).detected).toBe(true);
    expect(warn).toHaveBeenCalledTimes(wake ? 1 : 0);
    await voice.stop();
    warn.mockRestore();
    vi.unstubAllEnvs();
  });
  it("explains why it could not start and when it was asked for", () => {
    expect(voiceFailureMessage(new Error("SOX_NOT_FOUND: x"))).toMatch(/SoX/);
    expect(voiceFailureMessage(new Error("algo raro"))).not.toMatch(/algo raro/);
    expect([isVoiceRequested({ stt: { provider: "mock" } } as never, {}), isVoiceRequested({ stt: { provider: "vosk" } } as never, {})]).toEqual([false, true]);
  });
});
