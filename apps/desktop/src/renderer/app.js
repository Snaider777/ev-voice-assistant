// EV window, page side. It has no access to Node: it talks to the main process through window.ev (preload.js).
// Without window.ev (a normal browser) it starts the demo, which imitates the engine with example profiles.
import { createActivityView } from "./activityView.js";
import { createAvatarView } from "./avatar.js";
import { createChatView } from "./chatView.js";
import { createConfirmView } from "./confirmView.js";
import { byId, setIcon, setLabel, store } from "./dom.js";
import { LIST_TOPICS, createListView } from "./listViews.js";
import { createMusicView } from "./musicView.js";
import { createPalette } from "./palette.js";
import { createProfileMenu } from "./profileMenu.js";
import { Session } from "./session.js";
import { createSettingsView } from "./settingsView.js";
import { createStateRow } from "./stateRow.js";
import { cleanSentence, fillGaps, isDone, nextPlaceholder, normalize, spokenToWritten } from "./text.js";

const TABS = ["chat", ...LIST_TOPICS];
const PANELS = [...TABS, "activity", "settings"];
const SILENT_AFTER_MS = 8000;
const NOTICE_MS = Object.freeze({ info: 4000, error: 9000, reminder: 9000 });
const BUSY = new Set(["processing", "executing", "speaking"]);
const HINTS = Object.freeze({
  connecting: "Un momento, lo estoy buscando.",
  closed: "Ábrelo con su acceso directo o con Iniciar_EV.bat. Esta ventana se conecta sola.",
  silent: "Puede estar ocupado o haberse cerrado. Si no vuelve en un minuto, ábrelo otra vez.",
  blocked: "Otro programa usa la conexión de EV. Cierra las otras ventanas de EV y abre esta de nuevo.",
});

const app = byId("app");
const input = byId("input");
const isDemo = !window.ev;
const api = window.ev ?? (await import("./demo.js")).createDemo();
const systemLight = window.matchMedia("(prefers-color-scheme: light)");

const session = new Session();
const ui = {
  connection: "connecting",
  reason: null,
  state: "idle",
  listening: true,
  engine: null,
  voiceTest: { active: false, result: null },
  mode: "compact",
  panel: "chat",
  shortcut: null,
  prefs: { theme: store.get("theme") ?? "dark", size: store.get("size") ?? "100", pinned: true },
};
const online = () => ui.connection === "online";

// ── Messages for the user ────────────────────────────────────────────────────
let announced = "";
let announceTimer = null;
/** The only live region: each text is read once. */
function announce(text) {
  silence();
  announced = text;
  announceTimer = setTimeout(() => (byId("announcer").textContent = text), 60);
}
function silence() {
  clearTimeout(announceTimer);
  announced = "";
  byId("announcer").textContent = "";
}

let noticeTimer = null;
function notice(text, level = "error", ms = NOTICE_MS[level]) {
  clearTimeout(noticeTimer);
  byId("notice").dataset.level = level;
  setIcon(byId("noticeIcon"), level === "error" ? "alert" : "check");
  byId("noticeText").textContent = text;
  byId("notice").hidden = false;
  noticeTimer = setTimeout(hideNotice, ms);
  announce(text);
}
function hideNotice() {
  clearTimeout(noticeTimer);
  byId("notice").hidden = true;
}

async function send(action) {
  try {
    const result = await api.send(action);
    return result?.ok === true ? { ok: true } : { ok: false, error: result?.error ?? "No pude enviarlo a EV. Prueba otra vez." };
  } catch {
    return { ok: false, error: "No pude enviarlo a EV. Prueba otra vez." };
  }
}
/** Sends and tells only the failure; the engine tells the result. */
async function request(action) {
  const result = await send(action);
  if (!result.ok) notice(result.error);
  return result.ok;
}

// ── Views ────────────────────────────────────────────────────────────────────
const avatar = createAvatarView({});
const stateRow = createStateRow();
const chat = createChatView({
  onLink: async (url) => {
    const result = await api.openExternal(url);
    if (!result?.ok) notice(result?.error ?? "No pude abrir el enlace.");
  },
  onCopy: async (text) => {
    const result = await api.copy(text);
    if (result?.ok) notice("Copié la respuesta.", "info");
    else notice(result?.error ?? "No pude copiar la respuesta.");
  },
  onRetry: (entry) => {
    if (online()) session.entries = session.entries.filter((e) => e !== entry);
    void say(entry.text);
  },
  onExample: prefill,
  onOpenChat: () => void openPanel("chat"),
});
const activity = createActivityView({ onExample: prefill });
const music = createMusicView({ onCommand: (text) => void say(text) });
const confirm = createConfirmView({
  onAnswer: (id, accept) => request({ type: "confirm", id, accept }),
  // The question never takes the focus from what the user is writing or choosing
  isTyping: () => palette.isOpen() || profile.isOpen() || (document.activeElement === input && input.value.length > 0),
  onClose: (reason, hadFocus) => {
    app.classList.remove("is-asking");
    renderState();
    if (reason === "expired") notice("Se acabó el tiempo, así que no hice nada.", "info");
    if (hadFocus) input.focus();
  },
});
const lists = Object.fromEntries(LIST_TOPICS.map((topic) => [topic, createListView(topic, { send, onExample: prefill, onError: notice })]));
const profile = createProfileMenu({ onChoose: (user) => say(`soy ${user.name}`), onError: notice, onClose: () => confirm.focus() });
const settings = createSettingsView({
  onTheme: (theme) => savePref("theme", theme),
  onSize: (size) => savePref("size", size),
  onPinned: togglePinned,
  onShortcut: async (enabled) => {
    ui.shortcut = await api.setShortcut(enabled);
    if (enabled && ui.shortcut && !ui.shortcut.works) notice(`Otro programa ya usa ${ui.shortcut.label}.`);
    renderSettings();
  },
  onListening: (on) => void request({ type: "pause", paused: !on }),
  onMicrophone: (name) => void request({ type: "microphone", name }),
  onVoiceTest: (active) => void request({ type: "voiceTest", active }),
  onLearnCall() {
    ui.voiceTest = { ...ui.voiceTest, result: null };
    void request({ type: "learnCall" });
    renderSettings();
  },
  onForgetCalls: () => void request({ type: "forgetCalls" }),
  onClose: () => void request({ type: "shutdown" }),
  refresh: renderSettings,
});
const palette = createPalette({
  actions: windowActions,
  onSentence: (item, now) => (now && online() ? void say(item.text) : prefill(item.text, item)),
  onClose: () => confirm.focus(),
});

function windowActions() {
  const light = document.documentElement.dataset.theme === "light";
  return [
    ...(BUSY.has(ui.state) && online() ? [{ text: "Detener lo que está haciendo", icon: "stop", run: stop }] : []),
    ...PANELS.map((id) => ({ text: `Ir a ${{ chat: "la conversación", memory: "Memoria", reminders: "Recordatorios", notes: "Notas", activity: "Actividad", settings: "Ajustes" }[id]}`, icon: id, run: () => void openPanel(id) })),
    { text: ui.mode === "expanded" ? "Reducir la ventana" : "Ampliar la ventana", icon: ui.mode === "expanded" ? "shrink" : "expand", run: toggleMode },
    { text: light ? "Usar el tema oscuro" : "Usar el tema claro", icon: "ready", run: () => savePref("theme", light ? "dark" : "light") },
    ...(online() && ui.engine?.voice.ready ? [{ text: ui.listening ? "Pausar la escucha" : "Reanudar la escucha", icon: ui.listening ? "mic-off" : "mic", run: toggleListening }] : []),
  ];
}

// ── Preferences ──────────────────────────────────────────────────────────────
function applyPrefs() {
  const { theme, size } = ui.prefs;
  const applied = theme === "light" || (theme === "system" && systemLight.matches) ? "light" : "dark";
  document.documentElement.dataset.theme = applied;
  document.documentElement.style.fontSize = `${["115", "130"].includes(size) ? size : 100}%`;
  void api.setTheme(applied);
}
function savePref(name, value) {
  ui.prefs[name] = value;
  store.set(name, value);
  applyPrefs();
  renderSettings();
}
async function togglePinned(on) {
  ui.prefs.pinned = (await api.setPinned(on)) === true;
  renderSettings();
}

// ── Size and panels ──────────────────────────────────────────────────────────
function applyMode(mode) {
  ui.mode = mode;
  app.dataset.mode = mode;
  document.documentElement.dataset.mode = mode;
  setIcon(byId("btnMode").querySelector("use"), mode === "expanded" ? "shrink" : "expand");
  setLabel(byId("btnMode"), mode === "expanded" ? "Reducir la ventana" : "Ampliar la ventana");
  showPanel(ui.panel);
  if (mode === "expanded") chat.scrollToEnd();
}
async function toggleMode() {
  applyMode(await api.setMode(ui.mode === "expanded" ? "compact" : "expanded"));
}

function showPanel(id) {
  ui.panel = PANELS.includes(id) ? id : "chat";
  for (const name of PANELS) byId(`panel-${name}`).hidden = name !== ui.panel;
  for (const [i, name] of TABS.entries()) {
    const tab = byId(`tab-${name}`);
    const selected = name === ui.panel;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected || (i === 0 && !TABS.includes(ui.panel)) ? 0 : -1;
  }
  byId("btnActivity").setAttribute("aria-pressed", String(ui.panel === "activity"));
  byId("btnSettings").setAttribute("aria-pressed", String(ui.panel === "settings"));
  app.dataset.panel = ui.panel;
  if (TABS.includes(ui.panel)) store.set("panel", ui.panel);
  if (ui.panel === "chat") {
    setUnread(false);
    chat.scrollToEnd();
  } else if (ui.panel === "activity") activity.render(session.activity);
  else if (ui.panel === "settings") renderSettings();
  else loadList();
}
function setUnread(unread) {
  const tab = byId("tab-chat");
  tab.toggleAttribute("data-unread", unread);
  if (unread) tab.setAttribute("aria-label", "Chat, mensaje nuevo");
  else tab.removeAttribute("aria-label");
}
async function openPanel(id) {
  ui.panel = id;
  if (ui.mode === "expanded") showPanel(id);
  else applyMode(await api.setMode("expanded"));
}
/** The header buttons open their panel, and a second press goes back. */
const togglePanel = (id) => showPanel(ui.panel === id ? (store.get("panel") ?? "chat") : id);

function loadList() {
  const list = lists[ui.panel];
  if (!list || ui.mode !== "expanded") return;
  if (online() && !session.userId) list.nobody();
  else void list.load();
}

/** Nobody sees the test any more, and meanwhile EV obeys nothing that is said. */
function endVoiceTest() {
  if (!ui.voiceTest.active) return;
  ui.voiceTest = { active: false, result: null };
  void request({ type: "voiceTest", active: false });
}

function renderSettings() {
  if (ui.panel !== "settings" || ui.mode !== "expanded") {
    endVoiceTest();
    if (ui.panel !== "settings") return;
  }
  settings.render({ prefs: ui.prefs, shortcut: ui.shortcut, engine: ui.engine, online: online(), listening: ui.listening, voiceTest: ui.voiceTest, profileName: profile.nameOf(session.userId) });
}

// ── What the user writes ─────────────────────────────────────────────────────
async function say(raw) {
  const text = cleanSentence(raw);
  if (!online()) {
    notice("EV no está conectado, así que no lo envié.");
    return false;
  }
  hideNotice();
  const entry = session.add("user", text, "sending");
  chat.sync(session.entries, { force: true });
  const result = await send({ type: "command", text });
  if (!result.ok) {
    session.mark(entry.id, "failed");
    chat.sync(session.entries);
    notice(result.error);
    return false;
  }
  setTimeout(() => {
    if (entry.status !== "sending" || !session.mark(entry.id, "silent")) return;
    chat.sync(session.entries);
    if (ui.mode === "compact") notice("EV no confirmó que recibió tu mensaje.");
  }, SILENT_AFTER_MS);
  return true;
}

/** Palette sentence that is being filled in. */
let template = null;
function prefill(text, sentence = null) {
  template = sentence;
  input.value = text;
  updateComposer();
  input.focus();
  const gap = nextPlaceholder(text, 0);
  input.setSelectionRange(gap?.start ?? text.length, gap?.end ?? text.length);
}

function updateComposer() {
  input.disabled = !online();
  input.placeholder = { online: "Escríbele a EV", connecting: "Conectando con EV", offline: "EV está cerrado", blocked: "Sin conexión con EV" }[ui.connection];
  byId("btnSend").disabled = !online() || input.value.trim() === "";
  const stoppable = online() && BUSY.has(ui.state);
  const button = byId("btnStop");
  if (!stoppable && document.activeElement === button) input.focus();
  button.hidden = !stoppable;
}

const stop = () => void request({ type: "stop" });
const toggleListening = () => void request({ type: "pause", paused: ui.listening });

// ── What the engine says ─────────────────────────────────────────────────────
function renderState() {
  stateRow.render({ connection: ui.connection, reason: ui.reason, state: ui.state, voice: ui.engine?.voice, asking: confirm.isOpen(), busy: BUSY.has(ui.state) });
  avatar.setState(online() ? (ui.state === "idle" && stateRow.isCalled() ? "listening" : ui.state) : ui.connection === "connecting" ? "idle" : "paused");
  const mic = byId("btnMic");
  const voiceReady = online() && ui.engine?.voice.ready === true;
  mic.disabled = !voiceReady;
  byId("micLevel").hidden = !voiceReady || !ui.listening;
  mic.setAttribute("aria-pressed", String(voiceReady && !ui.listening));
  setIcon(mic.querySelector("use"), voiceReady && ui.listening ? "mic" : "mic-off");
  setLabel(mic, voiceReady ? (ui.listening ? "Pausar la escucha" : "Reanudar la escucha") : online() && ui.engine?.voice.loading ? "Cargando la voz" : online() ? `Micrófono no disponible. ${ui.engine?.voice.reason ?? ""}`.trim() : "Micrófono no disponible: EV no está conectado");
  profile.setEnabled(online());
  updateComposer();
}

function showHint() {
  if (session.lastReply && online()) return chat.short(session.lastReply.text);
  if (!online()) return chat.short(HINTS[ui.connection] ?? HINTS[ui.reason] ?? HINTS.closed);
  chat.short(session.userId ? "¿Qué hacemos? Escríbeme aquí abajo o busca una orden con Ctrl + K." : "Dime quién eres: elige tu perfil arriba.");
}

function setActiveUser(userId) {
  const previous = session.userId;
  const { changed, released } = session.setUser(userId);
  profile.setActive(session.userId);
  if (previous === session.userId) return;
  if (changed) {
    confirm.drop();
    music.render(null);
    silence();
    chat.writing(null);
    chat.sync(session.entries);
    activity.render(session.activity);
    stateRow.clearActivity();
    hideNotice();
    if (previous) prefillSilently("");
    setUnread(false);
    if (session.userId) avatar.trigger("wave");
  }
  for (const topic of LIST_TOPICS) lists[topic].clear();
  showHint();
  loadList();
  renderSettings();
  released.forEach(handle);
}
function prefillSilently(text) {
  template = null;
  input.value = text;
  updateComposer();
}

function onReply(event) {
  session.reply(event.text, event.id);
  stateRow.clearActivity();
  renderState();
  if (!session.stream) chat.writing(null);
  chat.sync(session.entries);
  chat.revealReply();
  // A reminder in the middle of an answer: in the compact window the answer goes on, so the reminder is a notice
  if (session.stream && ui.mode === "compact") notice(event.text, "info", NOTICE_MS.reminder);
  else {
    chat.short(event.text);
    announce(event.text);
  }
  if (ui.panel !== "chat" && ui.mode === "expanded") setUnread(true);
  if (/^(?:hola|buenos dias|buenas)\b/.test(normalize(event.text))) avatar.trigger("wave");
  // "Recuerda que…" with the Memory panel open must show the new item
  if (lists[ui.panel] && !byId(`panel-${ui.panel}`).querySelector(".is-asking")) loadList();
  if (!event.usedTool || event.text.trim().endsWith("?")) return;
  const done = isDone(event.text, event.usedTool);
  if (done) avatar.trigger("celebrate");
  log(event.text.split(/(?<=[.!?])\s|\n/)[0].slice(0, 160), done ? "done" : "error");
}

function log(text, kind) {
  session.log(text, kind);
  if (ui.panel === "activity") activity.render(session.activity);
}

function onConnection(event) {
  const was = ui.connection;
  ui.connection = event.state;
  ui.reason = event.reason ?? null;
  if (!online()) {
    ui.state = "idle";
    ui.engine = null;
    confirm.drop();
    music.render(null);
    silence();
    stateRow.clearActivity();
    chat.writing(null);
    if (session.failUnconfirmed(ui.reason !== "silent").length) chat.sync(session.entries);
  }
  renderState();
  showHint();
  renderSettings();
  if (online() || was !== ui.connection) loadList();
  if (was === "online" && !online()) announce(`${byId("stateText").textContent}. ${byId("replyText").textContent}`);
}

const HANDLERS = {
  connection: onConnection,
  mode: (e) => applyMode(e.mode),
  openPanel: (e) => void openPanel(e.panel),
  focusInput() {
    palette.close(false);
    profile.close(false);
    input.focus();
  },
  notice: (e) => notice(e.text, e.level),
  status(e) {
    ui.state = e.state;
    ui.listening = e.isListening;
    // A complete answer closes its stream before EV rests, so this one was stopped
    if (!BUSY.has(e.state) && session.dropStream()) {
      chat.writing(null);
      if (session.entries.at(-1)?.kind === "ev") showHint();
      else chat.short("Respuesta detenida.");
    }
    setActiveUser(e.activeUserId);
    renderState();
    renderSettings();
    // The goodbye arrives only as speech
    if (e.spokenText && e.state === "idle") chat.short(spokenToWritten(e.spokenText, profile.users()));
  },
  engine(e) {
    ui.engine = e.engine;
    setActiveUser(e.engine.activeUserId);
    renderState();
    renderSettings();
  },
  heard(e) {
    session.heard(e.text);
    chat.sync(session.entries);
  },
  level: (e) => app.style.setProperty("--mic-level", e.level.toFixed(2)),
  hearing: (e) => stateRow.hear(e.state, renderState),
  voiceTest(e) {
    ui.voiceTest = { active: e.active, result: e.active ? (e.result ?? ui.voiceTest.result) : null };
    renderSettings();
    if (e.active && e.result) announce(`Oí: ${e.result.text}. ${e.result.accepted ? "Con esto EV te atiende" : "No reconocí mi nombre"}.`);
  },
  delta(e) {
    const text = session.delta(e);
    if (text === null) return;
    chat.writing(text);
    chat.short(text, { live: true });
  },
  response: onReply,
  confirmation(e) {
    if (!e.pending) return confirm.update(null);
    if (e.pending.expiresAt <= Date.now()) return;
    app.classList.add("is-asking");
    confirm.update(e.pending);
    renderState();
    // The same question usually arrives as a reply too, and it must not be read twice
    setTimeout(() => {
      if (confirm.isAsking(e.pending.id) && !announced.includes(e.pending.message)) announce(e.pending.message);
    }, 400);
  },
  activity(e) {
    const failed = /^no (?:pude|hay|encontre)\b/.test(normalize(e.text));
    stateRow.activity(e.text, renderState);
    renderState();
    log(e.text, failed ? "error" : "work");
    if (failed) notice(e.text);
  },
  snapshot(e) {
    if ((e.userId ?? null) === session.userId) lists[e.topic]?.show(e.items);
  },
  nowPlaying: (e) => music.render(e),
};
const OWNED = new Set(["heard", "response", "nowPlaying", "confirmation"]);

function handle(event) {
  if (!event || !HANDLERS[event.type]) return;
  if (OWNED.has(event.type) && !session.accepts(event)) return;
  HANDLERS[event.type](event);
}

// ── Keyboard and mouse ───────────────────────────────────────────────────────
function bind() {
  byId("composer").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!input.value.trim() || !online()) return;
    const { text, missing } = fillGaps(input.value, template);
    if (missing) {
      input.focus();
      input.setSelectionRange(missing.start, missing.end);
      return notice(`Falta completar «${text.slice(missing.start + 1, missing.end - 1)}».`, "info");
    }
    prefillSilently("");
    void say(text).then((sent) => {
      if (!sent && input.value === "") prefillSilently(text); // What was written is not lost
    });
  });
  input.addEventListener("input", updateComposer);
  input.addEventListener("keydown", (e) => {
    // Tab jumps between the "<…>" gaps of a sentence from the palette
    const gap = e.key === "Tab" && !e.shiftKey ? nextPlaceholder(input.value, input.selectionEnd ?? 0) : null;
    if (!gap) return;
    e.preventDefault();
    input.setSelectionRange(gap.start, gap.end);
  });
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      palette.toggle();
    } else if (e.key === "Escape" && !e.defaultPrevented) {
      if (confirm.cancel()) return;
      if (!byId("btnStop").hidden) stop();
      else if (document.activeElement === input) prefillSilently("");
    }
  });
  byId("btnPalette").addEventListener("click", palette.open);
  byId("btnStop").addEventListener("click", stop);
  byId("btnMic").addEventListener("click", toggleListening);
  byId("btnMode").addEventListener("click", () => void toggleMode());
  byId("btnActivity").addEventListener("click", () => togglePanel("activity"));
  byId("btnSettings").addEventListener("click", () => togglePanel("settings"));
  byId("btnMin").addEventListener("click", () => api.minimize());
  byId("btnHide").addEventListener("click", () => api.hide());
  for (const [i, name] of TABS.entries()) {
    const tab = byId(`tab-${name}`);
    tab.addEventListener("click", () => showPanel(name));
    tab.addEventListener("keydown", (e) => {
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: TABS.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      const next = TABS[(to + TABS.length) % TABS.length];
      showPanel(next);
      byId(`tab-${next}`).focus();
    });
  }
  systemLight.addEventListener("change", applyPrefs);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) endVoiceTest();
  });
}

// ── Start ────────────────────────────────────────────────────────────────────
async function start() {
  const info = (await api.getAppInfo().catch(() => null)) ?? {};
  document.documentElement.classList.toggle("demo", isDemo);
  byId("demoBadge").hidden = !isDemo;
  ui.prefs = { ...ui.prefs, pinned: info.pinned !== false, ...info.prefs };
  ui.shortcut = info.shortcut ?? null;
  profile.setUsers(info.users ?? []);
  applyPrefs();
  bind();
  chat.sync([]);
  ui.panel = info.panel ?? store.get("panel") ?? "chat";
  applyMode(info.mode ?? "compact");
  renderState();
  showHint();
  api.onEvent(handle);
  api.ready();
  if (ui.shortcut?.enabled && !ui.shortcut.works) notice(`Otro programa ya usa ${ui.shortcut.label}. Puedes apagarlo en Ajustes.`);
  const stage = await avatar.mount({ still: info.avatar, modulePath: info.avatarModule });
  if (isDemo) window.evDemo = { api, stage };
}

void start();
