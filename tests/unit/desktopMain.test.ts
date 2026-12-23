import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodeEvent, parseUIAction, type DesktopEvent, type UIAction } from "../../src/ui/desktopBridge.js";

const load = createRequire(import.meta.url);
const { parseAction, toRendererEvent, safeExternalUrl } = load("../../apps/desktop/src/main/packets.js");
const { resolveAppFile, readAppFile, isAppUrl } = load("../../apps/desktop/src/main/protocol.js");
const { EngineLink } = load("../../apps/desktop/src/main/engineLink.js");
const { anchor, cleanState, fitBounds, loadState, saveState } = load("../../apps/desktop/src/main/windowState.js");

const TOKEN = "a".repeat(48);
const EVENT_TOKEN = "e".repeat(48);
const packet = (event: DesktopEvent) => JSON.parse(encodeEvent(event, EVENT_TOKEN).toString());

describe("window packets", () => {
  const actions: UIAction[] = [
    { type: "command", text: "¿qué hora es?" },
    { type: "confirm", id: "q1", accept: true },
    { type: "stop" },
    { type: "pause", paused: true },
    { type: "query", topic: "memory" },
    { type: "delete", topic: "notes", id: "n1" },
    { type: "hello" },
    { type: "shutdown" },
  ];
  it.each(actions)("accepts the action $type, and the engine reads the same", (action) => {
    const parsed = parseAction({ ...action, extra: "x" });
    expect(parsed).toEqual(action);
    expect(parseUIAction(JSON.stringify({ ...parsed, token: TOKEN }), TOKEN)).toEqual(action);
  });

  it.each([
    [null],
    ["stop"],
    [{ type: "eval" }],
    [{ type: "command", text: " \u0000 " }],
    [{ type: "command", text: "x".repeat(2001) }],
    [{ type: "confirm", id: "q1", accept: "true" }],
    [{ type: "delete", topic: "files", id: "1" }],
    [{ type: "delete", topic: "notes", id: "" }],
    [{ type: "pause" }],
  ])("rejects %j", (value) => expect(parseAction(value)).toBeNull());

  it("understands every event the engine can send", () => {
    const events: DesktopEvent[] = [
      { type: "status", status: { state: "speaking", isListening: true, activeUserId: "alex", spokenText: "hola" } },
      { type: "heard", text: "hola", userId: "alex" },
      { type: "response", text: "Hola, Alex.", userId: "alex", usedTool: "get_time" },
      { type: "nowPlaying", platform: "spotify", title: "Luces", isPlaying: true, shuffle: "on" },
      { type: "activity", text: "Buscando" },
      { type: "voice", spoken: "Hasta luego", state: "idle" },
      { type: "delta", id: "t1", text: "Ho" },
      { type: "confirmation", pending: { id: "q1", message: "¿Lo borro?", expiresAt: 5 } },
      { type: "confirmation", pending: null },
      { type: "engine", engine: { llm: { provider: "ollama", model: "m", ready: true }, voice: { ready: false, reason: "x" }, activeUserId: null, permissionsMode: "SAFE" } },
      { type: "snapshot", topic: "notes", userId: "sam", items: [{ id: "n1", text: "Pan", shared: true }] },
    ];
    for (const event of events) expect(toRendererEvent(packet(event)), event.type).not.toBeNull();
  });

  it("drops the token and malformed fields", () => {
    const event = toRendererEvent({ type: "snapshot", topic: "notes", userId: "SAM", token: TOKEN, items: [{ id: "1", text: "a", extra: 1 }, { id: 2, text: "b" }, null] });
    expect(event).toEqual({ type: "snapshot", topic: "notes", userId: "sam", items: [{ id: "1", text: "a", detail: "", shared: false }] });
    expect(toRendererEvent({ type: "status", status: { state: "hacking" } }).state).toBe("idle");
    expect(toRendererEvent({ type: "confirmation", pending: { id: "q", message: "¿?" } })).toBeNull();
  });

  it("opens only web addresses without credentials", () => {
    expect(safeExternalUrl("https://nodejs.org/es")).toBe("https://nodejs.org/es");
    for (const url of ["file:///C:/Windows", "javascript:alert(1)", "ms-settings:", "https://alex:clave@ejemplo.org", "nodejs.org", 5, `https://a.b/${"x".repeat(2100)}`]) {
      expect(safeExternalUrl(url), String(url)).toBeNull();
    }
  });
});

describe("ev:// scheme", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-app-"));
    fs.mkdirSync(path.join(dir, "app/src/renderer"), { recursive: true });
    fs.writeFileSync(path.join(dir, "app/index.html"), "<p>hola</p>");
    fs.writeFileSync(path.join(dir, "app/src/renderer/app.js"), "1");
    fs.writeFileSync(path.join(dir, "secret.js"), "secreto");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("serves the page and its modules", async () => {
    const root = path.join(dir, "app");
    expect((await readAppFile("ev://app/", root)).type).toContain("text/html");
    expect((await readAppFile("ev://app/src/renderer/app.js", root)).type).toContain("text/javascript");
    expect(await readAppFile("ev://app/src/renderer/missing.js", root)).toBeNull();
  });

  it.each([
    "ev://app/../secret.js",
    "ev://app/assets/..%2f..%2fsecret.js",
    "ev://app/assets/..%5c..%5csecret.js",
    "ev://app/assets/C:%5cWindows%5cwin.js",
    "ev://app/assets/a.png:stream.js",
    "ev://app/src/main.js",
    "ev://app/src/main/packets.js",
    "ev://app/package.json",
    "ev://app/node_modules/electron/index.js",
    "ev://app/%E0%A4%A",
    "ev://other/index.html",
    "file:///index.html",
  ])("refuses %s", (address) => expect(resolveAppFile(address, path.join(dir, "app"))).toBeNull());

  it("refuses a link that leaves the app", async () => {
    try {
      fs.symlinkSync(dir, path.join(dir, "app/assets"), "junction");
    } catch {
      return; // This account cannot create links
    }
    expect(await readAppFile("ev://app/assets/secret.js", path.join(dir, "app"))).toBeNull();
  });

  it("trusts only its own address", () => {
    expect(isAppUrl("ev://app/index.html")).toBe(true);
    for (const url of ["ev://application/", "file:///C:/index.html", "https://ejemplo.org/?ev://app/", undefined]) expect(isAppUrl(url)).toBe(false);
  });
});

describe("engine link", () => {
  class FakeSocket extends EventEmitter {
    static sent: Array<Record<string, unknown>> = [];
    bind() {}
    close() {}
    send(data: Buffer, _port: number, _host: string, done: (err: Error | null) => void) {
      FakeSocket.sent.push(JSON.parse(data.toString()));
      done(null);
    }
  }
  let now = 0;
  let session: { token: string; eventToken: string } | null;
  let states: string[];
  let events: Array<{ type: string }>;
  let link: InstanceType<typeof EngineLink>;
  const from = (event: DesktopEvent, key = EVENT_TOKEN) => link.receive(encodeEvent(event, key));
  const after = (ms: number) => {
    now += ms;
    link.tick();
  };
  const heartbeat: DesktopEvent = { type: "engine", engine: { llm: { provider: "mock", model: "m", ready: true }, voice: { ready: false }, activeUserId: "alex", permissionsMode: "NORMAL" } };

  beforeEach(() => {
    vi.useFakeTimers();
    now = 100_000;
    session = { token: TOKEN, eventToken: EVENT_TOKEN };
    states = [];
    events = [];
    FakeSocket.sent = [];
    link = new EngineLink({
      dgram: { createSocket: () => new FakeSocket() },
      readSession: () => session,
      now: () => now,
      onEvent: (e: { type: string }) => events.push(e),
      onConnection: (state: string, reason: string | null) => states.push(reason ? `${state}:${reason}` : state),
    });
    link.start();
  });
  afterEach(() => {
    link.stop();
    vi.useRealTimers();
  });

  it("greets the engine and is online only after hearing from it", async () => {
    expect(FakeSocket.sent).toEqual([{ type: "hello", token: TOKEN }]);
    expect(await link.send({ type: "command", text: "hola" })).toMatchObject({ ok: false });
    from(heartbeat);
    expect(states).toEqual(["online"]);
    expect(await link.send({ type: "command", text: "hola" })).toEqual({ ok: true });
  });

  it("goes offline 12 s after the last packet and never says that something was sent", async () => {
    from(heartbeat);
    after(11_000);
    expect(states).toEqual(["online"]);
    after(2000);
    expect(states).toEqual(["online", "offline:silent"]);
    FakeSocket.sent = [];
    expect(await link.send({ type: "command", text: "pon música" })).toMatchObject({ ok: false });
    expect(FakeSocket.sent.filter((p) => p.type === "command")).toEqual([]);
    from(heartbeat);
    expect(states.at(-1)).toBe("online");
  });

  it("notices a clean exit at once", async () => {
    from(heartbeat);
    session = null;
    after(1000);
    expect(states.at(-1)).toBe("offline:closed");
  });

  it("ignores packets without the token and learns a new one after a restart", () => {
    from(heartbeat, "b".repeat(48));
    link.receive(Buffer.from("{no json"));
    expect(events).toEqual([]);
    now += 1000;
    session = { token: "c".repeat(48), eventToken: "b".repeat(48) };
    from(heartbeat, "b".repeat(48));
    expect(events).toHaveLength(1);
  });

  it("limits repeated orders but never refuses to stop or to answer", async () => {
    from(heartbeat);
    const results = await Promise.all(Array.from({ length: 30 }, () => link.send({ type: "command", text: "hola" })));
    expect(results.filter((r: { ok: boolean }) => r.ok)).toHaveLength(25);
    expect(await link.send({ type: "stop" })).toEqual({ ok: true });
    expect(await link.send({ type: "confirm", id: "q", accept: false })).toEqual({ ok: true });
  });

  it("says so when another program owns the port", async () => {
    link.socket.emit("error", new Error("EADDRINUSE"));
    expect(states).toEqual(["blocked"]);
    expect((await link.send({ type: "stop" })).error).toMatch(/Otro programa/);
  });
});

describe("remembered window", () => {
  const area = { x: 0, y: 0, width: 1920, height: 1040 };

  it("cleans a damaged file and keeps valid values", () => {
    expect(cleanState({ mode: "huge", pinned: "no", theme: "pink", expanded: { width: 10, height: NaN } })).toMatchObject({ mode: "compact", pinned: true, theme: "dark", x: null, expanded: { width: 360, height: 720 } });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-win-"));
    const file = path.join(dir, "sub/window.json");
    expect(loadState(file).mode).toBe("compact");
    expect(saveState(file, { ...cleanState({}), mode: "expanded", x: 5, y: 6, theme: "light" })).toBe(true);
    expect(loadState(file)).toMatchObject({ mode: "expanded", x: 5, y: 6, theme: "light" });
    fs.writeFileSync(file, "{roto");
    expect(loadState(file).mode).toBe("compact");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("grows from the nearest corner, and goes back to the same place", () => {
    const compact = cleanState({});
    const expanded = cleanState({ mode: "expanded" });
    const start = { x: 1516, y: 596, width: 380, height: 420 };
    const big = fitBounds(expanded, anchor(start, expanded, area), area);
    expect(big).toEqual({ x: 1476, y: 296, width: 420, height: 720 });
    expect(fitBounds(compact, anchor(big, compact, area), area)).toEqual(start);
  });

  it("keeps the whole window inside the screen", () => {
    const state = cleanState({ mode: "expanded", expanded: { width: 500, height: 2000 } });
    expect(fitBounds(state, { x: 1900, y: 900 }, area)).toEqual({ x: 1420, y: 0, width: 500, height: 1040 });
    expect(fitBounds(cleanState({}), { x: -50, y: 5000 }, area)).toEqual({ x: 0, y: 620, width: 380, height: 420 });
  });
});
