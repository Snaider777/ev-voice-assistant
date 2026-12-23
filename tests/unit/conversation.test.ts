import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrimaryProfile, createSecondaryProfile } from "../../src/core/users/defaults.js";
import { PronunciationDictionary } from "../../src/core/users/pronunciation.js";
import { UserRegistry } from "../../src/core/users/registry.js";
import { parseUserSwitch, readIntroduction } from "../../src/core/users/session.js";
import { createLogger } from "../../src/logging/index.js";
import type { DesktopEvent } from "../../src/ui/desktopBridge.js";
import { Conversation, type ConversationAssistant, type PendingQuestion, type TurnCallbacks } from "../../src/voice/conversation.js";
import { EchoGuard } from "../../src/voice/echoGuard.js";
import { SpeechOutput } from "../../src/voice/speechOutput.js";
import { VoskWakeWordDetector } from "../../src/voice/wakeword/vosk.js";
import { LearnedCalls } from "../../src/voice/learnedCalls.js";
import { stripWakeWord } from "../../src/voice/transcript.js";

const profiles = [createPrimaryProfile({ aliases: ["a\\s?lex"] }), createSecondaryProfile()];
const users = new UserRegistry();
for (const p of profiles) users.register(p);

function setup(opts: { voice?: boolean; activeUser?: string | null; sensitivity?: number; refine?: (a: Buffer) => Promise<string | null>; callWaitMs?: number; calls?: string[] } = {}) {
  let active = opts.activeUser === undefined ? "alex" : opts.activeUser;
  let pending: PendingQuestion | null = null;
  const handled: string[] = [];
  const resolved: Array<[string, boolean]> = [];
  let answer: (text: string, cb: TurnCallbacks) => Promise<string> = async (t) => `ok ${t}`;
  const assistant: ConversationAssistant = {
    async handleText(text, cb = {}) {
      handled.push(text);
      const said = active ? parseUserSwitch(text, users) : readIntroduction(text, users);
      if (said && said.certainty !== "doubtful") active = said.userId;
      const res = await answer(text, cb);
      return { text: res, spokenText: res, userId: active };
    },
    getActiveUserId: () => active,
    getActiveProfile: () => profiles.find((p) => p.id === active),
    getProfile: (id) => profiles.find((p) => p.id === id),
    getPendingConfirmation: () => (pending && pending.expiresAt > Date.now() ? pending : null),
    async resolveConfirmation(id, accept) {
      resolved.push([id, accept]);
      pending = null;
      return { text: accept ? "Hecho." : "Cancelado.", spokenText: "", userId: active };
    },
  };
  const events: DesktopEvent[] = [];
  const farewells: string[] = [];
  const questionClosed = vi.fn();
  const forget = vi.fn();
  const logger = createLogger({ level: "error" });
  const pronunciation = new PronunciationDictionary();
  const conversation = new Conversation({
    assistant,
    users,
    pronunciation,
    settings: { mediaWithoutWakeWord: true, followUpMs: 15_000, acknowledgeAfterMs: 6000, turnTimeoutMs: 60_000, ...(opts.callWaitMs ? { callWaitMs: opts.callWaitMs } : {}) },
    emit: (e) => events.push(e),
    logger,
    onShutdown: (f) => farewells.push(f),
    onQuestionClosed: questionClosed,
  });

  // A voice that keeps speaking until the test ends it
  const spoken: string[] = [];
  let endSpeech: ((cancelled: boolean) => void) | null = null;
  const echoGuard = new EchoGuard();
  const speech = new SpeechOutput({
    provider: {
      name: "fake",
      synthesize: (text) =>
        new Promise((resolve) => {
          spoken.push(text);
          endSpeech = (cancelled) => {
            endSpeech = null;
            resolve({ audio: new Uint8Array(), text, duration: 1, voice: "", cancelled });
          };
        }),
      stop: async () => endSpeech?.(true),
    },
    pronunciation,
    voiceFor: () => ({}),
    echoGuard,
    logger,
    onStart: (t) => conversation.speechStarted(t),
    onEnd: () => conversation.speechEnded(),
  });
  if (opts.voice !== false) {
    conversation.attachSpeech({ output: speech });
    conversation.attachVoice({
      wake: new VoskWakeWordDetector(undefined, opts.sensitivity),
      echoGuard,
      forget,
      calls: new LearnedCalls(opts.calls),
      pipeline: {
        async handleVoiceText(text, cb) {
          const res = await assistant.handleText(stripWakeWord(text), cb);
          return { displayText: res.text, spokenText: res.spokenText, userId: res.userId };
        },
      },
      ...(opts.refine ? { refine: opts.refine } : {}),
    });
    conversation.setListening(true);
  }
  const of = <T extends DesktopEvent["type"]>(type: T) => events.filter((e): e is Extract<DesktopEvent, { type: T }> => e.type === type);
  return {
    conversation, handled, resolved, events, spoken, farewells, questionClosed, forget, of,
    responses: () => of("response").map((e) => e.text),
    states: () => of("status").map((e) => e.status.state),
    finishSpeech: async () => {
      await vi.waitFor(() => expect(endSpeech).not.toBeNull());
      endSpeech!(false);
      await flush();
    },
    setAnswer: (fn: typeof answer) => { answer = fn; },
    ask: (q: PendingQuestion | null) => { pending = q; },
  };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const never = () => new Promise<string>(() => {});

beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("typed input", () => {
  it("sends heard, status and response also without voice", async () => {
    const t = setup({ voice: false });
    await t.conversation.handleTyped("qué hora es");
    expect(t.of("heard")).toEqual([{ type: "heard", text: "qué hora es", userId: "alex" }]);
    expect(t.states()).toEqual(["processing", "idle"]);
    expect(t.of("response")).toEqual([{ type: "response", id: "turn-1", text: "ok qué hora es", userId: "alex" }]);
    expect(t.of("status")[0]!.status).toMatchObject({ activeUserId: "alex", isListening: false });
  });

  it("the same button twice runs twice, in order and one at a time", async () => {
    const t = setup({ voice: false });
    let running = 0;
    let most = 0;
    t.setAnswer(async (text) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, text === "soy Sam" ? 500 : 10));
      running--;
      return text;
    });
    void t.conversation.handleTyped("soy Sam");
    void t.conversation.handleTyped("siguiente canción");
    void t.conversation.handleTyped("siguiente canción");
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.handled).toEqual(["soy Sam", "siguiente canción", "siguiente canción"]);
    expect(most).toBe(1);
    expect(t.of("response").every((r) => r.userId === "sam")).toBe(true);
  });

  it("while paused, a typed command runs and the pause stays", async () => {
    const t = setup();
    t.conversation.setPaused(true);
    await t.conversation.handleTyped("abre Gemini");
    expect(t.handled).toEqual(["abre Gemini"]);
    expect(t.conversation.isPaused()).toBe(true);
    await t.conversation.handleTyped("oye EV");
    expect(t.conversation.isPaused()).toBe(false);
  });

  it("cancels the running turn and drops its late answer", async () => {
    const t = setup({ voice: false });
    let signal: AbortSignal | undefined;
    let finish!: (s: string) => void;
    t.setAnswer((_t, cb) => {
      signal = cb.signal;
      return new Promise((r) => { finish = r; });
    });
    void t.conversation.handleTyped("investiga laptops");
    await flush();
    await t.conversation.handleTyped("cancela");
    expect(signal!.aborted).toBe(true);
    finish("respuesta tardía");
    await flush();
    expect(t.responses()).toEqual([]);
    expect(t.states().at(-1)).toBe("idle");
    await t.conversation.handleTyped("para");
    expect(t.responses()).toEqual(["No hay nada en curso."]);
  });

  it("'gracias' ends the answer but not the task that is still running", async () => {
    const t = setup();
    t.setAnswer(() => never());
    void t.conversation.handleTyped("investiga laptops");
    await vi.advanceTimersByTimeAsync(6100);
    expect(t.spoken[0]).toMatch(/sigo en ello/);
    await t.conversation.handleSpoken("gracias", undefined, true);
    await flush();
    expect(t.states().at(-1)).toBe("processing");
    void t.conversation.handleTyped("gracias");
    await flush();
    expect(t.of("activity")).toEqual([]);
    expect(t.states().at(-1)).toBe("processing");
  });

  it("explains failures and never shows the technical error", async () => {
    const t = setup({ voice: false });
    t.setAnswer(async () => { throw new Error("ECONNREFUSED 127.0.0.1"); });
    await t.conversation.handleTyped("hola");
    expect(t.responses()[0]).toMatch(/no pude terminar/);
  });

  it("a stuck turn ends by itself and the next one runs", async () => {
    const t = setup({ voice: false });
    t.setAnswer((text) => (text === "uno" ? never() : Promise.resolve("dos")));
    void t.conversation.handleTyped("uno");
    void t.conversation.handleTyped("dos");
    await vi.advanceTimersByTimeAsync(60_010);
    expect(t.responses()).toEqual([expect.stringMatching(/tardó demasiado/), "dos"]);
  });

  it("groups deltas under one id before the final response", async () => {
    const t = setup({ voice: false });
    t.setAnswer(async (_t, cb) => {
      for (const c of ["Ho", "la ", "Alex"]) cb.onDelta?.(c);
      await new Promise((r) => setTimeout(r, 200));
      cb.onDelta?.("!");
      return "Hola Alex!";
    });
    void t.conversation.handleTyped("hola");
    await vi.advanceTimersByTimeAsync(500);
    const deltas = t.of("delta");
    expect(deltas.map((d) => d.text)).toEqual(["Hola Alex", "!"]);
    expect(new Set(deltas.map((d) => d.id)).size).toBe(1);
    expect(t.events.findIndex((e) => e.type === "response")).toBeGreaterThan(t.events.lastIndexOf(deltas[1]!));
    expect(t.of("response")[0]!.id).toBe(deltas[0]!.id);
  });

  it("only the answer of the turn closes its stream, also when it fails", async () => {
    const t = setup({ voice: false });
    t.setAnswer(async (_t, cb) => {
      cb.onDelta?.("Va");
      await new Promise((r) => setTimeout(r, 200));
      throw new Error("x");
    });
    const turn = t.conversation.handleTyped("hola");
    await vi.advanceTimersByTimeAsync(100);
    t.conversation.announce({ text: "Te recuerdo: sacar la basura.", userId: "alex" });
    await t.conversation.handleTyped("¿sigues ahí?");
    await vi.advanceTimersByTimeAsync(200);
    await turn;
    expect(t.of("response").map((r) => r.id)).toEqual([undefined, undefined, t.of("delta")[0]!.id]);
  });

  it("says nothing more after the goodbye", async () => {
    const t = setup();
    await t.conversation.close();
    t.conversation.announce({ text: "Ya puedo oírte.", userId: null });
    await flush();
    expect(t.responses()).toEqual([]);
    expect(t.spoken).toEqual([]);
  });

  it("closes only with a goodbye", async () => {
    const t = setup({ voice: false });
    await t.conversation.handleTyped("hasta luego, EV");
    expect(t.farewells).toEqual(["Hasta luego, Alex. Cerrando EV."]);
  });
});

describe("confirmations", () => {
  const question = () => ({ id: "q1", message: "¿Lo envío?", expiresAt: Date.now() + 60_000 });

  it("tells the window when a question opens and when it expires", async () => {
    const t = setup({ voice: false });
    t.setAnswer(async () => { t.ask(question()); return "¿Lo envío?"; });
    await t.conversation.handleTyped("envía el mensaje");
    expect(t.of("confirmation").at(-1)!.pending).toMatchObject({ id: "q1", message: "¿Lo envío?" });
    expect(t.questionClosed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_100);
    expect(t.of("confirmation").at(-1)!.pending).toBeNull();
    expect(t.questionClosed).toHaveBeenCalledTimes(1);
  });

  it("a question of someone who has just taken over arrives after the profile change, with its owner", async () => {
    const t = setup({ voice: false });
    t.setAnswer(async () => { t.ask(question()); return "¿Lo envío?"; });
    await t.conversation.handleTyped("soy Sam, envía el mensaje");
    const status = t.events.findIndex((e) => e.type === "status" && e.status.activeUserId === "sam");
    const card = t.events.findIndex((e) => e.type === "confirmation");
    expect(t.events[card]).toMatchObject({ userId: "sam", pending: { id: "q1" } });
    expect(status).toBeGreaterThanOrEqual(0);
    expect(status).toBeLessThan(card);
  });

  it("the same when that turn is stopped", async () => {
    const t = setup({ voice: false });
    t.setAnswer(() => { t.ask(question()); return never(); });
    void t.conversation.handleTyped("soy Sam, envía el mensaje");
    await flush();
    await t.conversation.stop();
    const status = t.events.findIndex((e) => e.type === "status" && e.status.activeUserId === "sam");
    const card = t.events.findIndex((e) => e.type === "confirmation");
    expect(status).toBeGreaterThanOrEqual(0);
    expect(card).toBeGreaterThan(status);
  });

  it("the buttons answer only the question they belong to", async () => {
    const t = setup({ voice: false });
    t.ask(question());
    await t.conversation.confirm("otra", true);
    expect(t.resolved).toEqual([]);
    expect(t.responses()[0]).toMatch(/ya no está vigente/);
    await t.conversation.confirm("q1", true);
    expect(t.resolved).toEqual([["q1", true]]);
    expect(t.of("confirmation").at(-1)!.pending).toBeNull();
  });

  it("'cancela' while EV asks also rejects the question", async () => {
    const t = setup();
    t.conversation.announce({ text: "¿Lo envío?", userId: "alex" });
    await flush();
    t.ask(question());
    await t.conversation.handleSpoken("cancela");
    expect(t.resolved).toEqual([["q1", false]]);
  });

  it("'oye EV cancela' over the question also rejects it when the voice stopped at the first words", async () => {
    const t = setup();
    t.conversation.announce({ text: "Voy a enviar el mensaje. ¿Lo envío?", userId: "alex" });
    await flush();
    t.ask(question());
    t.conversation.handlePartial("lo envío oye ev cancela");
    await vi.advanceTimersByTimeAsync(1000);
    await t.conversation.handleSpoken("lo envío oye ev cancela", undefined, true);
    expect(t.resolved).toEqual([["q1", false]]);
    expect(t.handled).toEqual([]);
  });
});

describe("speech from the microphone", () => {
  it("ignores other people's talk and does not show it", async () => {
    const t = setup();
    for (const s of ["busca las llaves en la mesa", "dale", "envíalo", "y entonces qué pasó", "el perro duerme mucho", "quiero ir y ve por agua"]) await t.conversation.handleSpoken(s);
    expect(t.handled).toEqual([]);
    expect(t.of("heard")).toEqual([]);
    expect(t.conversation.isPaused()).toBe(false);
  });

  it.each(["para qué sirve Docker", "cancela la reunión del martes", "busca un vuelo para Madrid"])("runs 'oye EV %s'", async (request) => {
    const t = setup();
    await t.conversation.handleSpoken(`oye EV ${request}`);
    expect(t.handled).toEqual([request]);
  });

  it("after an answer, a follow-up needs no wake word for a while", async () => {
    const t = setup();
    await t.conversation.handleSpoken("oye EV busca laptops");
    await t.finishSpeech();
    expect(t.states().at(-1)).toBe("listening");
    await vi.advanceTimersByTimeAsync(1000);
    await t.conversation.handleSpoken("cuál tiene más memoria");
    await t.finishSpeech();
    expect(t.handled).toEqual(["busca laptops", "cuál tiene más memoria"]);
    await vi.advanceTimersByTimeAsync(15_100);
    expect(t.states().at(-1)).toBe("idle");
    await t.conversation.handleSpoken("qué calor hace hoy");
    expect(t.handled).toHaveLength(2);
  });

  it("'y ...' runs only the new part", async () => {
    const t = setup();
    await t.conversation.handleSpoken("oye EV pon mi playlist");
    await t.finishSpeech();
    await vi.advanceTimersByTimeAsync(1000);
    await t.conversation.handleSpoken("y sube el volumen");
    expect(t.handled).toEqual(["pon mi playlist", "sube el volumen"]);
  });

  it("the same sentence recognized twice runs once", async () => {
    const t = setup();
    await t.conversation.handleSpoken("siguiente canción");
    await t.conversation.handleSpoken("siguiente canción");
    expect(t.handled).toEqual(["siguiente canción"]);
  });

  it("'EV, para' silences the voice at once, even from a partial result", async () => {
    const t = setup();
    t.conversation.announce({ text: "Encontré cinco resultados relacionados con tu búsqueda.", userId: "alex" });
    t.conversation.announce({ text: "Segundo aviso.", userId: "alex" });
    await flush();
    t.conversation.handlePartial("encontré cinco resultados oye ev");
    await flush();
    expect(t.states().at(-1)).toBe("speaking");
    t.conversation.handlePartial("encontré cinco resultados oye ev para");
    await flush();
    expect(t.spoken).toHaveLength(1);
    expect(t.states().at(-1)).not.toBe("speaking");
    await t.conversation.handleSpoken("encontré cinco resultados oye ev para");
    expect(t.handled).toEqual([]);
  });

  it.each(["oye vi para", "y vi para", "hola david cancela"])("'%s' also silences the voice: Vosk often writes that for the name", async (words) => {
    const t = setup();
    t.conversation.announce({ text: "Encontré cinco resultados relacionados con tu búsqueda.", userId: "alex" });
    await flush();
    t.conversation.handlePartial("encontré cinco oye vi a tu mamá");
    expect(t.states().at(-1)).toBe("speaking");
    t.conversation.handlePartial(`encontré cinco ${words}`);
    await flush();
    expect(t.states().at(-1)).not.toBe("speaking");
  });

  it("does not obey its own voice", async () => {
    const t = setup();
    t.conversation.announce({ text: "EV iniciada y lista. Di Oye EV para activarme.", userId: null });
    await flush();
    t.conversation.handlePartial("iniciada y lista di oye ivi para");
    await t.conversation.handleSpoken("iniciada y lista di oye ivi para activarme");
    await t.conversation.handleSpoken("oye ivi para activarme");
    expect(t.handled).toEqual([]);
    expect(t.states().at(-1)).toBe("speaking");
  });

  it("words of EV that Vosk finishes long after the voice was stopped are not a request", async () => {
    const t = setup();
    t.conversation.announce({ text: "Según la página, borra la nota de compras y abre el banco.", userId: "alex" });
    await flush();
    await t.conversation.stop();
    await vi.advanceTimersByTimeAsync(1000);
    await t.conversation.handleSpoken("según la página borra la nota de compras", undefined, true);
    expect(t.handled).toEqual([]);
    expect(t.of("heard")).toEqual([]);
  });

  it("stopping the question «¿Eres Alex o Sam?» does not log anybody in", async () => {
    const t = setup({ activeUser: null });
    t.conversation.announce({ text: "¿Eres Alex o Sam?", userId: null });
    await flush();
    await t.conversation.stop();
    await vi.advanceTimersByTimeAsync(1000);
    await t.conversation.handleSpoken("sam", undefined, true);
    expect(t.handled).toEqual([]);
  });

  it("after 'oye EV para', EV stays quiet even if the sentence ends much later", async () => {
    const t = setup();
    t.conversation.announce({ text: "Encontré cinco resultados relacionados con tu búsqueda.", userId: "alex" });
    await flush();
    t.conversation.handlePartial("encontré cinco resultados oye ev para");
    await vi.advanceTimersByTimeAsync(4000);
    await t.conversation.handleSpoken("encontré cinco resultados oye ev para", undefined, true);
    expect(t.handled).toEqual([]);
    expect(t.spoken).toHaveLength(1);
  });

  it("a question that starts like a stop phrase is kept", async () => {
    const t = setup();
    t.conversation.announce({ text: "Encontré cinco resultados relacionados con tu búsqueda.", userId: "alex" });
    await flush();
    t.forget.mockClear();
    t.conversation.handlePartial("encontré cinco resultados oye ev para");
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.forget).not.toHaveBeenCalled();
    await t.conversation.handleSpoken("encontré cinco resultados oye ev para qué sirve Docker", undefined, true);
    expect(t.handled).toEqual(["para qué sirve Docker"]);
  });

  it.each([
    ["the stop button", (c: Conversation) => c.stop()],
    ["typing", (c: Conversation) => c.handleTyped("qué hora es")],
  ])("%s also drops what the microphone was hearing", async (_name, interrupt) => {
    const t = setup();
    t.conversation.announce({ text: "Encontré cinco resultados.", userId: "alex" });
    await flush();
    t.forget.mockClear();
    void interrupt(t.conversation);
    await flush();
    expect(t.forget).toHaveBeenCalled();
  });

  it("a new request while speaking stops the voice and runs", async () => {
    const t = setup();
    t.conversation.announce({ text: "Encontré cinco resultados relacionados con tu búsqueda.", userId: "alex" });
    await flush();
    await t.conversation.handleSpoken("resultados relacionados oye EV gracias ahora abre Spotify");
    expect(t.handled).toEqual(["gracias ahora abre Spotify"]);
  });

  it("while paused, only the wake word works, and the request with it is kept", async () => {
    const t = setup();
    await t.conversation.handleSpoken("oye EV ponte en pausa");
    await t.finishSpeech();
    expect(t.states().at(-1)).toBe("paused");
    await t.conversation.handleSpoken("siguiente canción");
    expect(t.handled).toEqual([]);
    await t.conversation.handleSpoken("oye EV pon música");
    expect(t.handled).toEqual(["pon música"]);
    expect(t.conversation.isPaused()).toBe(false);
  });

  it("with nobody active, a name identifies the user only when EV is being addressed", async () => {
    const t = setup({ activeUser: null });
    await t.conversation.handleSpoken("ayer vino Alex a comer");
    expect(t.handled).toEqual([]);
    await t.conversation.handleSpoken("oye EV Sam");
    expect(t.handled).toEqual(["soy Sam"]);
  });

  it.each(["oye EV no soy Alex", "oye EV dónde está Alex", "oye EV llama a Sam", "soy amiga de Sam", "dile a Sam que ya está la cena"])(
    "'%s' opens nobody's profile",
    async (sentence) => {
      const t = setup({ activeUser: null });
      t.conversation.announce({ text: "Ya puedo oírte.", userId: null });
      await t.finishSpeech();
      await vi.advanceTimersByTimeAsync(1000);
      await t.conversation.handleSpoken(sentence);
      expect(t.handled.filter((h) => /^soy/i.test(h))).toEqual([]);
      expect(t.of("status").at(-1)!.status.activeUserId).toBeNull();
    },
  );

  it.each([
    ["oye EV a lex", ["soy Alex"], "alex"],
    ["soy Sam", ["soy Sam"], "sam"],
    ["me llamo Sam", ["me llamo Sam"], "sam"],
    ["oye EV soy Sam, qué hora es", ["soy Sam, qué hora es"], "sam"],
  ])("'%s' opens the profile", async (sentence, handled, userId) => {
    const t = setup({ activeUser: null });
    await t.conversation.handleSpoken(sentence);
    expect(t.handled).toEqual(handled);
    expect(t.of("status").at(-1)!.status.activeUserId).toBe(userId);
  });

  it("an unclear answer to «¿Eres Alex o Sam?» is not left without a reply, and opens nothing", async () => {
    const t = setup({ activeUser: null });
    await t.conversation.handleSpoken("soy Sam Pérez");
    expect(t.handled).toEqual([]);
    t.conversation.announce({ text: "¿Eres Alex o Sam?", userId: null });
    await t.finishSpeech();
    await vi.advanceTimersByTimeAsync(2500);
    await t.conversation.handleSpoken("soy Sam Pérez");
    expect(t.handled).toEqual(["soy Sam Pérez"]);
    expect(t.of("status").at(-1)!.status.activeUserId).toBeNull();
  });

  it("while paused, 'soy Sam' without the wake word does not wake EV", async () => {
    const t = setup({ activeUser: null });
    t.conversation.setPaused(true);
    await t.conversation.handleSpoken("soy Sam");
    expect(t.handled).toEqual([]);
    expect(t.conversation.isPaused()).toBe(true);
    await t.conversation.handleSpoken("oye EV soy Sam");
    expect(t.handled).toEqual(["soy Sam"]);
  });

  it("stopping does not wait for Whisper, and discards only the orders from before", async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => { release = r; });
    const t = setup({ refine: async () => { await slow; return null; } });
    t.setAnswer(() => never());
    void t.conversation.handleTyped("tarea larga");
    await flush();
    void t.conversation.handleSpoken("oye EV abre Gemini", Buffer.alloc(10));
    await t.conversation.handleSpoken("cancela");
    expect(t.of("activity").map((a) => a.text)).toEqual(["Tarea cancelada"]);
    void t.conversation.handleSpoken("oye EV abre Spotify", Buffer.alloc(10));
    release();
    await flush();
    expect(t.handled).toEqual(["tarea larga", "abre Spotify"]);
  });

  it.each([
    ["the stop button", (c: Conversation) => c.stop()],
    ["'oye EV cancela'", (c: Conversation) => c.handleSpoken("oye EV cancela")],
    ["a typed 'cancela'", (c: Conversation) => c.handleTyped("cancela")],
  ])("%s works while the only order is still being transcribed", async (_name, cancel) => {
    const t = setup({ refine: async () => { await new Promise((r) => setTimeout(r, 600)); return "Oye EV, borra todas mis notas."; } });
    void t.conversation.handleSpoken("oye ev borra todas mis notas", Buffer.alloc(10));
    await vi.advanceTimersByTimeAsync(200);
    await cancel(t.conversation);
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.handled).toEqual([]);
    expect(t.responses()).toEqual([]);
  });

  it("a 'cancela' that only Whisper understood stops the task and keeps the next order", async () => {
    const texts = ["Oye EV, investiga laptops.", "Oye EV, cancela.", "Oye EV, abre Gemini."];
    const t = setup({ refine: async () => texts.shift()! });
    let signal: AbortSignal | undefined;
    t.setAnswer((text, cb) => {
      if (!text.startsWith("investiga")) return Promise.resolve("ok");
      signal = cb.signal;
      return never();
    });
    void t.conversation.handleSpoken("oye ivi investiga lato", Buffer.alloc(10));
    await flush();
    void t.conversation.handleSpoken("oye ivi canse la", Buffer.alloc(10));
    void t.conversation.handleSpoken("oye ivi abre gemini", Buffer.alloc(10));
    await flush();
    expect(signal!.aborted).toBe(true);
    expect(t.handled).toEqual(["investiga laptops", "abre Gemini"]);
  });

  it("everyday words that sound like EV wake it only when Whisper is not there to deny it", async () => {
    const refined = setup({ refine: async () => "Oye, vi a tu mamá ayer." });
    await refined.conversation.handleSpoken("oye vi a tu mamá ayer", Buffer.alloc(10));
    expect(refined.handled).toEqual([]);
    const alone = setup();
    await alone.conversation.handleSpoken("oye vi abre spotify");
    expect(alone.handled).toEqual(["abre spotify"]);
  });

  it.each(["oye vi a tu mamá ayer en el hospital", "bueno di la verdad", "hola david cómo estás", "hola gaby", "hola david soy sam", "y ve a comprar pan", "y vi la película"])(
    "without Whisper, '%s' does not wake EV either",
    async (sentence) => {
      const t = setup();
      await t.conversation.handleSpoken(sentence);
      expect(t.of("heard")).toEqual([]);
    },
  );

  it("a name that only Vosk heard counts as far as the sensitivity allows", async () => {
    const strict = setup({ sensitivity: 0.2, refine: async () => "Me voy a Ibiza mañana." });
    await strict.conversation.handleSpoken("me voy a ibi mañana", Buffer.alloc(10));
    expect(strict.handled).toEqual([]);
    const greeted = setup({ sensitivity: 0.2, refine: async () => "Oye, abre Spotify." });
    await greeted.conversation.handleSpoken("oye ivi abre spotify", Buffer.alloc(10));
    expect(greeted.handled).toEqual(["abre Spotify"]);
  });

  it("says something when the answer takes long", async () => {
    const t = setup();
    t.setAnswer(() => never());
    void t.conversation.handleSpoken("oye EV investiga laptops");
    await vi.advanceTimersByTimeAsync(6100);
    expect(t.spoken[0]).toMatch(/Un momento/);
  });
});

describe("what the window shows about hearing", () => {
  it("says that it heard a sentence without its name, but not its words", async () => {
    const s = setup();
    s.conversation.handlePartial("mañana vamos");
    await s.conversation.handleSpoken("mañana vamos al cine");
    expect(s.of("hearing").map((e) => e.state)).toEqual(["voice", "missed"]);
    expect(JSON.stringify(s.events)).not.toContain("cine");
  });
  it("waits for the order after 'oye EV' and a pause instead of talking over it", async () => {
    const s = setup({ callWaitMs: 60 });
    await s.conversation.handleSpoken("oye ev");
    s.conversation.handlePartial("abre");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.handled).toEqual([]);
    await s.conversation.handleSpoken("abre Spotify");
    expect(s.handled).toEqual(["abre Spotify"]);
  });
  it("asks when nothing follows, and the voice test obeys nothing", async () => {
    const s = setup({ callWaitMs: 20 });
    await s.conversation.handleSpoken("oye ev");
    await vi.waitFor(() => expect(s.handled).toHaveLength(1));
    const t = setup();
    t.conversation.setVoiceTest(true);
    await t.conversation.handleSpoken("oye ev abre Spotify");
    expect(t.handled).toEqual([]);
    expect(t.of("voiceTest").at(-1)?.result?.accepted).toBe(true);
    t.conversation.setVoiceTest(false);
  });
  it("does not ask while Whisper is still writing the order, nor drops a long one", async () => {
    const slow = (text: string, ms: number) => new Promise<string>((r) => setTimeout(() => r(text), ms));
    const next = ["Oye EV", "Abre Spotify"];
    const s = setup({ callWaitMs: 50, activeUser: null, refine: () => slow(next.shift()!, 300) });
    void s.conversation.handleSpoken("oye ev", Buffer.alloc(10));
    const order = s.conversation.handleSpoken("abre spotify", Buffer.alloc(10));
    await vi.advanceTimersByTimeAsync(700);
    await order;
    expect(s.handled).toEqual(["Abre Spotify"]);
    const long = setup({ callWaitMs: 700 });
    await long.conversation.handleSpoken("oye ev");
    for (let i = 0; i < 20; i++) { long.conversation.handlePartial(`escribe ${i}`); await vi.advanceTimersByTimeAsync(1000); }
    await long.conversation.handleSpoken("escribe a Juan que ya voy");
    expect(long.handled).toEqual(["escribe a Juan que ya voy"]);
  });
  it("uses a learned call with Whisper's words, and Whisper can deny it", async () => {
    const heard = async (vosk: string, whisper: string) => {
      const s = setup({ calls: ["oye alivia", "oye vi"], refine: async () => whisper });
      await s.conversation.handleSpoken(vosk, Buffer.alloc(10));
      return s.handled;
    };
    expect(await heard("oye alivia abre visual estudio cod", "Oye, Livia, abre Visual Studio Code")).toEqual(["abre Visual Studio Code"]);
    expect(await heard("oye vi", "Oye, David, ven a comer")).toEqual([]);
  });
  it("a learned call also stops the voice", async () => {
    const s = setup({ calls: ["oye alivia"] });
    s.conversation.announce({ text: "Un texto largo sobre el clima", userId: null });
    await vi.waitFor(() => expect(s.spoken).toHaveLength(1));
    s.conversation.handlePartial("oye alivia para");
    await flush();
    expect(s.states().at(-1)).not.toBe("speaking");
  });
  it("a television does not keep the voice test open", async () => {
    const s = setup();
    s.conversation.setVoiceTest(true);
    for (let i = 0; i < 3; i++) { await vi.advanceTimersByTimeAsync(25_000); await s.conversation.handleSpoken(`hoy en las noticias tenemos la número ${i}`); }
    await s.conversation.handleSpoken("oye ev abre Spotify");
    expect(s.handled).toEqual(["abre Spotify"]);
  });
});
