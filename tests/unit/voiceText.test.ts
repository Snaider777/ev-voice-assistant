import { describe, expect, it } from "vitest";
import { EchoGuard } from "../../src/voice/echoGuard.js";
import { interruptionKind, isInterruptionCommand } from "../../src/voice/interruption.js";
import { VoskSTTProvider } from "../../src/providers/stt/vosk.js";
import { prependToPath } from "../../src/voice/voskLoader.js";
import { VoskWakeWordDetector } from "../../src/voice/wakeword/vosk.js";
import {
  hasWakeWord, isCloseCommand, isMediaShortcut, isPauseCommand, isStatusQuery, normalizeTranscript, stripWakeWord,
} from "../../src/voice/transcript.js";

describe("interruptions", () => {
  it.each(["EV, para", "oye EV, para ya", "Para, por favor", "cállate", "EV basta ya", "cancela eso", "cancela la tarea", "EV, stop", "gracias EV", "ya gracias", "eso es todo", "detente EV"])(
    "'%s' interrupts",
    (t) => expect(isInterruptionCommand(t)).toBe(true),
  );
  it.each([
    "oye EV, para qué sirve Docker", "oye EV cancela la reunión del martes", "EV, busca un vuelo para Madrid", "EV, gracias, ahora abre Spotify",
    "para la música", "para el video", "gracias por la información, ahora busca otra cosa", "alto volumen", "stop the music", "",
  ])("'%s' is a normal request", (t) => expect(isInterruptionCommand(t)).toBe(false));
  it("tells stop, cancel and thanks apart", () => {
    expect(["silencio", "cancela", "gracias"].map(interruptionKind)).toEqual(["stop", "cancel", "polite"]);
  });
});

describe("ambient speech", () => {
  it("pause, status and close need the whole phrase", () => {
    for (const t of ["el perro duerme mucho", "vamos a dormir ya", "pausa la música", "descansa en paz el abuelo"]) expect(isPauseCommand(t), t).toBe(false);
    for (const t of ["ponte en pausa", "EV, descansa un rato", "oye EV duérmete", "pausa la escucha"]) expect(isPauseCommand(t), t).toBe(true);
    for (const t of ["y entonces qué pasó ayer", "oye EV qué pasó con el partido de ayer"]) expect(isStatusQuery(t), t).toBe(false);
    for (const t of ["¿estás ahí?", "EV, ¿qué pasó?", "oye EV, ¿sigues ahí?"]) expect(isStatusQuery(t), t).toBe(true);
    for (const t of ["dile hasta luego a María", "nos vemos en el parque dice"]) expect(isCloseCommand(t), t).toBe(false);
    for (const t of ["EV, hasta luego", "eso es todo por hoy, hasta luego EV", "hasta luego, EV"]) expect(isCloseCommand(t), t).toBe(true);
  });
  it("'y ve' in the middle of a sentence is not the wake word", () => {
    expect(normalizeTranscript("quiero ir y ve por agua", [])).toBe("quiero ir y ve por agua");
    expect(normalizeTranscript("oye y ve abre Gemini", [])).toBe("oye EV abre Gemini");
    expect(hasWakeWord("mi hermano despierta temprano")).toBe(false);
  });
  it("media shortcuts are whole phrases", () => {
    for (const t of ["siguiente canción", "pausa la música", "sube el volumen", "baja el volumen al 30", "¿qué canción está sonando?"]) expect(isMediaShortcut(t), t).toBe(true);
    for (const t of ["busca las llaves en la mesa", "abre la puerta", "dale", "envíalo", "pon la mesa", "la siguiente parada es Sol"]) expect(isMediaShortcut(t), t).toBe(false);
  });
  it("removes the wake word from either end only", () => {
    expect(stripWakeWord("Oye EV, abre evidencias.txt")).toBe("abre evidencias.txt");
    expect(stripWakeWord("abre Gemini, EV")).toBe("abre Gemini");
    expect(stripWakeWord("hola María")).toBe("hola María");
    expect(stripWakeWord("evita ruidos")).toBe("evita ruidos");
    expect(stripWakeWord("¿EV?")).toBe("");
  });
});

describe("VoskWakeWordDetector", () => {
  const detected = async (text: string, sensitivity = 0.5, phrases = ["EV"]) => (await new VoskWakeWordDetector(phrases, sensitivity).detect(text)).detected;
  it("accepts what Vosk writes for EV and rejects normal speech", async () => {
    for (const t of ["oye y ve abre YouTube", "oye EV", "Hola, Ivi", "heidi abre Gemini", "busca React EV"]) expect(await detected(t), t).toBe(true);
    for (const t of ["quiero ir y ve por agua", "ayer vi a Heidi en casa", "sevilla es bonita", "evita el tráfico"]) expect(await detected(t), t).toBe(false);
  });
  it.each(["Oye, vi a tu mamá ayer", "Bueno, di la verdad", "Hola David, cómo estás", "Hola Gaby", "Y ve a comprar pan", "Y vi la película"])(
    "'%s' is normal speech at any sensitivity",
    async (t) => {
      for (const sensitivity of [0.1, 0.5, 1]) expect(await detected(normalizeTranscript(t, []), sensitivity)).toBe(false);
      expect(hasWakeWord(normalizeTranscript(t, []))).toBe(false);
    },
  );
  it("sensitivity changes how strict it is", async () => {
    expect(await detected("busca React EV", 0.4)).toBe(false);
    expect(await detected("EV busca React", 0.4)).toBe(true);
    expect(await detected("EV busca React", 0.2)).toBe(false);
    expect(await detected("oye EV busca React", 0.2)).toBe(true);
  });
  it("uses the configured phrases", async () => {
    expect(await detected("computadora, abre Gemini", 0.2, ["Computadora"])).toBe(true);
  });
});

describe("EchoGuard", () => {
  it("recognizes EV's own voice and lets the user through", () => {
    let now = 0;
    const guard = new EchoGuard(700, () => now);
    expect(guard.isEcho("hola")).toBe(false);
    guard.begin("Ibi iniciada y lista. Di Oye Ibi para activarme.");
    expect(guard.isEcho("di oye ivi para activarme")).toBe(true);
    expect(guard.isEcho("oye ev para")).toBe(true);
    expect(guard.isEcho("para")).toBe(false);
    expect(guard.isEcho("oye ev busca un hotel en Madrid")).toBe(false);
    guard.end();
    now = 600;
    expect(guard.isEcho("iniciada y lista")).toBe(true);
    now = 800;
    expect(guard.isActive()).toBe(false);
    expect(guard.isEcho("iniciada y lista")).toBe(false);
    expect(guard.isEcho("iniciada y lista", true)).toBe(true);
  });
  it("a stop phrase counts as echo only when EV said it as a clause of its own", () => {
    const guard = new EchoGuard();
    guard.begin("De nada. Gracias, Alex. Busco un vuelo para Madrid.");
    expect(guard.isEcho("gracias")).toBe(true);
    expect(guard.isEcho("para")).toBe(false);
  });
});

it("words that Whisper got right are not replaced by technical terms", async () => {
  const { text } = await new VoskSTTProvider("x").transcribeText("escribe a Rian por qué los niños se reían en clase");
  expect(text).toBe("escribe a Rian por qué los niños se reían en clase");
  const open = async (t: string) => (await new VoskSTTProvider("x").transcribeText(t)).text;
  expect([await open("abre Git"), await open("abre la carpeta Git")]).toEqual(["abre GitHub", "abre la carpeta Git"]);
});

it("Vosk's folder goes first in PATH, once", () => {
  const env = { PATH: "C:\\Git\\bin;C:\\vosk;C:\\Windows" };
  prependToPath("C:\\vosk", env, ";");
  expect(env).toEqual({ PATH: "C:\\vosk;C:\\Git\\bin;C:\\Windows" });
});
