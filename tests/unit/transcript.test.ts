import { describe, it, expect } from "vitest";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { UserRegistry } from "../../src/core/users/registry.js";
import { createPrimaryProfile, createSecondaryProfile } from "../../src/core/users/defaults.js";
import {
  normalizeTranscript,
  mergeTranscripts,
  hasWakeWord,
  isLikelyHallucination,
  isPauseCommand,
  isCloseCommand,
  isResumeWake,
  loadUserCorrections,
} from "../../src/voice/transcript.js";

const user = loadUserCorrections(path.resolve("config/voice-corrections.json"));

describe("normalizeTranscript", () => {
  it("quita puntuación de Whisper y la coma tras el saludo", () => {
    expect(normalizeTranscript("Oye, pon mi playlist en aleatorio.", [])).toBe("Oye pon mi playlist en aleatorio");
  });
  it("convierte formas 'usted' en imperativo y añade ':' tras la IA", () => {
    expect(normalizeTranscript("Escriba en ChatGPT, explícame Docker.", [])).toBe("escribe en ChatGPT: explícame Docker");
  });
  it("corrige nombres de apps y wake word de Vosk", () => {
    expect(normalizeTranscript("oye y vi abre chat g p t", [])).toBe("oye EV abre ChatGPT");
    expect(normalizeTranscript("y vi la película anoche", [])).toBe("y vi la película anoche");
    expect(normalizeTranscript("abre géminis", [])).toBe("abre Gemini");
  });
  it("aplica correcciones del archivo del usuario", () => {
    expect(user.length).toBeGreaterThan(0);
    expect(normalizeTranscript("busca el archivo en mis desfaraz", user)).toBe("busca el archivo en mis descargas");
    expect(normalizeTranscript("abre hooker desktop", user)).toBe("abre Docker desktop");
  });
  it("suma las correcciones personales del archivo local", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-corr-"));
    const local = path.join(dir, "voice-corrections.local.json");
    fs.writeFileSync(local, JSON.stringify({ correcciones: [{ de: "\\bsoy\\s+a\\s+lex\\b", a: "soy Alex" }] }));
    const both = loadUserCorrections([path.resolve("config/voice-corrections.json"), local, path.join(dir, "no-existe.json")]);
    expect(both.length).toBe(user.length + 1);
    expect(normalizeTranscript("soy a lex abre Gemini", both)).toBe("soy Alex abre Gemini");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it("lee correcciones guardadas como UTF-8 con BOM", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-corr-"));
    const file = path.join(dir, "bom.json");
    fs.writeFileSync(file, "\uFEFF" + JSON.stringify({ correcciones: [{ de: "x", a: "y" }] }));
    expect(loadUserCorrections(file)).toHaveLength(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it.each(["Escribe a Sam que ponga la mesa", "Recuérdame que no abra la puerta", "Dile que Alex busque las llaves", "Avísame cuando abra el banco", "Quién ganó el premio Emmy", "Lee el horóscopo de Géminis"])(
    "no cambia lo que se dicta ni palabras correctas: '%s'",
    (t) => expect(normalizeTranscript(t, [])).toBe(t),
  );
  it("sigue entendiendo las órdenes de usted", () => {
    expect(normalizeTranscript("Oye EV, abra Spotify y ponga música.", [])).toBe("Oye EV, abre Spotify y pon música");
    expect(normalizeTranscript("Quiero que me ponga música", [])).toBe("Quiero que me pon música");
    expect(normalizeTranscript("Escriba en géminis, hola", [])).toBe("escribe en Gemini: hola");
  });
  it("ignora entradas inválidas del archivo de correcciones", () => {
    expect(loadUserCorrections(path.resolve("config/no-existe.json"))).toEqual([]);
  });
});

describe("wake word y estados", () => {
  it.each(["oye EV pon música", "hola Ivi", "Hey Ivy, abre YouTube", "despierta", "oye y vi"])("detecta wake en '%s'", (t) => {
    expect(hasWakeWord(normalizeTranscript(t, []))).toBe(true);
  });
  it.each(["pon mi playlist", "busca el archivo", "levanta la mano"])("no detecta wake en '%s'", (t) => {
    expect(hasWakeWord(t)).toBe(false);
  });
  it("pausa, cierre y reanudación", () => {
    expect(isPauseCommand("ponte en pausa")).toBe(true);
    expect(isPauseCommand("Duérmete")).toBe(true);
    expect(isPauseCommand("pausa la música")).toBe(false);
    expect(isCloseCommand("Ivi, ciérrate")).toBe(true);
    expect(isCloseCommand("hasta luego EV")).toBe(true);
    expect(isResumeWake("buenos días")).toBe(true);
  });
  it("identidad: nombre, pronunciación y alias configurados", () => {
    const users = new UserRegistry();
    users.register(createPrimaryProfile({ aliases: ["alexis", "a\\s?lex"] }));
    users.register(createSecondaryProfile({ aliases: ["sand"] }));
    expect(users.matchInText("soy Álex")).toBe("alex");
    expect(users.matchInText("soy ALEX")).toBe("alex");
    expect(users.matchInText("soy a lex")).toBe("alex");
    expect(users.matchInText("soy Sam")).toBe("sam");
    expect(users.matchInText("soy sand")).toBe("sam");
    expect(users.matchInText("soy samuel")).toBeNull();
    expect(users.matchInText("soy programador")).toBeNull();
    expect(users.whoAreYouQuestion()).toBe("¿Eres Alex o Sam?");
  });
});

describe("Whisper: alucinaciones y fusión con Vosk", () => {
  it.each(["Subtítulos realizados por la comunidad de Amara.org", "¡Gracias por ver el video!", "[Música]", "...", "Gracias."])(
    "'%s' es alucinación",
    (t) => expect(isLikelyHallucination(t)).toBe(true),
  );
  it("texto real no es alucinación", () => {
    expect(isLikelyHallucination("Pon mi playlist en aleatorio.")).toBe(false);
  });
  it("prefiere Whisper y conserva la wake word que solo Vosk oyó", () => {
    expect(mergeTranscripts("oye y vi disponible la lista en aleatorio", "Oye, pon mi playlist en aleatorio.", [])).toBe(
      "oye EV pon mi playlist en aleatorio",
    );
  });
  it.each(["oye vi abre Spotify", "bueno di abre Spotify", "hola david abre Spotify", "y vi abre Spotify"])("'%s' solo llama a EV sin Whisper que lo desmienta", (t) => {
    expect(mergeTranscripts(t, null, [], true)).toBe("oye EV abre Spotify");
    expect(hasWakeWord(mergeTranscripts(t, null, [], false))).toBe(false);
    expect(mergeTranscripts(t, "Oye, vi a tu mamá ayer.", [], true)).toBe("Oye vi a tu mamá ayer");
    expect(mergeTranscripts(t, "Oye EV, abre Spotify.", [], true)).toBe("Oye EV, abre Spotify");
  });
  it("si Whisper solo omitió la forma dudosa, la llamada se conserva", () => {
    expect(mergeTranscripts("oye vi abre spotify", "Oye, abre Spotify.", [], true)).toBe("oye EV abre Spotify");
    expect(mergeTranscripts("oye vi abre spotify", "Oye, abre Spotify.", [], false)).toBe("Oye abre Spotify");
    expect(mergeTranscripts("hola david abre la puerta", "Hola David, abre la puerta.", [], true)).toBe("Hola David, abre la puerta");
  });
  it.each(["oye vi que llegaste tarde", "hola gaby mándame la foto", "y ve para la casa", "ay vi una rata"])("'%s' es habla normal aunque falte Whisper", (t) => {
    expect(mergeTranscripts(t, null, [], true)).toBe(t);
  });
  it.each([["oye vi", ""], ["oye di qué hora es", " qué hora es"], ["y vi ponme música", " ponme música"], ["oye beat soy Alex", " soy Alex"], ["oye vi para", " para"]])("'%s' llama a EV", (t, order) => {
    expect(mergeTranscripts(t, null, [], true)).toBe(`oye EV${order}`);
  });
  it("una palabra más larga no es la llamada", () => {
    for (const t of ["oye vicente ven", "bueno dime la verdad", "y ver una película", "oye vió algo"]) expect(mergeTranscripts(t, null, [], true)).toBe(t);
  });
  it("usa Vosk si Whisper falla o alucina", () => {
    expect(mergeTranscripts("pon mi playlist", null, [])).toBe("pon mi playlist");
    expect(mergeTranscripts("pon mi playlist", "Subtítulos realizados por la comunidad de Amara.org", [])).toBe("pon mi playlist");
  });
});

describe("\"Ivi\" said slowly", () => {
  it.each([
    ["oye alivia y qué hora es", "Oye ahí, vi ahí, ¿qué hora es?", "oye EV qué hora es"],
    ["alivia y sube el volumen", "Ahí vi ahí, sube el volumen.", "oye EV sube el volumen"],
  ])("%s", (vosk, whisper, expected) => expect(mergeTranscripts(vosk, whisper, [], true).replace(/\?$/, "")).toBe(expected));
  it.each(["Oye, vi dónde dejaste las llaves", "Oye, vi qué hiciste ayer", "Oye, Bibi, pon la mesa", "Vivi, pon la mesa", "Oye, ahí vi dónde dejaste las llaves"])("%s is not for EV", (text) =>
    expect(mergeTranscripts(text.toLowerCase(), text, [], true)).not.toMatch(/^oye EV/));
});
