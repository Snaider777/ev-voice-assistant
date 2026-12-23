import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";

const load = createRequire(import.meta.url);
const { parseAction, remember, toRendererEvent } = load("../../apps/desktop/src/main/packets.js");
const { EngineLink, parseSession } = load("../../apps/desktop/src/main/engineLink.js");
const { listeningItem, profileItems } = load("../../apps/desktop/src/main/tray.js");
const page = (file: string) => import(/* @vite-ignore */ pathToFileURL(path.resolve("apps/desktop/src/renderer", file)).href);
const { Session } = await page("session.js");
const { cleanSentence, fillGaps, isUnderWay } = await page("text.js");
const { COMMAND_GROUPS } = await page("commands.js");

const TOKEN = "a".repeat(48);
const EVENT_TOKEN = "e".repeat(48);

describe("session file", () => {
  const raw = { token: TOKEN, eventToken: EVENT_TOKEN, startedAt: 1 };

  it("needs both secrets", () => {
    expect(parseSession(raw)).toEqual({ token: TOKEN, eventToken: EVENT_TOKEN });
    for (const bad of [null, {}, { token: TOKEN }, { ...raw, eventToken: "no hex" }, { ...raw, token: 1234567890123456 }]) expect(parseSession(bad)).toBeNull();
  });

  it("does not count a file that a crashed engine left behind", () => {
    expect(parseSession({ ...raw, pid: 77 }, () => false)).toBeNull();
    expect(parseSession({ ...raw, pid: 77 }, () => true)).not.toBeNull();
    expect(parseSession({ ...raw, pid: process.pid })).not.toBeNull();
  });
});

describe("one socket for both directions", () => {
  class FakeSocket extends EventEmitter {
    static all: FakeSocket[] = [];
    sent: string[] = [];
    fails = false;
    constructor() {
      super();
      FakeSocket.all.push(this);
    }
    bind() {}
    close() {}
    send(data: Buffer, _port: number, _host: string, done: (err: Error | null) => void) {
      if (this.fails) throw new Error("ERR_SOCKET_DGRAM_NOT_RUNNING");
      const { type, token } = JSON.parse(data.toString());
      this.sent.push(`${type}:${token[0]}`);
      done(null);
    }
  }
  const heartbeat = (token = EVENT_TOKEN) => Buffer.from(JSON.stringify({ type: "engine", engine: {}, token }));
  let now = 0;
  let session: { token: string; eventToken: string } | null;
  let states: string[];
  let link: InstanceType<typeof EngineLink>;
  let socket: FakeSocket;
  const seconds = (n: number, alive = true) => {
    for (let i = 0; i < n; i++) {
      now += 1000;
      if (alive) socket.emit("message", heartbeat(session?.eventToken));
      link.tick();
    }
  };

  beforeEach(() => {
    vi.useFakeTimers();
    now = 100_000;
    session = { token: TOKEN, eventToken: EVENT_TOKEN };
    states = [];
    FakeSocket.all = [];
    link = new EngineLink({
      dgram: { createSocket: () => new FakeSocket() },
      readSession: () => session,
      now: () => now,
      onEvent: () => {},
      onConnection: (state: string, reason: string | null) => states.push(reason ? `${state}:${reason}` : state),
    });
    link.start();
    socket = FakeSocket.all[0]!;
    socket.emit("listening");
  });
  afterEach(() => {
    link.stop();
    vi.useRealTimers();
  });

  it("greets, then pings every 5 s, always from the socket that listens", async () => {
    seconds(11);
    expect(socket.sent).toEqual(["hello:a", "ping:a", "ping:a"]);
    await link.send({ type: "stop" });
    expect(socket.sent.at(-1)).toBe("stop:a");
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("accepts events signed with eventToken only, never with its own token", () => {
    socket.emit("message", heartbeat(TOKEN));
    expect(states).toEqual([]);
    socket.emit("message", heartbeat());
    expect(states).toEqual(["online"]);
  });

  it("greets again an engine that restarted before the window noticed", () => {
    seconds(1);
    session = { token: "b".repeat(48), eventToken: "f".repeat(48) };
    seconds(1);
    expect(socket.sent).toEqual(["hello:a", "hello:b"]);
  });

  it.each([5, 6, 7, 8, 9])("greets again when an engine that was busy wakes up, %i s after the start", (busyFrom) => {
    seconds(busyFrom);
    seconds(13, false);
    expect(states.at(-1)).toBe("offline:silent");
    // Even if its heartbeat comes before the next tick, the page needs the question and the state that it forgot
    socket.emit("message", heartbeat());
    expect(states.at(-1)).toBe("online");
    expect(socket.sent.at(-1)).toBe("hello:a");
  });

  it("does not take a closed engine for a busy port", async () => {
    socket.emit("error", new Error("ECONNRESET"));
    expect(states).toEqual([]);
    seconds(1);
    socket.fails = true;
    expect(await link.send({ type: "stop" })).toMatchObject({ ok: false });
    expect(states).toEqual(["online"]);
  });

  it("asks an engine to close even while it does not answer", async () => {
    seconds(13, false);
    expect(states).toEqual(["offline:silent"]);
    expect(await link.shutdown()).toEqual({ ok: true });
    expect(socket.sent.at(-1)).toBe("shutdown:a");
    expect(link.isEngineOpen()).toBe(true);
    session = null;
    expect(link.isEngineOpen()).toBe(false);
    expect(await link.shutdown()).toMatchObject({ ok: false });
  });
});

describe("events that belong to someone", () => {
  const status = (activeUserId: string | null) => toRendererEvent({ type: "status", status: { state: "idle", activeUserId } });
  const track = (userId: string) => toRendererEvent({ type: "nowPlaying", userId, platform: "youtube", title: "Luces" });

  it("keeps the owner, the answer id and the loading voice", () => {
    expect(track("alex")).toMatchObject({ userId: "alex", artist: null, shuffle: null });
    expect(toRendererEvent({ type: "confirmation", userId: "sam", pending: null })).toEqual({ type: "confirmation", userId: "sam", pending: null });
    expect(toRendererEvent({ type: "confirmation", userId: "sam", pending: { id: "q1", message: "¿Lo borro?", expiresAt: 5 } })).toMatchObject({ userId: "sam", pending: { id: "q1" } });
    expect(toRendererEvent({ type: "response", id: "turn-1", text: "Hola" })).toMatchObject({ id: "turn-1" });
    expect(toRendererEvent({ type: "response", text: "Hola" })).toMatchObject({ id: null });
    expect(toRendererEvent({ type: "engine", engine: { voice: { ready: false, loading: true } } }).engine.voice).toEqual({ ready: false, loading: true, reason: "" });
  });

  it("forgets the music of the previous person before a reload", () => {
    let latest = [status("alex"), track("alex")].reduce(remember, {});
    expect(latest.nowPlaying.title).toBe("Luces");
    latest = remember(latest, status("alex"));
    expect(latest.nowPlaying).toBeDefined();
    latest = remember(latest, status("sam"));
    expect(latest.nowPlaying).toBeUndefined();
    // The new person's track may arrive just before the change
    latest = [track("alex"), status("alex")].reduce(remember, latest);
    expect(latest.nowPlaying.userId).toBe("alex");
  });
});

describe("tray", () => {
  const status = { isListening: true, state: "idle" };
  it.each([
    [{ online: true, status, voice: { ready: true } }, "Pausar la escucha", true],
    [{ online: true, status: { ...status, isListening: false }, voice: { ready: true } }, "Reanudar la escucha", true],
    [{ online: true, status: { ...status, isListening: false }, voice: { ready: false } }, "Micrófono no disponible", false],
    [{ online: true, status, voice: { ready: false, loading: true } }, "Cargando la voz", false],
    [{ online: false }, "Pausar la escucha", false],
  ])("offers the microphone only when it works: %j", (input, label, enabled) => {
    expect(listeningItem(input)).toMatchObject({ label, enabled });
  });

  it("marks the active profile again after a click, which moves the mark before EV changes anything", () => {
    const calls: unknown[] = [];
    const users = [{ id: "alex", name: "Alex" }, { id: "sam", name: "Sam" }];
    const items = profileItems({ users, activeId: "alex", redraw: () => calls.push("redraw"), send: (action: unknown) => calls.push(action) });
    expect(items.map((i: { checked: boolean }) => i.checked)).toEqual([true, false]);
    items[1].click();
    expect(calls).toEqual(["redraw", { type: "command", text: "soy Sam" }]);
  });
});

describe("answers in progress", () => {
  it("are not ended by a reminder, which has no id", () => {
    const s = new Session();
    s.delta({ id: "t1", text: "Docker " });
    s.reply("Recordatorio: el pan.");
    expect(s.delta({ id: "t1", text: "empaqueta" })).toBe("Docker empaqueta");
    s.reply("Docker empaqueta.", "t1");
    expect(s.stream).toBeNull();
  });

  it("disappear when they are stopped, and their late pieces too", () => {
    const s = new Session();
    expect(s.dropStream()).toBe(false);
    s.delta({ id: "t1", text: "La opción más segura es borrar, pero antes " });
    expect(s.dropStream()).toBe(true);
    expect(s.delta({ id: "t1", text: "haz una copia" })).toBeNull();
  });

  it("start again after EV restarts and numbers them from the beginning", () => {
    const s = new Session();
    s.reply("Hola.", "turn-1");
    s.failUnconfirmed();
    expect(s.delta({ id: "turn-1", text: "Otra" })).toBe("Otra");
  });

  it("do not come back from the middle when a busy EV wakes up", () => {
    const s = new Session();
    s.delta({ id: "turn-1", text: "Docker empaqueta " });
    s.failUnconfirmed(false);
    expect(s.delta({ id: "turn-1", text: "una aplicación." })).toBeNull();
    s.reply("Docker empaqueta una aplicación.", "turn-1");
    expect(s.entries).toHaveLength(1);
  });

  it("of the previous person stay hidden after an answer to the new one", () => {
    const s = new Session();
    s.setUser("alex");
    s.delta({ id: "turn-1", text: "Tu cita " });
    s.setUser("sam");
    s.reply("Hola, Sam.", "turn-2");
    expect(s.delta({ id: "turn-1", text: "es el martes" })).toBeNull();
  });
});

describe("what the user writes", () => {
  it("is not given up while EV is only busy, and its late echo does not repeat it", () => {
    const s = new Session();
    s.add("user", "borra notas.txt", "sending");
    s.failUnconfirmed(false);
    expect(s.entries[0].status).toBe("silent");
    s.heard("borra notas.txt");
    expect(s.entries.map((e: { status?: string }) => e.status)).toEqual([undefined]);
    s.add("user", "hola", "sending");
    s.failUnconfirmed(true);
    expect(s.entries[1].status).toBe("failed");
  });

  it("is the same on screen, in the packet and in the echo", () => {
    const s = new Session();
    const text = cleanSentence(" Precio\t20 euros ");
    expect(parseAction({ type: "command", text: " Precio\t20 euros " }).text).toBe(text);
    s.add("user", text, "sending");
    s.heard("Precio 20 euros");
    expect(s.entries).toHaveLength(1);
  });

  const item = (start: string) => COMMAND_GROUPS.flatMap((g: { items: Array<{ text: string }> }) => g.items).find((i: { text: string }) => i.text.startsWith(start));

  it("is not sent with an empty gap", () => {
    expect(fillGaps("Recuerda que <dato>", item("Recuerda que")).missing).toEqual({ start: 13, end: 19 });
    expect(fillGaps("Recuerda que me gusta el té", item("Recuerda que")).missing).toBeNull();
    expect(fillGaps("Pon <canción> en YouTube", item("Pon <canción> en")).missing).toEqual({ start: 4, end: 13 });
  });

  it("may contain its own brackets", () => {
    expect(fillGaps("Escribe en ChatGPT: <div>", item("Escribe en ChatGPT")).missing).toBeNull();
    expect(fillGaps("¿Qué es <dato>?", null)).toEqual({ text: "¿Qué es <dato>?", missing: null });
  });

  it("uses the example values without the brackets", () => {
    expect(fillGaps("Pon el volumen al <30>%", item("Pon el volumen"))).toEqual({ text: "Pon el volumen al 30%", missing: null });
    expect(fillGaps("Avísame en 5 minutos que <descanse la vista>", item("Avísame")).text).toBe("Avísame en 5 minutos que descanse la vista");
    // Changed inside the brackets
    expect(fillGaps("Pon el volumen al <50>%", item("Pon el volumen")).text).toBe("Pon el volumen al 50%");
    // The palette sentence was replaced by another one
    expect(fillGaps("Escribe en ChatGPT: <div>", item("Pon el volumen")).text).toBe("Escribe en ChatGPT: <div>");
  });
});

it("knows which activities end with the turn", () => {
  for (const text of ["Abriendo Spotify", "Buscando en internet…", "Leyendo la página…", "Abre la página…"]) expect(isUnderWay(text), text).toBe(true);
  for (const text of ["Tarea cancelada", "Eliminado", "No pude leer esos datos"]) expect(isUnderWay(text), text).toBe(false);
});

describe("demo", () => {
  type Event = { type: string; state?: string; text?: string };
  const start = async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { location: { search: "?scene=empty" } });
    const demo = (await page("demo.js")).createDemo();
    const events: Event[] = [];
    demo.onEvent((e: Event) => events.push(e));
    demo.ready();
    const say = (text: string) => demo.send({ type: "command", text });
    const replies = () => events.filter((e) => e.type === "response").map((e) => e.text);
    return { demo, events, say, replies };
  };
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("answers every sentence, also one written before the last answer", async () => {
    const { say, replies } = await start();
    void say("pon mi playlist");
    await vi.advanceTimersByTimeAsync(1300);
    void say("hola");
    await vi.advanceTimersByTimeAsync(8000);
    expect(replies()).toEqual(["Tu playlist ya suena en Spotify.", "Hola, Alex. ¿Qué hacemos?"]);
  });

  it("does nothing more after Detener", async () => {
    const { demo, say, replies, events } = await start();
    void say("soy Sam");
    void say("hola");
    await vi.advanceTimersByTimeAsync(500);
    void demo.send({ type: "stop" });
    await vi.advanceTimersByTimeAsync(8000);
    expect(replies()).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "status", state: "idle", activeUserId: "alex" });
  });

  it("keeps writing when the microphone is paused", async () => {
    const { demo, say, events } = await start();
    void say("cuéntame algo");
    await vi.advanceTimersByTimeAsync(1200);
    void demo.send({ type: "pause", paused: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(events.filter((e) => e.type === "status").at(-1)).toMatchObject({ state: "processing", isListening: false });
  });
});

it("gives the focus to what is being written or to the question when the palette closes", async () => {
  class FakeElement {
    hidden = true;
    isConnected = true;
    scrollTop = 0;
    value = "";
    listeners: Record<string, (e: unknown) => void> = {};
    append() {}
    replaceChildren() {}
    setAttribute() {}
    scrollIntoView() {}
    contains() {
      return false;
    }
    style = {};
    addEventListener(name: string, fn: (e: unknown) => void) {
      this.listeners[name] = fn;
    }
    focus() {
      doc.activeElement = this;
    }
  }
  const nodes: Record<string, FakeElement> = { palette: new FakeElement(), input: new FakeElement(), confirm: new FakeElement() };
  const doc = { activeElement: null as FakeElement | null, body: new FakeElement(), getElementById: (id: string) => nodes[id], createElement: () => new FakeElement(), createElementNS: () => new FakeElement() };
  vi.stubGlobal("document", doc);
  const { createPalette } = await page("palette.js");
  const { createConfirmView } = await page("confirmView.js");
  const input = nodes.input!;
  const question = createConfirmView({ onAnswer: async () => true, isTyping: () => doc.activeElement === input && input.value !== "", onClose: () => {} });
  const palette = createPalette({ actions: () => [], onSentence: () => {}, onClose: () => question.focus() });
  input.value = "hola que";
  input.focus();
  question.update({ id: "q1", message: "¿Lo envío?", expiresAt: Date.now() + 60_000 });
  palette.open();
  palette.close();
  expect(doc.activeElement).toBe(input);
  input.value = "";
  palette.open();
  palette.close();
  expect(doc.activeElement).not.toBe(input);
  question.drop();

  // The button that had the focus belonged to a question that is gone
  const answered = new FakeElement();
  answered.focus();
  palette.open();
  answered.isConnected = false;
  palette.close();
  expect(doc.activeElement).toBe(input);
  vi.unstubAllGlobals();
});

describe("keyboard", () => {
  type Listener = (e: Record<string, unknown>) => void;
  class FakeElement {
    children: FakeElement[] = [];
    listeners: Record<string, Listener> = {};
    className = "";
    hidden = true;
    disabled = false;
    isConnected = true;
    value = "";
    textContent = "";
    style = {};
    scrollTop = 0;
    append(...nodes: Array<FakeElement | string>) {
      this.children.push(...nodes.filter((n) => n instanceof FakeElement));
    }
    replaceChildren(...nodes: FakeElement[]) {
      this.children = nodes;
    }
    setAttribute(name: string, value: string) {
      if (name === "class") this.className = value;
    }
    scrollIntoView() {}
    addEventListener(name: string, fn: Listener) {
      this.listeners[name] = fn;
    }
    contains(node: unknown): boolean {
      return node === this || this.children.some((c) => c.contains(node));
    }
    focus() {
      if (!this.disabled) doc.activeElement = this;
    }
    all(name: string): FakeElement[] {
      return this.children.flatMap((c) => [...(c.className.split(" ").includes(name) ? [c] : []), ...c.all(name)]);
    }
  }
  const nodes = new Map<string, FakeElement>();
  const byId = (id: string) => nodes.get(id) ?? nodes.set(id, new FakeElement()).get(id)!;
  const doc = { activeElement: null as FakeElement | null, body: new FakeElement(), getElementById: byId, createElement: () => new FakeElement(), createElementNS: () => new FakeElement(), addEventListener() {} };
  const press = (node: FakeElement, key: string) => {
    let prevented = false;
    node.listeners.keydown!({ key, target: doc.activeElement, preventDefault: () => (prevented = true), stopPropagation() {} });
    return prevented;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    nodes.clear();
    doc.activeElement = doc.body;
    vi.stubGlobal("document", doc);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function ask(onAnswer: () => Promise<boolean>) {
    const closed: string[] = [];
    const { createConfirmView } = await page("confirmView.js");
    const question = createConfirmView({ onAnswer, isTyping: () => false, onClose: (reason: string) => closed.push(reason) });
    question.update({ id: "q1", message: "¿Lo envío?", expiresAt: Date.now() + 3000 });
    const [cancel, accept] = byId("confirm").all("btn") as [FakeElement, FakeElement];
    const click = async (button: FakeElement) => {
      button.focus();
      button.listeners.click!({});
      doc.activeElement = doc.body; // What the browser does with a disabled button
      await vi.advanceTimersByTimeAsync(0);
    };
    return { question, closed, cancel, accept, click };
  }

  it("goes from an answered question to the composer, and Esc is free to stop the action", async () => {
    const { question, closed, accept, click } = await ask(async () => true);
    await click(accept);
    expect(doc.activeElement).toBe(byId("input"));
    expect(question.cancel()).toBe(false);
    // The action may take longer than the question had left
    await vi.advanceTimersByTimeAsync(5000);
    expect(closed).toEqual(["answered"]);
  });

  it("stays on the button when the answer could not be sent, and the question still expires", async () => {
    const { question, closed, accept, click } = await ask(async () => false);
    await click(accept);
    expect(doc.activeElement).toBe(accept);
    expect(question.cancel()).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(closed).toEqual(["expired"]);
  });

  it("stays in the palette after a click on a title, and goes back when an order runs", async () => {
    const { createPalette } = await page("palette.js");
    const run = vi.fn();
    const palette = createPalette({ actions: () => [{ text: "Ampliar la ventana", run }], onSentence: () => {}, onClose: () => {} });
    const opener = new FakeElement();
    opener.focus();
    palette.open();
    const box = byId("palette").children[0]!;
    const search = doc.activeElement!;
    const preventDefault = vi.fn();
    box.listeners.mousedown!({ target: box, preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    box.listeners.mousedown!({ target: search, preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    search.value = "ampliar";
    search.listeners.input!({});
    press(box, "Enter");
    expect(run).toHaveBeenCalled();
    expect(doc.activeElement).toBe(opener);
  });

  it("leaves the profile menu from its button with Tab", async () => {
    const { createProfileMenu } = await page("profileMenu.js");
    const menu = createProfileMenu({ onChoose: async () => true, onError: () => {}, onClose: () => false });
    menu.setUsers([{ id: "alex", name: "Alex" }, { id: "sam", name: "Sam" }]);
    byId("profileBtn").listeners.click!({});
    expect(menu.isOpen()).toBe(true);
    expect(press(byId("profileMenu"), "Tab")).toBe(false); // The browser moves on from there
    expect(menu.isOpen()).toBe(false);
    expect(doc.activeElement).toBe(byId("profileBtn"));
  });
});

it("keeps the orb still with reduced motion, except for the bite the user asks for", async () => {
  const THREE = await page("../../vendor/three/three.module.min.js");
  const { createAvatar } = await page("../avatar/orb.js");
  const travel = (reducedMotion: boolean, state: string, gesture?: string) => {
    const scene = new THREE.Scene();
    const orb = createAvatar({ THREE, scene, camera: new THREE.PerspectiveCamera(), reducedMotion });
    orb.setState(state);
    const sizes: number[] = [];
    for (let i = 1; i <= 80; i++) {
      if (i === 50 && gesture) orb.trigger(gesture);
      orb.update(i / 8, 1 / 8);
      if (i >= 50) sizes.push(scene.children[0].scale.x);
    }
    orb.dispose();
    return Math.max(...sizes) - Math.min(...sizes);
  };
  for (const [state, gesture] of [["speaking"], ["idle", "wave"], ["idle", "celebrate"]] as const) {
    expect(travel(false, state, gesture)).toBeGreaterThan(0.02);
    expect(travel(true, state, gesture)).toBeLessThan(0.01);
  }
  expect(travel(true, "idle", "eat")).toBeGreaterThan(0.02);
});

describe("music bar", () => {
  class FakeNode {
    children: unknown[] = [];
    append(...nodes: unknown[]) {
      this.children.push(...nodes);
    }
    // Like the browser, whatever is not a node becomes text
    replaceChildren(...nodes: unknown[]) {
      this.children = nodes.map((n) => (n instanceof FakeNode ? n : String(n)));
    }
    setAttribute() {}
    addEventListener() {}
  }
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["youtube", 4],
    ["spotify", 5],
  ])("shows only its controls for %s", async (platform, parts) => {
    const bar = new FakeNode();
    vi.stubGlobal("document", { getElementById: () => bar, createElement: () => new FakeNode(), createElementNS: () => new FakeNode(), activeElement: null });
    const { createMusicView } = await page("musicView.js");
    createMusicView({ onCommand: () => {} }).render({ platform, title: "Luces", artist: null, isPlaying: true, shuffle: null });
    expect(bar.children).toHaveLength(parts);
    expect(bar.children.every((c) => c instanceof FakeNode)).toBe(true);
  });
});

describe("microphone in the window", () => {
  it("passes on only valid data, and never words outside the voice test", () => {
    expect(toRendererEvent({ type: "level", level: 7 })).toEqual({ type: "level", level: 1 });
    expect(toRendererEvent({ type: "level", level: "x" })).toBeNull();
    expect(toRendererEvent({ type: "hearing", state: "missed", text: "secreto" })).toEqual({ type: "hearing", state: "missed" });
    expect(toRendererEvent({ type: "hearing", state: "otro" })).toBeNull();
    expect(toRendererEvent({ type: "engine", engine: { voice: { ready: true, microphone: { name: "A", choice: null, names: ["A", 3], flat: true } } } }).engine.voice.microphone).toEqual({ name: "A", choice: null, names: ["A"], flat: true });
    expect(toRendererEvent({ type: "voiceTest", active: true, result: { text: "oye vi", accepted: false, learnable: true } }).result.learnable).toBe(true);
  });
});
