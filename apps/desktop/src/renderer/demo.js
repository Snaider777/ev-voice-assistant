// Demo for a normal browser: same interface as window.ev, with an imitation of the engine and the example profiles.
// Address options: ?mode=expanded &theme=light &panel=memory &scene=offline|confirm|writing|long|empty|speaking|loading|missed|mute &users=long
import { clock } from "./dom.js";
import { normalize } from "./text.js";

const USERS = [
  { id: "alex", name: "Alex", spoken: "Álex" },
  { id: "sam", name: "Sam", spoken: "Sam" },
];
const LONG_USERS = [
  { id: "alex", name: "Alejandra Fernanda", spoken: "Alejandra" },
  { id: "sam", name: "Sebastián Maximiliano", spoken: "Sebastián" },
  { id: "mar", name: "María de los Ángeles", spoken: "María" },
];
const TRACKS = [
  { title: "Luces de neón", artist: "Nova Pulse" },
  { title: "Ciudad de cristal", artist: "Los Satélites" },
  { title: "Medianoche en el valle", artist: "Aurora Sur" },
];
const MICROPHONES = ["Micrófono (Auriculares de ejemplo)", "Micrófono de la laptop"];
const LONG_WORD_URL = `https://ejemplo.org/${"seccion-muy-larga-".repeat(8)}final`;
const LONG_REPLY = Array.from({ length: 24 }, (_v, i) => `Párrafo ${i + 1}. El río baja despacio entre las piedras y la gente del valle prepara la feria: hay pan, música, libros usados y una mesa larga donde cada quien cuenta lo que aprendió.`).join("\n\n");

const seedLists = () => ({
  memory: {
    alex: [
      { id: "m1", text: "Prefiere respuestas técnicas y cortas.", detail: "Preferencia", shared: false },
      { id: "m2", text: "El proyecto de la tesis está en la carpeta Documentos, dentro de Clima.", detail: "Proyecto", shared: false },
      { id: "m3", text: "La lista de compras se hace los sábados.", detail: "Compartido", shared: true },
    ],
    sam: [
      { id: "m4", text: "Prefiere explicaciones paso a paso.", detail: "Preferencia", shared: false },
      { id: "m3", text: "La lista de compras se hace los sábados.", detail: "Compartido", shared: true },
    ],
  },
  reminders: {
    alex: [
      { id: "r1", text: "Sacar el pan del horno", detail: "hoy a las 18:30" },
      { id: "r2", text: "Llamar al dentista para cambiar la cita", detail: "mañana a las 9:00" },
    ],
    sam: [],
  },
  notes: {
    alex: [{ id: "n1", text: "Ideas para el informe: comparar tres fuentes y dejar los enlaces al final.", detail: "18 dic", shared: false }],
    sam: [{ id: "n2", text: "Receta: dos tazas de harina, una de agua y una pizca de sal.", detail: "20 dic", shared: false }],
  },
});

export function createDemo() {
  const query = new URLSearchParams(window.location.search);
  const scene = query.get("scene");
  const users = query.get("users") === "long" ? LONG_USERS : USERS;
  const listeners = new Set();
  const lists = seedLists();
  let userId = "alex";
  let state = "idle";
  let paused = false;
  let track = null;
  let question = null;
  let microphone = null;
  let learned = 0;
  let testing = false;
  let turn = 0;
  let answers = 0;
  let stops = 0;
  let queue = Promise.resolve();
  let mode = query.get("mode") === "expanded" ? "expanded" : "compact";

  const emit = (event) => listeners.forEach((fn) => fn(event));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const nameOf = () => users.find((u) => u.id === userId)?.name.split(" ")[0] ?? "";
  const status = (next) => emit({ type: "status", state: (state = next), isListening: !paused, activeUserId: userId, spokenText: "" });
  const rest = () => status(paused ? "paused" : "idle");
  const engine = () => emit({ type: "engine", engine: { llm: { provider: "demo", model: "modelo de ejemplo", ready: true }, voice: { ready: scene !== "loading", loading: scene === "loading", reason: "", learnedCalls: learned, microphone: { name: microphone ?? MICROPHONES[0], choice: microphone, names: MICROPHONES, flat: scene === "mute" } }, activeUserId: userId, permissionsMode: userId === "sam" ? "SAFE" : "NORMAL" } });
  const reply = (text, usedTool = null, id = null) => emit({ type: "response", id, text, userId, usedTool });
  const play = (index, changes = {}) => {
    const at = (index + TRACKS.length) % TRACKS.length;
    track = { type: "nowPlaying", userId, platform: "spotify", shuffle: "on", ...track, ...TRACKS[at], at, isPlaying: true, ...changes };
    emit(track);
  };
  const ask = (message, run, seconds = 60) => {
    question = { id: `q${++turn}`, run };
    emit({ type: "confirmation", userId, pending: { id: question.id, message, expiresAt: Date.now() + seconds * 1000 } });
  };

  async function write(text) {
    const id = `t${++turn}`;
    const mine = turn;
    for (const word of text.split(/(?<=\s)/)) {
      if (mine !== turn) return null;
      emit({ type: "delta", id, text: word });
      await wait(45);
    }
    return id;
  }

  /** One at a time, like the engine. `Detener` drops the one running and the ones waiting. */
  async function command(text) {
    const at = stops;
    await wait(200);
    emit({ type: "heard", text, userId });
    queue = queue.then(() => (at === stops ? answer(text, at) : undefined));
  }

  async function answer(text, at) {
    const mine = ++answers;
    const n = normalize(text);
    const user = users.find((u) => n === normalize(`soy ${u.name}`));
    status("processing");
    await wait(700);
    if (at !== stops) return;
    if (user) {
      userId = user.id;
      question = null;
      track = null;
      rest();
      engine();
      reply(`Hola, ${nameOf()}. ¿Qué hacemos?`);
    } else if (/^(?:borra|elimina)\b/.test(n)) {
      const message = "Voy a enviar \"notas.txt\" a la Papelera. ¿Lo borro?";
      reply(message, "delete_file");
      ask(message, () => reply("Envié notas.txt a la Papelera.", "delete_file"));
    } else if (/^pausa/.test(n) && track) {
      emit((track = { ...track, isPlaying: false }));
      reply("Pausé la música.", "music");
    } else if (/^reanuda/.test(n) && track) {
      play(track.at);
      reply("Sigue sonando.", "music");
    } else if (/^(?:siguiente|cancion anterior)/.test(n) && track) {
      play(track.at + (n.startsWith("siguiente") ? 1 : -1));
      reply(`Ahora suena ${track.title}.`, "music");
    } else if (/aleatorio/.test(n) && track) {
      emit((track = { ...track, shuffle: n.startsWith("quita") ? "off" : "on" }));
      reply(n.startsWith("quita") ? "Quité el modo aleatorio." : "Puse el modo aleatorio.", "music");
    } else if (/^pon /.test(n)) {
      status("executing");
      emit({ type: "activity", text: "Abriendo Spotify…" });
      await wait(1400);
      if (at !== stops) return;
      play(0);
      reply("Tu playlist ya suena en Spotify.", "music");
    } else if (/hora/.test(n)) {
      reply(`Son las ${clock(Date.now())}.`, "get_time");
    } else if (/^hola|^oye ev/.test(n)) {
      reply(`Hola, ${nameOf()}. ¿Qué hacemos?`);
    } else {
      const full = `Esto es una demostración, así que no hice nada de verdad. Con EV instalado, me encargaría de «${text}» y te contaría el resultado aquí.`;
      const id = await write(full);
      if (!id) return;
      reply(full, null, id);
    }
    status("speaking");
    void wait(1800).then(() => mine === answers && rest());
  }

  async function run(action) {
    switch (action.type) {
      case "command":
        return command(action.text);
      case "confirm": {
        const pending = question;
        question = null;
        emit({ type: "confirmation", userId, pending: null });
        if (pending?.id !== action.id) return;
        if (action.accept) pending.run();
        else reply("De acuerdo, lo dejo como está.");
        return;
      }
      case "stop":
        stops++;
        turn++;
        emit({ type: "activity", text: "Tarea cancelada" });
        return rest();
      case "pause":
        paused = action.paused;
        return state === "idle" || state === "paused" ? rest() : status(state); // The answer in progress goes on
      case "microphone":
        microphone = action.name;
        return engine();
      case "voiceTest":
        testing = action.active;
        emit({ type: "voiceTest", active: testing, result: null });
        await wait(1500);
        if (testing) emit({ type: "voiceTest", active: true, result: { text: "oye alivia", accepted: false, learnable: true } });
        return;
      case "learnCall":
        learned++;
        engine();
        return emit({ type: "activity", text: "Aprendí cómo me llamas" });
      case "forgetCalls":
        learned = 0;
        return engine();
      case "delete":
        await wait(300);
        lists[action.topic][userId] = (lists[action.topic][userId] ?? []).filter((i) => i.id !== action.id);
        emit({ type: "activity", text: "Eliminado" });
      // falls through
      case "query":
        await wait(120);
        emit({ type: "snapshot", topic: action.topic, userId, items: lists[action.topic][userId] ?? [] });
        return;
      case "shutdown":
        emit({ type: "connection", state: "offline", reason: "closed" });
    }
  }

  function seed() {
    if (scene === "offline") return emit({ type: "connection", state: "offline", reason: "closed" });
    emit({ type: "connection", state: "online" });
    engine();
    rest();
    if (scene === "empty") return;
    emit({ type: "heard", text: "Pon mi playlist en aleatorio", userId });
    emit({ type: "activity", text: "Abriendo Spotify…" });
    reply("Tu playlist ya suena en Spotify.", "music");
    play(0);
    emit({ type: "heard", text: "¿Cuál es la versión recomendada de Node.js?", userId });
    reply("Para la mayoría de los proyectos conviene la versión LTS, que recibe correcciones durante más tiempo.\nFuente: https://nodejs.org/es/about/previous-releases", "web_search");
    if (scene === "long") reply(`${LONG_REPLY}\n\nFuente: ${LONG_WORD_URL}`);
    if (scene !== "loading") emit({ type: "level", level: scene === "mute" ? 0 : 0.45 });
    if (scene === "missed") emit({ type: "hearing", state: "missed" });
    if (scene === "speaking") status("speaking");
    if (scene === "writing") {
      emit({ type: "heard", text: "Resúmeme la diferencia entre Docker y Kubernetes", userId });
      status("processing");
      emit({ type: "delta", id: "seed", text: "Docker empaqueta una aplicación con todo lo que necesita. Kubernetes reparte muchos de esos paquetes entre varias" });
    }
    if (scene === "confirm") {
      const message = "Voy a enviar \"notas.txt\", de Documentos, a la Papelera. ¿Lo borro?";
      reply(message, "delete_file");
      ask(message, () => reply("Envié notas.txt a la Papelera.", "delete_file"));
    }
  }

  return {
    onEvent(callback) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    ready: seed,
    getAppInfo: async () => ({
      users,
      avatar: "assets/orb.png",
      avatarModule: null,
      mode,
      panel: query.get("panel") ?? undefined,
      prefs: { ...(query.get("theme") ? { theme: query.get("theme") } : {}), ...(query.get("size") ? { size: query.get("size") } : {}) },
      shortcut: null,
    }),
    async send(action) {
      if (scene === "offline") return { ok: false, error: "EV está cerrado, así que no lo envié." };
      setTimeout(() => void run(action), 0);
      return { ok: true };
    },
    async setMode(next) {
      mode = next;
      return mode;
    },
    setPinned: async (on) => on,
    setTheme: async () => true,
    setShortcut: async () => null,
    async openExternal(url) {
      window.open(url, "_blank", "noopener,noreferrer");
      return { ok: true };
    },
    async copy(text) {
      try {
        await navigator.clipboard.writeText(text);
        return { ok: true };
      } catch {
        return { ok: false, error: "El navegador no permitió copiar." };
      }
    },
    minimize: () => emit({ type: "notice", level: "info", text: "En la demo la ventana no se minimiza." }),
    hide: () => emit({ type: "notice", level: "info", text: "En la demo la ventana no se oculta." }),
  };
}
