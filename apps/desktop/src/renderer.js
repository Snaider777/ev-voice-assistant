"use strict";
// EV Desktop — lógica de la interfaz (renderer, sin acceso a Node).
// Habla con el proceso principal solo a través de `window.ev` (expuesto por preload.js).
// Si `window.ev` no existe (página abierta en un navegador normal) arranca un MODO DEMO que simula al motor.
// Todo el contenido dinámico se inserta con textContent / createElement (nunca innerHTML).
// Supera las 800 líneas a propósito: la lista de comandos (~100) y el modo demo (~170) viven aquí para
// mantener un único script 'self' bajo la CSP; si crece más, extraer el demo a src/demo.js.

(() => {
  // ── Constantes ─────────────────────────────────────────────────────────────
  const MODES = ["compact", "expanded"];
  const TABS = ["conversation", "music", "commands"];
  const STORAGE_KEYS = Object.freeze({ mode: "ev.ui.mode", tab: "ev.ui.tab" });
  const MAX_LOG_ENTRIES = 60;
  const MAX_COMMAND_CHARS = 2000;
  const HEARD_GRACE_MS = 1500;
  const PENDING_MATCH_WINDOW_MS = 20000;
  const ACTIVITY_VISIBLE_MS = 6000;
  const PROFILE_PENDING_MS = 4000;
  const SPOKEN_FALLBACK_AFTER_MS = 4000;
  const AUTO_SCROLL_THRESHOLD_PX = 48;
  const WAVE_DURATION_MS = 3300;
  const INITIAL_WAVE_DELAY_MS = 600;

  // Perfiles de ejemplo; en Electron se reemplazan por los de la configuración (getAppInfo).
  let USERS = [
    { id: "alex", name: "Alex", spoken: "Álex" },
    { id: "sam", name: "Sam", spoken: "Sam" },
  ];
  const STATE_LABELS = Object.freeze({
    idle: "En espera · Di “Oye EV”",
    listening: "Escuchando…",
    processing: "Pensando…",
    executing: "Ejecutando…",
    speaking: "Hablando…",
    paused: "En pausa · Di “Oye EV”",
  });
  const BUSY_STATES = new Set(["processing", "executing"]);
  // El texto pensado para la voz usa la pronunciación (spokenName, "Ivi"); en pantalla se muestra la ortografía real.
  function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  function displayFixes() {
    const fixes = USERS.filter((u) => u.spoken && u.spoken !== u.name).map((u) => [new RegExp(`(^|[^\\p{L}])${escapeRegExp(u.spoken)}(?![\\p{L}])`, "gu"), `$1${u.name}`]);
    fixes.push([/\bIvi\b/g, "EV"]);
    return fixes;
  }
  const URL_SOURCE = "https?:\\/\\/[^\\s<>\"'«»]+";
  const PLACEHOLDER_SOURCE = "<[^<>]+>";

  const COMMAND_GROUPS = Object.freeze([
    {
      title: "General",
      items: [
        { text: "Oye EV", note: "activar" },
        { text: "Soy <tu nombre>" },
        { text: "¿Qué perfil está activo?" },
        { text: "Ponte en pausa / Descansa" },
        { text: "Despierta / Oye EV" },
        { text: "Para / Silencio", note: "interrumpir la voz" },
        { text: "Hasta luego, EV", note: "cerrar" },
        { text: "¿Qué hora es?" },
        { text: "¿Qué día es hoy?" },
      ],
    },
    {
      title: "Música (Spotify por defecto)",
      items: [
        { text: "Pon mi playlist" },
        { text: "Pon mi playlist en aleatorio" },
        { text: "Pon mi playlist en orden" },
        { text: "Pon <canción>" },
        { text: "Pon <canción> en Spotify" },
        { text: "Pon <canción> en YouTube" },
        { text: "Pausa la música" },
        { text: "Reanuda la música" },
        { text: "Siguiente canción" },
        { text: "Canción anterior" },
        { text: "Activa el aleatorio / Quita el aleatorio" },
        { text: "¿Qué está sonando?" },
        { text: "Abre YouTube" },
        { text: "Pon el primero", note: "recomendados de YouTube" },
      ],
    },
    {
      title: "IA en Brave",
      items: [
        { text: "Abre Gemini" },
        { text: "Abre ChatGPT" },
        { text: "Escribe en ChatGPT: <texto>" },
        { text: "Escribe en Gemini: <texto>" },
        { text: "Envíalo" },
        { text: "Borra las últimas <n> palabras" },
        { text: "Muéstrame el prompt" },
        { text: "Léeme el último mensaje" },
        { text: "Nuevo chat en Gemini / ChatGPT" },
        { text: "Busca la conversación sobre <tema> en ChatGPT" },
      ],
    },
    {
      title: "Archivos",
      items: [
        { text: "Busca el archivo <nombre>" },
        { text: "Busca el PDF <nombre> en Descargas" },
        { text: "Ábrelo / Abre el segundo" },
        { text: "Muéstralo en el explorador" },
        { text: "Abre la carpeta Descargas" },
        { text: "¿Qué archivos hay en Documentos?" },
        { text: "Copia <archivo> a <carpeta>" },
        { text: "Elimina <archivo>", note: "pide confirmación" },
      ],
    },
    {
      title: "Web",
      items: [
        { text: "Busca información sobre <tema>" },
        { text: "Busca <tema> en Google" },
        { text: "Abre GitHub" },
        { text: "Entra a https://…" },
      ],
    },
    {
      title: "Sistema",
      items: [
        { text: "Sube el volumen al 60%" },
        { text: "Baja el volumen al 30%" },
        { text: "Abre Visual Studio Code" },
        { text: "Abre el bloc de notas" },
      ],
    },
    {
      title: "Memoria",
      items: [
        { text: "Recuerda que <dato>" },
        { text: "Recuerda esto para los dos: <dato>" },
        { text: "¿Qué recuerdas de mí?" },
        { text: "Olvida eso" },
        { text: "Borra toda mi memoria" },
      ],
    },
    {
      title: "Desarrollo",
      items: [
        { text: "Estado de git" },
        { text: "¿Qué ramas hay?" },
        { text: "Abre <proyecto> en Antigravity" },
        { text: "¿Qué respondió Antigravity?" },
      ],
    },
  ]);

  // ── Utilidades ─────────────────────────────────────────────────────────────
  const timeFormat = new Intl.DateTimeFormat("es", { hour: "2-digit", minute: "2-digit" });
  const byId = (id) => document.getElementById(id);
  const isNonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;
  const formatTime = (date) => timeFormat.format(date);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function normalize(text) {
    return String(text)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[¿?¡!.,;:"“”«»]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function storageGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null; // Almacenamiento bloqueado: se usan los valores por defecto.
    }
  }

  function storageSet(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      /* Almacenamiento bloqueado: solo se pierde la preferencia recordada. */
    }
  }

  function displayName(userId) {
    if (!userId) return null;
    const known = USERS.find((u) => u.id === userId);
    return known ? known.name : userId.charAt(0).toUpperCase() + userId.slice(1);
  }

  function fixSpokenForDisplay(text) {
    return displayFixes().reduce((acc, [pattern, replacement]) => acc.replace(pattern, replacement), text);
  }

  /** Añade `text` a `parent` como nodos de texto; los fragmentos que casan con `source` van en <span class>. */
  function appendHighlighted(parent, text, source, className, trimMatch = (s) => s) {
    let last = 0;
    for (const match of text.matchAll(new RegExp(source, "g"))) {
      const fragment = trimMatch(match[0]);
      if (!fragment) continue;
      if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
      parent.append(el("span", className, fragment));
      last = match.index + fragment.length;
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
  }

  /** Las URLs se resaltan como texto: nunca son enlaces navegables dentro de la ventana. */
  function appendWithUrls(parent, text) {
    appendHighlighted(parent, text, URL_SOURCE, "url", (url) => url.replace(/[.,;:!?)\]]+$/, ""));
  }

  // ── Referencias al DOM ─────────────────────────────────────────────────────
  const dom = {
    root: document.documentElement,
    app: byId("app"),
    demoBadge: byId("demoBadge"),
    userOptions: [...document.querySelectorAll(".user-option")],
    btnMic: byId("btnMic"),
    btnMode: byId("btnMode"),
    btnPin: byId("btnPin"),
    btnMin: byId("btnMin"),
    btnHide: byId("btnHide"),
    avatarBtn: byId("avatarBtn"),
    waveHand: byId("waveHand"),
    statusText: byId("statusText"),
    profileChip: byId("profileChip"),
    activity: byId("activity"),
    activityText: byId("activityText"),
    replyTool: byId("replyTool"),
    replyTime: byId("replyTime"),
    replyHeard: byId("replyHeard"),
    replyBody: byId("replyBody"),
    chips: byId("chips"),
    tabs: [...document.querySelectorAll(".tab")],
    panels: [...document.querySelectorAll(".panel")],
    logScroll: byId("logScroll"),
    logEmpty: byId("logEmpty"),
    logList: byId("logList"),
    typing: byId("typing"),
    jumpBtn: byId("jumpBtn"),
    npCard: byId("npCard"),
    npPlatform: byId("npPlatform"),
    npStateText: byId("npStateText"),
    npTitle: byId("npTitle"),
    npArtist: byId("npArtist"),
    btnPlayPause: byId("btnPlayPause"),
    btnShuffle: byId("btnShuffle"),
    shuffleState: byId("shuffleState"),
    cmdSearch: byId("cmdSearch"),
    cmdList: byId("cmdList"),
    cmdEmpty: byId("cmdEmpty"),
    input: byId("cmdInput"),
    btnSend: byId("btnSend"),
  };

  // ── Estado de la interfaz ──────────────────────────────────────────────────
  const ui = {
    mode: "compact",
    tab: "conversation",
    state: "idle",
    isListening: true,
    activeUserId: null,
    pinned: true,
    nowPlaying: null,
    log: [], // [{ id, node }]
    pendingSends: [], // [{ text, norm, sentAt, entryId, timer }]
    lastResponseAt: 0,
    lastSpoken: "",
    activityTimer: null,
    waveTimer: null,
    profilePending: null, // { userId, button, timer }
    seq: 0,
  };

  const isDemo = !window.ev;
  const api = isDemo ? createDemoApi() : window.ev;

  // ── Modo de ventana y pestañas ─────────────────────────────────────────────
  function applyMode(mode) {
    ui.mode = MODES.includes(mode) ? mode : "compact";
    const expanded = ui.mode === "expanded";
    dom.app.classList.toggle("mode-expanded", expanded);
    dom.app.classList.toggle("mode-compact", !expanded);
    const label = expanded ? "Modo compacto" : "Modo expandido";
    dom.btnMode.title = label;
    dom.btnMode.setAttribute("aria-label", label);
    dom.btnMode.setAttribute("aria-pressed", String(expanded));
    storageSet(STORAGE_KEYS.mode, ui.mode);
    if (expanded) {
      setTabDot(ui.tab, false);
      if (ui.tab === "conversation") scrollLogToBottom();
    }
  }

  async function requestMode(mode) {
    const target = MODES.includes(mode) ? mode : "compact";
    let applied = target;
    try {
      const result = await api.setMode(target);
      if (MODES.includes(result)) applied = result;
    } catch {
      showActivity("No se pudo cambiar el tamaño de la ventana", true);
    }
    applyMode(applied);
  }

  function setTabDot(tab, visible) {
    const button = dom.tabs.find((t) => t.dataset.tab === tab);
    const dot = button ? button.querySelector(".tab-dot") : null;
    if (dot) dot.hidden = !visible;
  }

  function selectTab(tab, { focus = false } = {}) {
    ui.tab = TABS.includes(tab) ? tab : "conversation";
    dom.tabs.forEach((button) => {
      const active = button.dataset.tab === ui.tab;
      button.setAttribute("aria-selected", String(active));
      button.tabIndex = active ? 0 : -1;
      if (active && focus) button.focus();
    });
    dom.panels.forEach((panel) => {
      panel.hidden = panel.dataset.panel !== ui.tab;
    });
    if (ui.mode === "expanded") setTabDot(ui.tab, false);
    if (ui.tab === "conversation") scrollLogToBottom();
    storageSet(STORAGE_KEYS.tab, ui.tab);
  }

  function onTabKeydown(event) {
    const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!offset) return;
    event.preventDefault();
    const index = TABS.indexOf(ui.tab);
    selectTab(TABS[(index + offset + TABS.length) % TABS.length], { focus: true });
  }

  // ── Estado del motor, perfil y avatar ──────────────────────────────────────
  const isPaused = () => ui.state === "paused" || !ui.isListening;

  function showWave() {
    clearTimeout(ui.waveTimer);
    dom.waveHand.classList.remove("is-active");
    void dom.waveHand.offsetWidth; // fuerza reflow para reiniciar la animación
    dom.waveHand.classList.add("is-active");
    ui.waveTimer = setTimeout(() => dom.waveHand.classList.remove("is-active"), WAVE_DURATION_MS);
  }

  function updateMicButton() {
    const paused = isPaused();
    const label = paused ? "Reanudar escucha" : "Pausar escucha";
    dom.btnMic.classList.toggle("is-muted", paused);
    dom.btnMic.title = label;
    dom.btnMic.setAttribute("aria-label", label);
    dom.btnMic.setAttribute("aria-pressed", String(paused));
  }

  function applyStatus(evt) {
    const state = Object.prototype.hasOwnProperty.call(STATE_LABELS, evt.state) ? evt.state : "idle";
    const previous = ui.state;
    ui.state = state;
    ui.isListening = evt.isListening !== false;
    Object.keys(STATE_LABELS).forEach((name) => dom.app.classList.toggle(`state-${name}`, name === state));
    dom.statusText.textContent = STATE_LABELS[state];
    if (previous === "paused" && state !== "paused") showWave();
    if ("activeUserId" in evt) applyActiveUser(evt.activeUserId);
    updateMicButton();

    const stick = isLogNearBottom();
    dom.typing.hidden = !BUSY_STATES.has(state) || ui.log.length === 0;
    if (stick) scrollLogToBottom();

    // Respaldo: si el motor solo envía el texto hablado (p. ej. la despedida), mostrarlo en la tarjeta.
    const spoken = isNonEmptyString(evt.spokenText) ? evt.spokenText.trim() : "";
    if (spoken && spoken !== ui.lastSpoken && Date.now() - ui.lastResponseAt > SPOKEN_FALLBACK_AFTER_MS) {
      showReply(fixSpokenForDisplay(spoken), null);
    }
    ui.lastSpoken = spoken;
  }

  function clearProfilePending() {
    if (!ui.profilePending) return;
    clearTimeout(ui.profilePending.timer);
    ui.profilePending.button.classList.remove("is-pending");
    ui.profilePending = null;
  }

  function applyActiveUser(userId) {
    ui.activeUserId = isNonEmptyString(userId) ? userId : null;
    dom.userOptions.forEach((button) => {
      const active = button.dataset.user === ui.activeUserId;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    if (ui.profilePending && ui.profilePending.userId === ui.activeUserId) clearProfilePending();
    const name = displayName(ui.activeUserId);
    dom.profileChip.textContent = name || "Sin perfil";
    dom.profileChip.classList.toggle("is-empty", !name);
    dom.profileChip.title = name ? `Perfil activo: ${name}` : "Ningún perfil activo";
  }

  async function requestUser(button) {
    const user = USERS.find((u) => u.id === button.dataset.user);
    if (!user) return;
    clearProfilePending();
    if (ui.activeUserId !== user.id) {
      button.classList.add("is-pending");
      ui.profilePending = { userId: user.id, button, timer: setTimeout(clearProfilePending, PROFILE_PENDING_MS) };
    }
    const sent = await sendCommand(`soy ${user.name}`);
    if (!sent) clearProfilePending();
  }

  // ── Actividad y tarjeta de respuesta ───────────────────────────────────────
  function showActivity(text, isError = false) {
    clearTimeout(ui.activityTimer);
    dom.activityText.textContent = text;
    dom.activity.title = text;
    dom.activity.classList.toggle("is-error", isError);
    dom.activity.classList.add("is-visible");
    ui.activityTimer = setTimeout(() => dom.activity.classList.remove("is-visible"), ACTIVITY_VISIBLE_MS);
  }

  function showReply(text, usedTool) {
    dom.replyBody.replaceChildren();
    appendWithUrls(dom.replyBody, text);
    dom.replyBody.scrollTop = 0;
    dom.replyTool.hidden = !usedTool;
    dom.replyTool.textContent = usedTool || "";
    dom.replyTool.title = usedTool ? `Herramienta: ${usedTool}` : "";
    dom.replyTime.textContent = formatTime(new Date());
  }

  function showLastHeard(text, userId) {
    dom.replyHeard.hidden = false;
    dom.replyHeard.textContent = `${displayName(userId) || "Tú"}: ${text}`;
    dom.replyHeard.title = text;
  }

  // ── Conversación ───────────────────────────────────────────────────────────
  function isLogNearBottom() {
    const s = dom.logScroll;
    return s.scrollHeight - s.scrollTop - s.clientHeight <= AUTO_SCROLL_THRESHOLD_PX;
  }

  function scrollLogToBottom() {
    dom.logScroll.scrollTop = dom.logScroll.scrollHeight;
    dom.jumpBtn.hidden = true;
  }

  function renderLogEntry(entry) {
    const isEv = entry.kind === "ev";
    const node = el("div", `msg ${isEv ? "msg-ev" : "msg-user"}`);
    const meta = el("div", "msg-meta");
    meta.append(el("span", "msg-who", isEv ? "EV" : displayName(entry.userId) || "Tú"));
    if (entry.usedTool) meta.append(el("span", "tool-tag", entry.usedTool));
    meta.append(el("span", "msg-time", formatTime(entry.at)), el("span", "msg-flag"));
    const bubble = el("div", "msg-bubble");
    appendWithUrls(bubble, entry.text);
    node.append(meta, bubble);
    return node;
  }

  function addLogEntry({ kind, text, userId = null, usedTool = null }) {
    const entry = { id: ++ui.seq, kind, text, userId, usedTool, at: new Date() };
    const stick = kind === "user" || isLogNearBottom();
    const node = renderLogEntry(entry);
    dom.logList.append(node);
    const kept = [...ui.log, { id: entry.id, node }];
    const overflow = Math.max(0, kept.length - MAX_LOG_ENTRIES);
    kept.slice(0, overflow).forEach((item) => item.node.remove());
    ui.log = kept.slice(overflow);
    dom.logEmpty.hidden = ui.log.length > 0;
    if (stick) scrollLogToBottom();
    else dom.jumpBtn.hidden = false;
    if (!(ui.mode === "expanded" && ui.tab === "conversation")) setTabDot("conversation", true);
    return entry.id;
  }

  /** flag: "pending" | "failed" | null (confirmada). */
  function setEntryFlag(entryId, flag) {
    const item = ui.log.find((e) => e.id === entryId);
    if (!item) return;
    item.node.classList.toggle("is-pending", flag === "pending");
    item.node.classList.toggle("is-failed", flag === "failed");
    const label = flag === "pending" ? "· enviado" : flag === "failed" ? "· no enviado" : "";
    item.node.querySelector(".msg-flag").textContent = label;
  }

  // Burbujas provisionales: el texto enviado aparece como "pending" solo si el motor no
  // confirma con un paquete `heard` en HEARD_GRACE_MS (evita duplicados).
  function prunePendingSends(now) {
    return ui.pendingSends.filter((p) => p.timer !== null || now - p.sentAt < PENDING_MATCH_WINDOW_MS);
  }

  function registerPendingSend(text) {
    const pending = { text, norm: normalize(text), sentAt: Date.now(), entryId: null, timer: null };
    pending.timer = setTimeout(() => {
      pending.timer = null;
      pending.entryId = addLogEntry({ kind: "user", text, userId: ui.activeUserId });
      setEntryFlag(pending.entryId, "pending");
    }, HEARD_GRACE_MS);
    ui.pendingSends = [...prunePendingSends(Date.now()), pending];
    return pending;
  }

  function resolvePendingSend(pending, flag) {
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending.timer = null;
    if (pending.entryId !== null) setEntryFlag(pending.entryId, flag);
    ui.pendingSends = ui.pendingSends.filter((p) => p !== pending);
  }

  function onHeard(evt) {
    ui.pendingSends = prunePendingSends(Date.now());
    const norm = normalize(evt.text);
    const match =
      ui.pendingSends.find((p) => p.norm === norm) || ui.pendingSends.find((p) => p.timer !== null);
    showLastHeard(evt.text, evt.userId);
    if (match) {
      const alreadyShown = match.entryId !== null;
      resolvePendingSend(match, null);
      if (alreadyShown) return; // La burbuja provisional queda confirmada; no se duplica.
    }
    addLogEntry({ kind: "user", text: evt.text, userId: evt.userId });
  }

  function onResponse(evt) {
    ui.lastResponseAt = Date.now();
    const usedTool = isNonEmptyString(evt.usedTool) ? evt.usedTool : null;
    addLogEntry({ kind: "ev", text: evt.text, userId: evt.userId || null, usedTool });
    showReply(evt.text, usedTool);
    dom.typing.hidden = true;
  }

  // ── Envío de comandos ──────────────────────────────────────────────────────
  async function sendCommand(rawText) {
    const text = typeof rawText === "string" ? rawText.trim() : "";
    if (!text) return false;
    if (text.length > MAX_COMMAND_CHARS) {
      showActivity(`El comando supera ${MAX_COMMAND_CHARS} caracteres.`, true);
      return false;
    }
    const pending = registerPendingSend(text);
    showLastHeard(text, ui.activeUserId);
    let result = null;
    try {
      result = await api.sendText(text);
    } catch {
      result = null;
    }
    if (result && result.ok === true) return true;
    resolvePendingSend(pending, "failed");
    const message = result && isNonEmptyString(result.error) ? result.error : "No se pudo enviar el comando a EV";
    showActivity(message, true);
    return false;
  }

  function updateSendButton() {
    dom.btnSend.disabled = dom.input.value.trim().length === 0;
  }

  async function submitInput() {
    const text = dom.input.value.trim();
    if (!text) return;
    dom.input.value = "";
    updateSendButton();
    const sent = await sendCommand(text);
    if (!sent && dom.input.value === "") {
      dom.input.value = text; // No perder lo escrito si el envío falla.
      updateSendButton();
    }
  }

  function selectPlaceholder(from) {
    const pattern = new RegExp(PLACEHOLDER_SOURCE, "g");
    pattern.lastIndex = from;
    const match = pattern.exec(dom.input.value);
    if (!match) return false;
    dom.input.setSelectionRange(match.index, match.index + match[0].length);
    return true;
  }

  function prefillInput(text) {
    dom.input.value = text.slice(0, MAX_COMMAND_CHARS);
    updateSendButton();
    dom.input.focus();
    if (!selectPlaceholder(0)) dom.input.setSelectionRange(dom.input.value.length, dom.input.value.length);
  }

  function onInputKeydown(event) {
    if (event.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      submitInput();
    } else if (event.key === "Escape") {
      event.preventDefault();
      dom.input.value = "";
      updateSendButton();
    } else if (event.key === "Tab" && !event.shiftKey && new RegExp(PLACEHOLDER_SOURCE).test(dom.input.value)) {
      event.preventDefault(); // Tab salta al siguiente campo <…> del comando.
      if (!selectPlaceholder(dom.input.selectionEnd || 0)) selectPlaceholder(0);
    }
  }

  // ── Música ─────────────────────────────────────────────────────────────────
  function setNowPlaying(evt) {
    const previousTitle = ui.nowPlaying ? ui.nowPlaying.title : null;
    ui.nowPlaying = {
      platform: evt.platform === "youtube" ? "youtube" : "spotify",
      title: evt.title.trim(),
      artist: isNonEmptyString(evt.artist) ? evt.artist.trim() : null,
      isPlaying: evt.isPlaying === true,
      shuffle: evt.shuffle === "on" || evt.shuffle === "off" ? evt.shuffle : null,
    };
    renderNowPlaying();
    const musicVisible = ui.mode === "expanded" && ui.tab === "music";
    if (ui.nowPlaying.title !== previousTitle && !musicVisible) setTabDot("music", true);
  }

  function renderNowPlaying() {
    const np = ui.nowPlaying;
    const platform = np ? np.platform : "none";
    dom.npCard.dataset.platform = platform;
    dom.npCard.classList.toggle("is-playing", Boolean(np && np.isPlaying));
    dom.npPlatform.textContent = platform === "youtube" ? "YouTube" : platform === "spotify" ? "Spotify" : "Música";
    dom.npStateText.textContent = !np ? "Sin reproducción" : np.isPlaying ? "Reproduciendo" : "En pausa";
    dom.npTitle.textContent = np ? np.title : "No hay nada sonando";
    dom.npTitle.title = np ? np.title : "";
    dom.npArtist.textContent = np ? np.artist || "Artista desconocido" : "Pide “pon mi playlist” o “pon <canción>”.";

    const playLabel = np && np.isPlaying ? "Pausar la música" : "Reanudar la música";
    dom.btnPlayPause.title = playLabel;
    dom.btnPlayPause.setAttribute("aria-label", playLabel);

    const shuffle = np ? np.shuffle : null;
    dom.btnShuffle.setAttribute("aria-checked", String(shuffle === "on"));
    dom.btnShuffle.title = shuffle === "on" ? "Quitar el aleatorio" : "Activar el aleatorio";
    dom.shuffleState.textContent = shuffle === "on" ? "Activado" : shuffle === "off" ? "Desactivado" : "Desconocido";
  }

  // ── Comandos ───────────────────────────────────────────────────────────────
  function commandTemplate(text) {
    // "Para / Silencio" → "Para"; "Entra a https://…" → "Entra a https://"
    return text.split(" / ")[0].replace(/…$/, "");
  }

  function renderCommands() {
    const fragment = document.createDocumentFragment();
    COMMAND_GROUPS.forEach((group) => {
      const section = el("section", "cmd-group");
      section.append(el("h3", "cmd-group-title", group.title));
      group.items.forEach((item) => {
        const button = el("button", "cmd-item");
        button.type = "button";
        button.title = "Escribir este comando";
        const label = el("span", "cmd-text");
        appendHighlighted(label, item.text, PLACEHOLDER_SOURCE, "ph");
        button.append(label);
        if (item.note) button.append(el("span", "cmd-note", item.note));
        button.dataset.search = normalize(`${group.title} ${item.text} ${item.note || ""}`);
        button.addEventListener("click", () => prefillInput(commandTemplate(item.text)));
        section.append(button);
      });
      fragment.append(section);
    });
    dom.cmdList.replaceChildren(fragment);
  }

  function filterCommands(query) {
    const needle = normalize(query);
    let visible = 0;
    dom.cmdList.querySelectorAll(".cmd-group").forEach((section) => {
      let inGroup = 0;
      section.querySelectorAll(".cmd-item").forEach((button) => {
        const match = !needle || button.dataset.search.includes(needle);
        button.hidden = !match;
        if (match) inGroup += 1;
      });
      section.hidden = inGroup === 0;
      visible += inGroup;
    });
    dom.cmdEmpty.hidden = visible > 0;
  }

  // ── Fijar siempre visible ──────────────────────────────────────────────────
  function renderPin() {
    const label = ui.pinned ? "Dejar de fijar siempre visible" : "Fijar siempre visible";
    dom.btnPin.classList.toggle("is-on", ui.pinned);
    dom.btnPin.setAttribute("aria-pressed", String(ui.pinned));
    dom.btnPin.title = label;
    dom.btnPin.setAttribute("aria-label", label);
  }

  async function loadPin() {
    try {
      ui.pinned = (await api.getAlwaysOnTop()) !== false;
    } catch {
      ui.pinned = true; // Valor por defecto de la ventana.
    }
    renderPin();
  }

  async function togglePin() {
    try {
      ui.pinned = (await api.toggleAlwaysOnTop()) === true;
    } catch {
      showActivity("No se pudo cambiar el modo siempre visible", true);
    }
    renderPin();
  }

  // ── Eventos del motor ──────────────────────────────────────────────────────
  function handleEngineEvent(evt) {
    if (!evt || typeof evt !== "object") return;
    switch (evt.type) {
      case "status":
        applyStatus(evt);
        break;
      case "heard":
        if (isNonEmptyString(evt.text)) onHeard(evt);
        break;
      case "response":
        if (isNonEmptyString(evt.text)) onResponse(evt);
        break;
      case "nowPlaying":
        if (isNonEmptyString(evt.title)) setNowPlaying(evt);
        break;
      case "activity":
        if (isNonEmptyString(evt.text)) showActivity(evt.text.trim(), evt.level === "error");
        break;
      case "mode":
        if (MODES.includes(evt.mode)) applyMode(evt.mode);
        break;
      default:
        break;
    }
  }

  // ── Enlaces de eventos de la interfaz ──────────────────────────────────────
  function onActionClick(event) {
    const target = event.target instanceof Element ? event.target.closest("[data-command], [data-prefill]") : null;
    if (!target || !dom.app.contains(target)) return;
    if (target.dataset.prefill !== undefined) prefillInput(target.dataset.prefill);
    else sendCommand(target.dataset.command);
  }

  function onChipsWheel(event) {
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    dom.chips.scrollLeft += event.deltaY;
    event.preventDefault();
  }

  function bindEvents() {
    dom.app.addEventListener("click", onActionClick);
    dom.btnMic.addEventListener("click", () => sendCommand(isPaused() ? "oye EV" : "ponte en pausa"));
    dom.btnMode.addEventListener("click", () => requestMode(ui.mode === "expanded" ? "compact" : "expanded"));
    dom.btnPin.addEventListener("click", togglePin);
    dom.btnMin.addEventListener("click", () => api.minimize());
    dom.btnHide.addEventListener("click", () => api.hide());
    dom.avatarBtn.addEventListener("click", () => {
      showWave();
      sendCommand("hola");
    });
    dom.btnPlayPause.addEventListener("click", () =>
      sendCommand(ui.nowPlaying && ui.nowPlaying.isPlaying ? "pausa la música" : "reanuda la música"),
    );
    dom.btnShuffle.addEventListener("click", () =>
      sendCommand(ui.nowPlaying && ui.nowPlaying.shuffle === "on" ? "quita el aleatorio" : "activa el aleatorio"),
    );
    dom.tabs.forEach((button) => {
      button.addEventListener("click", () => selectTab(button.dataset.tab));
      button.addEventListener("keydown", onTabKeydown);
    });
    dom.chips.addEventListener("wheel", onChipsWheel, { passive: false });
    dom.logScroll.addEventListener("scroll", () => {
      if (isLogNearBottom()) dom.jumpBtn.hidden = true;
    });
    dom.jumpBtn.addEventListener("click", scrollLogToBottom);
    dom.cmdSearch.addEventListener("input", () => filterCommands(dom.cmdSearch.value));
    dom.input.addEventListener("input", updateSendButton);
    dom.input.addEventListener("keydown", onInputKeydown);
    dom.btnSend.addEventListener("click", submitInput);
  }

  // ── Modo demo (navegador sin Electron) ─────────────────────────────────────
  function createDemoApi() {
    const DEMO_TRACKS = [
      { title: "Luces de neón", artist: "Nova Pulse" },
      { title: "Ciudad de cristal", artist: "Los Satélites" },
      { title: "Medianoche en el valle", artist: "Aurora Sur" },
    ];
    const HEARD_DELAY_MS = 350;
    const BUSY_AFTER_COMMAND_MS = 8000;
    const SCRIPT_START_DELAY_MS = 1500;
    const listeners = new Set();
    const demo = { pinned: true, userId: USERS[0] ? USERS[0].id : null, userPaused: false, busyUntil: 0, track: 0, nowPlaying: null };

    const emit = (evt) => listeners.forEach((callback) => callback(evt));
    const later = (ms, fn) => setTimeout(fn, ms);
    const userName = () => displayName(demo.userId) || "";
    const emitStatus = (state) =>
      emit({ type: "status", state, isListening: state !== "paused", activeUserId: demo.userId, spokenText: "" });
    const emitTrack = (changes) => {
      const base = demo.nowPlaying || { type: "nowPlaying", platform: "spotify", ...DEMO_TRACKS[0], isPlaying: true, shuffle: "on" };
      demo.nowPlaying = { ...base, ...changes };
      emit(demo.nowPlaying);
    };
    const trackAt = (index) => {
      demo.track = (index + DEMO_TRACKS.length) % DEMO_TRACKS.length;
      return { ...DEMO_TRACKS[demo.track], isPlaying: true };
    };

    function replyFor(text) {
      const n = normalize(text);
      const user = USERS.find((u) => n === `soy ${u.id}` || n === `cambia a ${u.id}`);
      if (user) return { text: `Entendido, ${user.name}. Cambié a tu perfil.`, apply: () => { demo.userId = user.id; } };
      if (n.startsWith("ponte en pausa") || n === "descansa") {
        return { text: "De acuerdo, me pongo en pausa. Di “Oye EV” cuando me necesites.", apply: () => { demo.userPaused = true; } };
      }
      if (n === "oye ev" || n === "despierta" || n === "hola") {
        return { text: `Hola, ${userName()}. ¿Qué hacemos?`, apply: () => { demo.userPaused = false; } };
      }
      const music = {
        "pausa la musica": ["Listo, pausé la música.", () => emitTrack({ isPlaying: false })],
        "reanuda la musica": ["Reanudando la música.", () => emitTrack({ isPlaying: true })],
        "siguiente cancion": ["Siguiente canción.", () => emitTrack(trackAt(demo.track + 1))],
        "cancion anterior": ["Volviendo a la canción anterior.", () => emitTrack(trackAt(demo.track - 1))],
        "activa el aleatorio": ["Aleatorio activado.", () => emitTrack({ shuffle: "on" })],
        "quita el aleatorio": ["Aleatorio desactivado.", () => emitTrack({ shuffle: "off" })],
      }[n];
      if (music) return { text: music[0], apply: music[1], tool: "music" };
      if (n.includes("playlist")) {
        const ordered = n.includes("orden");
        return {
          activity: "Abriendo Spotify en Brave…",
          tool: "music",
          text: `Listo, ${userName()}. Tu playlist suena ${ordered ? "en orden" : "en aleatorio"} en Spotify.`,
          apply: () => emitTrack({ ...trackAt(0), platform: "spotify", shuffle: ordered ? "off" : "on" }),
        };
      }
      if (n.startsWith("abre ")) {
        const target = text.trim().slice(5);
        return { activity: `Abriendo ${target} en Brave…`, tool: "browser", text: `Listo, abrí ${target}.` };
      }
      return { text: `Modo demostración: recibí «${text}». Abre EV con Electron y el motor en marcha para ejecutarlo.` };
    }

    function simulate(text) {
      demo.busyUntil = Date.now() + BUSY_AFTER_COMMAND_MS;
      const reply = replyFor(text);
      const workMs = reply.activity ? 2000 : 900;
      later(HEARD_DELAY_MS, () => {
        emit({ type: "heard", text, userId: demo.userId });
        emitStatus(reply.activity ? "executing" : "processing");
        if (reply.activity) emit({ type: "activity", text: reply.activity });
      });
      later(HEARD_DELAY_MS + workMs, () => {
        if (reply.apply) reply.apply();
        emit({ type: "response", text: reply.text, userId: demo.userId, usedTool: reply.tool || null });
        emitStatus("speaking");
      });
      later(HEARD_DELAY_MS + workMs + 2400, () => emitStatus(demo.userPaused ? "paused" : "idle"));
    }

    const SCRIPT = [
      [2400, () => emitStatus("listening")],
      [1600, () => {
        emit({ type: "heard", text: "¿Qué hora es?", userId: demo.userId });
        emitStatus("processing");
      }],
      [3400, () => {
        emit({ type: "response", text: `Son las ${formatTime(new Date())}, ${userName()}.`, userId: demo.userId, usedTool: "get_time" });
        emitStatus("speaking");
      }],
      [3000, () => emitStatus("idle")],
      [2000, () => emitStatus("listening")],
      [1400, () => {
        emit({ type: "heard", text: "Abre Gemini", userId: demo.userId });
        emitStatus("executing");
        emit({ type: "activity", text: "Abriendo Gemini en Brave…" });
      }],
      [3200, () => {
        emit({ type: "response", text: "Listo, abrí Gemini en Brave. ¿Qué le escribo?", userId: demo.userId, usedTool: "browser" });
        emitStatus("speaking");
      }],
      [3000, () => emitStatus("idle")],
      [5000, () => emitStatus("paused")],
      [4000, () => emitStatus("idle")],
    ];

    function runScript(step) {
      if (demo.userPaused || Date.now() < demo.busyUntil) {
        later(1000, () => runScript(step));
        return;
      }
      const [delay, action] = SCRIPT[step % SCRIPT.length];
      action();
      later(delay, () => runScript(step + 1));
    }

    function seed() {
      emitStatus("idle");
      emit({ type: "heard", text: "pon mi playlist en aleatorio", userId: demo.userId });
      emit({ type: "activity", text: "Abriendo Spotify en Brave…" });
      emit({ type: "response", text: `Listo, ${userName()}. Tu playlist suena en aleatorio en Spotify.`, userId: demo.userId, usedTool: "music" });
      emitTrack({});
      emit({ type: "heard", text: "busca información sobre Node.js", userId: demo.userId });
      emit({
        type: "response",
        text: "Según la documentación oficial, la versión LTS es la recomendada para la mayoría de proyectos.\nFuente: https://nodejs.org/es",
        userId: demo.userId,
        usedTool: "web_search",
      });
    }

    return {
      onEvent(callback) {
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
      async sendText(text) {
        later(0, () => simulate(text));
        return { ok: true };
      },
      async setMode(mode) {
        return mode === "expanded" ? "expanded" : "compact";
      },
      async toggleAlwaysOnTop() {
        demo.pinned = !demo.pinned;
        return demo.pinned;
      },
      async getAlwaysOnTop() {
        return demo.pinned;
      },
      minimize() {
        emit({ type: "activity", text: "Demo: aquí la ventana se minimizaría." });
      },
      hide() {
        emit({ type: "activity", text: "Demo: aquí la ventana se ocultaría en la bandeja." });
      },
      startDemo() {
        seed();
        later(SCRIPT_START_DELAY_MS, () => runScript(0));
      },
    };
  }

  // ── Arranque ───────────────────────────────────────────────────────────────
  /** Crea un botón por perfil configurado en el selector de la barra de título. */
  function renderUserOptions() {
    const group = document.querySelector(".user-switch");
    if (!group) return;
    const buttons = USERS.map((user) => {
      const button = el("button", "user-option", user.name);
      button.type = "button";
      button.dataset.user = user.id;
      button.setAttribute("aria-pressed", "false");
      button.title = `Cambiar al perfil de ${user.name}`;
      button.addEventListener("click", () => requestUser(button));
      return button;
    });
    group.replaceChildren(...buttons);
    dom.userOptions = buttons;
  }

  /** En Electron, pide al proceso principal los perfiles configurados y el avatar. */
  async function loadAppInfo() {
    if (isDemo || typeof api.getAppInfo !== "function") return;
    try {
      const info = await api.getAppInfo();
      if (info && Array.isArray(info.users) && info.users.length > 0) {
        USERS = info.users
          .filter((u) => u && typeof u.id === "string" && typeof u.name === "string")
          .map((u) => ({ id: u.id, name: u.name, spoken: typeof u.spoken === "string" ? u.spoken : u.name }));
        renderUserOptions();
        applyActiveUser(ui.activeUserId);
      }
      if (info && typeof info.avatar === "string" && /^assets\/(?:local\/)?avatar_clean\.png$/.test(info.avatar)) {
        const img = document.querySelector(".avatar-img");
        if (img) img.src = info.avatar;
      }
    } catch {
      /* Sin información: quedan los perfiles de ejemplo. */
    }
  }

  function init() {
    renderUserOptions();
    if (isDemo) {
      dom.root.classList.add("demo");
      dom.demoBadge.hidden = false;
    }
    renderCommands();
    bindEvents();
    applyStatus({ state: "idle", isListening: true, activeUserId: null });
    renderNowPlaying();
    const storedMode = storageGet(STORAGE_KEYS.mode);
    applyMode(MODES.includes(storedMode) ? storedMode : "compact");
    selectTab(storageGet(STORAGE_KEYS.tab));
    api.onEvent(handleEngineEvent);
    requestMode(ui.mode);
    loadPin();
    updateSendButton();
    setTimeout(showWave, INITIAL_WAVE_DELAY_MS);
    loadAppInfo();
    if (isDemo) api.startDemo();
  }

  init();
})();
