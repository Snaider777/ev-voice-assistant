import { describe, it, expect } from "vitest";
import { parseMusicIntent, normalizeMusicVocabulary } from "../../src/core/intents/music.js";

describe("parseMusicIntent — playlist de Spotify", () => {
  it.each([
    ["pon mi playlist", "default"],
    ["EV, pon mi playlist en aleatorio", "shuffle"],
    ["oye EV reproduce mi playlist en orden", "linear"],
    ["pon mi play list aleatoria", "shuffle"],
    ["reproduce mi lista de reproducción desde el principio", "linear"],
    ["pon mi música", "default"],
    ["pon música", "default"],
    ["ponme mi playlist de spotify lineal", "linear"],
    ["quiero escuchar mi playlist revuelta", "shuffle"],
  ])("%s → play_playlist(%s)", (phrase, mode) => {
    expect(parseMusicIntent(phrase)).toEqual({ kind: "play_playlist", mode });
  });
});

describe("parseMusicIntent — canciones", () => {
  it("sin plataforma usa default", () => {
    expect(parseMusicIntent("pon Ojitos Lindos")).toEqual({ kind: "play_query", query: "Ojitos Lindos", platform: "default" });
  });
  it("Spotify explícito", () => {
    expect(parseMusicIntent("reproduce la canción Ojitos Lindos en Spotify")).toEqual({ kind: "play_query", query: "Ojitos Lindos", platform: "spotify" });
  });
  it("variante fonética de Spotify", () => {
    expect(parseMusicIntent("pon amor completo en espotifai")).toEqual({ kind: "play_query", query: "amor completo", platform: "spotify" });
  });
  it("YouTube explícito y variante 'yu tube'", () => {
    expect(parseMusicIntent("pon Mon Laferte en YouTube")).toEqual({ kind: "play_query", query: "Mon Laferte", platform: "youtube" });
    expect(parseMusicIntent("pon Mon Laferte en yu tube")).toEqual({ kind: "play_query", query: "Mon Laferte", platform: "youtube" });
  });
  it("'video' implica YouTube", () => {
    expect(parseMusicIntent("pon el video de Bohemian Rhapsody")).toEqual({ kind: "play_query", query: "Bohemian Rhapsody", platform: "youtube" });
  });
  it("cortesía y música de artista", () => {
    expect(parseMusicIntent("¿puedes poner música de Bad Bunny por favor?")).toEqual({ kind: "play_query", query: "Bad Bunny", platform: "default" });
  });
  it("busca la canción en Spotify", () => {
    expect(parseMusicIntent("busca la canción Tusa en spotify")).toEqual({ kind: "play_query", query: "Tusa", platform: "spotify" });
  });
  it("conserva tildes y mayúsculas de la consulta", () => {
    const r = parseMusicIntent("pon Canción Bonita de Carlos Vives") as { kind: string; query: string };
    expect(r.kind).toBe("play_query");
    expect(r.query).toBe("Canción Bonita de Carlos Vives");
  });
});

describe("parseMusicIntent — controles", () => {
  it.each([
    ["pausa la música", "pause"],
    ["pon pausa", "pause"],
    ["para la música", "pause"],
    ["reanuda la música", "resume"],
    ["dale play", "resume"],
    ["siguiente canción", "next"],
    ["siguiente", "next"],
    ["salta esta canción", "next"],
    ["canción anterior", "previous"],
    ["pon la anterior", "previous"],
    ["¿qué canción está sonando?", "now_playing"],
    ["¿cómo se llama esta canción?", "now_playing"],
  ])("%s → %s", (phrase, kind) => {
    expect(parseMusicIntent(phrase)?.kind).toBe(kind);
  });

  it("aleatorio on/off", () => {
    expect(parseMusicIntent("activa el aleatorio")).toEqual({ kind: "shuffle", on: true });
    expect(parseMusicIntent("quita el aleatorio")).toEqual({ kind: "shuffle", on: false });
    expect(parseMusicIntent("ponla en orden")).toEqual({ kind: "shuffle", on: false });
  });

  it("recomendados de YouTube", () => {
    expect(parseMusicIntent("pon el primero")).toEqual({ kind: "youtube_option", option: "1" });
    expect(parseMusicIntent("el mix")).toEqual({ kind: "youtube_option", option: "mix" });
  });
});

describe("parseMusicIntent — no confunde otras órdenes", () => {
  it.each([
    "pon el volumen al 30%",
    "ponte en pausa",
    "pon esa parte entre paréntesis",
    "escribe en chatgpt: hola",
    "busca información sobre React",
    "busca el archivo segundo parcial",
    "abre la carpeta descargas",
    "qué hora es",
    "soy Alex",
    "recuerda que prefiero respuestas cortas",
  ])("%s → null", (phrase) => {
    expect(parseMusicIntent(phrase)).toBeNull();
  });
});

describe("normalizeMusicVocabulary", () => {
  it("corrige variantes de Vosk", () => {
    expect(normalizeMusicVocabulary("pon mi pley list en es poti fai")).toBe("pon mi playlist en spotify");
  });
});

describe("parseMusicIntent — regresiones de la revisión de código", () => {
  it.each([
    "abre mi lista de compras",
    "pon mi lista de tareas",
    "continúa con el resumen",
    "quiero ver el clima",
    "pon el brillo al 50%",
    "abre mi música",
    "cambia de tema",
  ])("%s → no es música", (phrase) => {
    expect(parseMusicIntent(phrase)).toBeNull();
  });

  it("quita la plataforma al inicio de la consulta", () => {
    expect(parseMusicIntent("busca en youtube tutoriales de react")).toEqual({ kind: "play_query", query: "tutoriales de react", platform: "youtube" });
    expect(parseMusicIntent("pon en spotify despacito")).toEqual({ kind: "play_query", query: "despacito", platform: "spotify" });
    expect(parseMusicIntent("pon youtube")).toBeNull();
  });

  it("'otra canción de X' busca a X; 'otra canción' sola es siguiente", () => {
    expect(parseMusicIntent("pon otra canción de Bad Bunny")).toEqual({ kind: "play_query", query: "Bad Bunny", platform: "default" });
    expect(parseMusicIntent("pon otra canción")).toEqual({ kind: "next" });
  });

  it("'continúa la música' sí reanuda", () => {
    expect(parseMusicIntent("continúa la música")).toEqual({ kind: "resume" });
    expect(parseMusicIntent("continua")).toEqual({ kind: "resume" });
  });

  it("abre mi playlist sigue funcionando", () => {
    expect(parseMusicIntent("abre mi playlist")).toEqual({ kind: "play_playlist", mode: "default" });
  });
});
