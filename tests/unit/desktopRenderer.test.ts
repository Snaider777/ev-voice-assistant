import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const APP = path.resolve("apps/desktop");
const load = (file: string) => import(/* @vite-ignore */ pathToFileURL(path.join(APP, "src/renderer", file)).href);
const { Session } = await load("session.js");
const { confirmLabels, isDone, nextPlaceholder, remaining, spokenToWritten, splitLinks } = await load("text.js");
const { COMMAND_GROUPS } = await load("commands.js");

describe("conversation on screen", () => {
  let now = 0;
  const create = () => new Session({ now: () => now });

  it("forgets everything when the profile changes: Alex, Sam, Alex", () => {
    const s = create();
    s.setUser("alex");
    s.add("user", "recuerda que mi clave es azul");
    s.reply("Lo recordaré.");
    s.log("Guardando");
    s.delta({ id: "t1", text: "secreto" });
    expect(s.setUser("sam").changed).toBe(true);
    expect([s.entries, s.activity, s.stream, s.lastReply]).toEqual([[], [], null, null]);
    expect(s.delta({ id: "t1", text: " de Alex" })).toBeNull();
    s.setUser("alex");
    expect(s.entries).toEqual([]);
  });

  it("does not show a late answer for the previous person", () => {
    const s = create();
    s.setUser("sam");
    expect(s.accepts({ type: "response", userId: "alex", text: "privado" })).toBe(false);
    expect(s.accepts({ type: "response", userId: "sam", text: "hola" })).toBe(true);
    expect(s.accepts({ type: "response", userId: null, text: "¿Quién eres?" })).toBe(true);
  });

  it("shows the greeting that arrives just before the profile change", () => {
    const s = create();
    s.setUser("alex");
    const greeting = { type: "response", userId: "sam", text: "Hola, Sam." };
    expect(s.accepts(greeting)).toBe(false);
    expect(s.setUser("sam").released).toEqual([greeting]);
    s.accepts({ type: "response", userId: "alex", text: "privado" });
    now += 10_000;
    expect(s.setUser("alex").released).toEqual([]);
  });

  it("confirms a typed sentence without repeating it", () => {
    const s = create();
    const first = s.add("user", "siguiente canción", "sending");
    s.add("user", "siguiente canción", "sending");
    expect(s.heard("siguiente canción")).toBe(first);
    s.heard("algo dicho en voz alta");
    expect(s.entries.map((e: { status?: string }) => e.status)).toEqual([undefined, "sending", undefined]);
  });

  it("marks as failed what EV never confirmed", () => {
    const s = create();
    s.heard("hola");
    s.add("user", "pon música", "sending");
    expect(s.failUnconfirmed()).toHaveLength(1);
    expect(s.entries[1].status).toBe("failed");
  });

  it("joins the pieces of an answer and ignores the ones that arrive after it", () => {
    const s = create();
    expect(s.delta({ id: "t1", text: "Hola" })).toBe("Hola");
    expect(s.delta({ id: "t1", text: ", Alex" })).toBe("Hola, Alex");
    s.reply("Hola, Alex.", "t1");
    expect(s.stream).toBeNull();
    expect(s.delta({ id: "t1", text: "." })).toBeNull();
    expect(s.delta({ id: "t2", text: "Otra" })).toBe("Otra");
  });
});

describe("texts", () => {
  it("turns addresses into links with the real host and leaves the punctuation out", () => {
    expect(splitLinks("Mira (https://es.wikipedia.org/wiki/Mercurio_(planeta)). Fin")).toEqual([
      { text: "Mira (" },
      { url: "https://es.wikipedia.org/wiki/Mercurio_(planeta)", label: "es.wikipedia.org/wiki/Mercurio_(planeta)" },
      { text: "). Fin" },
    ]);
    expect(splitLinks("https://nodejs.org@malo.example/x")[0].label).toBe("malo.example/x");
    expect(splitLinks(`https://ejemplo.org/${"a".repeat(300)}`)[0].label.length).toBeLessThanOrEqual(46);
    expect(splitLinks("https:// nada")).toEqual([{ text: "https:// nada" }]);
  });

  it.each([
    ['Voy a enviar "notas.txt" a la Papelera. ¿Lo borro?', "Borrar", "Conservar", true],
    ["Voy a enviar el formulario que rellené. ¿Lo envío?", "Enviar", "Cancelar", false],
    ['Voy a cambiar a la rama "main". ¿Cambio?', "Cambiar", "Cancelar", false],
    ["Voy a escribir en la página. ¿Lo hago?", "Confirmar", "Cancelar", false],
    ["Esto va a borrar tus recuerdos. ¿Confirmas?", "Confirmar", "Conservar", true],
  ])("names the buttons after the action: %s", (message, accept, cancel, destructive) => {
    expect(confirmLabels(message)).toEqual({ accept, cancel, destructive });
  });

  it("celebrates only results", () => {
    expect(isDone("Bajé el volumen al 30%.", "set_volume")).toBe(true);
    expect(isDone("Nota guardada.", "create_note")).toBe(true);
    for (const text of ["No pude abrir Spotify.", "Voy a borrar notas.txt. ¿Lo borro?", "Lo siento, falló."]) expect(isDone(text, "x"), text).toBe(false);
    expect(isDone("Hola, Alex.", null)).toBe(false);
  });

  it("writes names as they are written, not as they are said", () => {
    const users = [{ id: "alex", name: "Alex", spoken: "Álex" }];
    expect(spokenToWritten("Hola, Álex. Soy Ivi. Álexis no.", users)).toBe("Hola, Alex. Soy EV. Álexis no.");
  });

  it("counts the time left without going below zero", () => {
    expect([remaining(59_200), remaining(-5), remaining(180_000)]).toEqual(["60 s", "0 s", "3 min"]);
  });

  it("finds the gaps of a sentence", () => {
    const text = "Pon <canción> en <sitio>";
    expect(nextPlaceholder(text, 0)).toEqual({ start: 4, end: 13 });
    expect(nextPlaceholder(text, 13)).toEqual({ start: 17, end: 24 });
    expect(nextPlaceholder(text, 24)).toEqual({ start: 4, end: 13 });
    expect(nextPlaceholder("hola", 0)).toBeNull();
  });
});

describe("page", () => {
  const html = fs.readFileSync(path.join(APP, "index.html"), "utf-8");
  const scripts = fs.readdirSync(path.join(APP, "src/renderer")).map((f) => fs.readFileSync(path.join(APP, "src/renderer", f), "utf-8"));

  it("keeps a strict content policy and never inserts HTML", () => {
    expect(html).toContain("script-src 'self'; style-src 'self';");
    expect(html).toContain("connect-src 'none'");
    expect(html).not.toMatch(/unsafe-|\sstyle="|\son\w+="/);
    for (const code of scripts) expect(code).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|eval\(/);
  });

  it("has every icon it uses and no emoji", () => {
    const known = new Set([...html.matchAll(/<symbol id="i-([\w]+(?:-\w+)*)"/g)].map((m) => m[1]));
    const used = [...html.matchAll(/href="#i-([\w-]+)"/g), ...scripts.flatMap((c) => [...c.matchAll(/icon(?:\(|: )"([\w-]+)"/g)])].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(30);
    for (const name of used) expect(known.has(name), name).toBe(true);
    for (const text of [html, ...scripts]) expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it("has one live region, so a reply is read once", () => {
    expect(html.match(/role="(?:status|alert)"|aria-live="(?:polite|assertive)"/g)).toEqual(['role="status"']);
  });

  it("offers sentences that fit in one order", () => {
    for (const group of COMMAND_GROUPS) for (const item of group.items) expect(item.text.length).toBeLessThan(100);
  });
});
