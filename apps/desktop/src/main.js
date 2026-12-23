"use strict";
// EV desktop — main process: window, tray, global shortcut and the validated channel between the page and the engine.
// Packets, the UDP link, the ev:// scheme and the remembered window live in src/main/.

const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen, session, shell, clipboard, globalShortcut, protocol } = require("electron");
const path = require("path");
const fs = require("fs");
const dgram = require("dgram");
const { EngineLink, parseSession } = require("./main/engineLink");
const { ORIGIN, registerScheme, handleScheme, isAppUrl } = require("./main/protocol");
const { USER_ID_PATTERN, parseAction, remember, safeExternalUrl } = require("./main/packets");
const { isListening, listeningItem, profileItems } = require("./main/tray");
const { MIN_EXPANDED, SIZES, anchor, loadState, saveState, fitBounds } = require("./main/windowState");

const APP_ROOT = path.join(__dirname, "..");
const REPO_ROOT = path.resolve(APP_ROOT, "../..");
const ASSETS_DIR = path.join(APP_ROOT, "assets");
const IPC_FILE = path.join(REPO_ROOT, "data", "runtime", "ipc.json");
const SHORTCUT = Object.freeze({ accelerator: "Control+Alt+E", label: "Ctrl + Alt + E" });
const BACKGROUND = Object.freeze({ dark: "#0d111c", light: "#f3f5fa" }); // --color-bg of tokens.css
const FALLBACK_USERS = Object.freeze([
  Object.freeze({ id: "alex", name: "Alex", spoken: "Álex" }),
  Object.freeze({ id: "sam", name: "Sam", spoken: "Sam" }),
]);
const MAX_PROFILES = 12;
const MAX_NAME_CHARS = 40;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_COPY_CHARS = 20_000;
const CLOSE_TIMEOUT_MS = 9000;
const FORBIDDEN = Object.freeze({ ok: false, error: "No pude hacerlo desde esta ventana." });

// ── Files ────────────────────────────────────────────────────────────────────
/** Small JSON file, or null when it is missing or not valid. */
function readJson(file) {
  try {
    if (fs.statSync(file).size > MAX_JSON_BYTES) return null;
    return JSON.parse(fs.readFileSync(file, "utf-8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

/** Profiles for the menus: config/local.json or the examples. Only id and names leave this function. */
function loadKnownUsers() {
  const local = readJson(path.join(REPO_ROOT, "config", "local.json"));
  const base = readJson(path.join(REPO_ROOT, "config", "default.json"));
  const list = [local, base].map((c) => c?.profiles).find(Array.isArray) ?? [];
  const name = (value, fallback) => (typeof value === "string" && value.trim() ? value.trim().slice(0, MAX_NAME_CHARS) : fallback);
  const users = list
    .slice(0, MAX_PROFILES)
    .filter((p) => typeof p?.id === "string" && USER_ID_PATTERN.test(p.id))
    .map((p) => ({ id: p.id.toLowerCase(), name: name(p.displayName, p.id), spoken: name(p.spokenName, name(p.displayName, p.id)) }));
  return users.length > 0 ? users : [...FALLBACK_USERS];
}

const KNOWN_USERS = loadKnownUsers();
const hasAsset = (file) => fs.existsSync(path.join(ASSETS_DIR, file));
/** Personal files live in assets/local, which git ignores. */
const firstAsset = (...files) => files.find(hasAsset) ?? files[files.length - 1];

// ── State ────────────────────────────────────────────────────────────────────
const stateFile = () => path.join(app.getPath("userData"), "window.json");
let saved = null; // Loaded when the app is ready
let win = null;
let tray = null;
let isQuitting = false;
let shortcutWorks = false;
let latest = {}; // See remember()

const send = (event) => {
  if (win && !win.isDestroyed()) win.webContents.send("ev:event", event);
};

const link = new EngineLink({
  dgram,
  readSession: () => parseSession(readJson(IPC_FILE)),
  onConnection: (state, reason) => {
    if (state !== "online") latest = {};
    updateTrayMenu();
    send({ type: "connection", state, reason });
  },
  onEvent: (event) => {
    const before = trayKey();
    latest = remember(latest, event);
    if (trayKey() !== before) updateTrayMenu();
    send(event);
    if (event.type === "status") keepOnTop();
  },
});

function replay() {
  send({ type: "mode", mode: saved.mode });
  send({ type: "connection", state: link.connection, reason: link.reason });
  if (latest.engine) send(latest.engine);
  if (latest.status) send({ ...latest.status, spokenText: "" });
  if (latest.nowPlaying) send(latest.nowPlaying);
  if (latest.confirmation?.pending && latest.confirmation.pending.expiresAt > Date.now()) send(latest.confirmation);
}

// ── Window ───────────────────────────────────────────────────────────────────
function keepOnTop() {
  if (saved.pinned && win && !win.isDestroyed()) win.setAlwaysOnTop(true, "screen-saver");
}

function rememberBounds() {
  if (!win || win.isDestroyed() || win.isMinimized()) return;
  const { x, y, width, height } = win.getBounds();
  saved = { ...saved, x, y, ...(saved.mode === "expanded" ? { expanded: { width, height } } : {}) };
}

function persist() {
  rememberBounds();
  saveState(stateFile(), saved);
}

/** The compact size is fixed; the expanded one can be resized and is remembered. */
function applyResizeRules() {
  const resizable = saved.mode === "expanded";
  win.setResizable(resizable);
  win.setMinimumSize(...(resizable ? [MIN_EXPANDED.width, MIN_EXPANDED.height] : [SIZES.compact.width, SIZES.compact.height]));
}

function applyMode(mode) {
  rememberBounds();
  saved = { ...saved, mode };
  if (win && !win.isDestroyed()) {
    const bounds = win.getBounds();
    win.setResizable(true); // Windows ignores setBounds limits on a fixed window
    win.setMinimumSize(1, 1);
    const area = screen.getDisplayMatching(bounds).workArea;
    win.setBounds(fitBounds(saved, anchor(bounds, saved, area), area));
    applyResizeRules();
  }
  persist();
  updateTrayMenu();
  send({ type: "mode", mode });
  return mode;
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  keepOnTop();
}

function toggleFromShortcut() {
  if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) return win.hide();
  showWindow();
  send({ type: "focusInput" });
}

function openPanel(panel) {
  if (saved.mode !== "expanded") applyMode("expanded");
  showWindow();
  send({ type: "openPanel", panel });
}

function createWindow() {
  const area = (saved.x === null ? screen.getPrimaryDisplay() : screen.getDisplayNearestPoint({ x: saved.x, y: saved.y ?? 0 })).workArea;
  const size = saved.mode === "expanded" ? saved.expanded : SIZES.compact;
  const start = saved.x === null ? { x: area.x + area.width - size.width - 24, y: area.y + area.height - size.height - 24 } : { x: saved.x, y: saved.y ?? area.y };
  win = new BrowserWindow({
    ...fitBounds(saved, start, area),
    title: "EV",
    icon: path.join(ASSETS_DIR, firstAsset("local/avatar3d.ico", "local/avatar.ico", "avatar.ico")),
    maximizable: false,
    fullscreenable: false,
    frame: false,
    backgroundColor: BACKGROUND[saved.theme],
    alwaysOnTop: saved.pinned,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
    },
  });
  applyResizeRules();
  win.loadURL(`${ORIGIN}/index.html`);
  win.once("ready-to-show", () => {
    win.show();
    keepOnTop();
  });
  win.on("close", (e) => {
    persist();
    if (!isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    win = null;
  });
  // Windows may lower the window when it loses the focus
  win.on("blur", () => {
    keepOnTop();
    if (saved.pinned && win && !win.isDestroyed()) win.moveTop();
  });
}

// ── Global shortcut ──────────────────────────────────────────────────────────
function applyShortcut(enabled) {
  globalShortcut.unregister(SHORTCUT.accelerator);
  shortcutWorks = enabled && globalShortcut.register(SHORTCUT.accelerator, toggleFromShortcut);
  return shortcutInfo();
}

const shortcutInfo = () => ({ label: SHORTCUT.label, enabled: saved.shortcut, works: shortcutWorks });

// ── IPC (page → main) ────────────────────────────────────────────────────────
function isTrusted(event) {
  return Boolean(win) && !win.isDestroyed() && event.sender === win.webContents && isAppUrl(event.senderFrame?.url);
}

/** Registers a request that only our own page can make. */
function handle(channel, fn, denied = FORBIDDEN) {
  ipcMain.handle(channel, (event, arg) => (isTrusted(event) ? fn(arg) : denied));
}

function registerIpc() {
  handle("ev:getAppInfo", () => ({
    users: KNOWN_USERS,
    avatar: `assets/${firstAsset("local/avatar_clean.png", "orb.png")}`,
    // import() resolves it from src/avatar/stage.js
    avatarModule: hasAsset("local/avatar3d.js") ? "../../assets/local/avatar3d.js" : null,
    mode: saved.mode,
    pinned: saved.pinned,
    theme: saved.theme,
    shortcut: shortcutInfo(),
  }), null);

  handle("ev:send", async (value) => {
    const action = parseAction(value);
    if (!action) return { ok: false, error: "No entendí esa orden. Escribe entre 1 y 2000 caracteres." };
    if (action.type !== "shutdown") return link.send(action);
    void shutdownEverything();
    return { ok: true };
  });

  handle("ev:setMode", (mode) => (mode === "compact" || mode === "expanded" ? applyMode(mode) : saved.mode), "compact");

  handle("ev:setPinned", (pinned) => {
    saved = { ...saved, pinned: pinned === true };
    win.setAlwaysOnTop(saved.pinned, "screen-saver");
    persist();
    return saved.pinned;
  }, false);

  handle("ev:setTheme", (theme) => {
    if (!BACKGROUND[theme]) return false;
    saved = { ...saved, theme };
    win.setBackgroundColor(BACKGROUND[theme]);
    persist();
    return true;
  }, false);

  handle("ev:setShortcut", (enabled) => {
    saved = { ...saved, shortcut: enabled === true };
    persist();
    return applyShortcut(saved.shortcut);
  }, null);

  handle("ev:openExternal", async (value) => {
    const url = safeExternalUrl(value);
    if (!url) return { ok: false, error: "No abrí ese enlace porque no es una dirección web segura." };
    try {
      await shell.openExternal(url);
      return { ok: true };
    } catch {
      return { ok: false, error: "No pude abrir el enlace en tu navegador." };
    }
  });

  handle("ev:copy", (text) => {
    if (typeof text !== "string" || !text || text.length > MAX_COPY_CHARS) return { ok: false, error: "No pude copiar ese texto." };
    clipboard.writeText(text);
    return { ok: true };
  });

  for (const [channel, run] of [
    ["ev:ready", replay],
    ["ev:minimize", () => win.minimize()],
    ["ev:hide", () => win.hide()],
  ]) {
    ipcMain.on(channel, (event) => {
      if (isTrusted(event)) run();
    });
  }
}

// ── Tray ─────────────────────────────────────────────────────────────────────
/** What the menu shows about the engine: it is rebuilt only when this changes. */
function trayKey() {
  const voice = latest.engine?.engine.voice;
  return JSON.stringify([latest.status?.activeUserId, isListening(latest.status), voice?.ready, voice?.loading]);
}

async function sendFromTray(action) {
  const result = await link.send(action);
  if (!result.ok) tray?.displayBalloon({ title: "EV", content: result.error });
}

function quitApp() {
  isQuitting = true;
  app.quit();
}

/** Closes the engine first, and says so if it does not close: the window must not vanish leaving EV running. */
async function shutdownEverything() {
  if (!link.isEngineOpen()) return quitApp();
  const result = await link.shutdown();
  const deadline = Date.now() + CLOSE_TIMEOUT_MS;
  while (result.ok && link.isEngineOpen() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  if (!link.isEngineOpen()) return quitApp();
  showWindow();
  const why = link.connection === "online" ? "EV sigue abierto: no confirmó el cierre. Ciérralo desde su ventana de texto." : "EV no responde y puede seguir abierto. Si solo quieres quitar esta ventana, usa el icono junto al reloj.";
  send({ type: "notice", level: "error", text: result.ok ? why : result.error });
}

function trayTemplate() {
  const online = link.connection === "online";
  const status = latest.status;
  const { listening, ...microphone } = listeningItem({ online, status, voice: latest.engine?.engine.voice });
  const activeId = status?.activeUserId ?? null;
  const activeName = KNOWN_USERS.find((u) => u.id === activeId)?.name ?? (online ? "nadie todavía" : "EV está cerrado");
  const next = saved.mode === "compact" ? "expanded" : "compact";
  return [
    { label: "Mostrar EV", click: showWindow },
    { label: next === "expanded" ? "Ampliar la ventana" : "Reducir la ventana", click: () => applyMode(next) },
    { label: "Ajustes", click: () => openPanel("settings") },
    { type: "separator" },
    { ...microphone, click: () => sendFromTray({ type: "pause", paused: listening }) },
    {
      label: `Perfil: ${activeName}`,
      enabled: online,
      submenu: profileItems({ users: KNOWN_USERS, activeId, redraw: updateTrayMenu, send: sendFromTray }),
    },
    { type: "separator" },
    { label: "Cerrar solo la ventana", click: quitApp },
    { label: "Cerrar EV", click: () => void shutdownEverything() },
  ];
}

function updateTrayMenu() {
  if (tray) tray.setContextMenu(Menu.buildFromTemplate(trayTemplate()));
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(ASSETS_DIR, firstAsset("local/avatar3d.ico", "local/avatar_clean.png", "avatar.ico")));
  tray = new Tray(icon.isEmpty() ? icon : icon.resize({ width: 16, height: 16 }));
  tray.setToolTip("EV, tu asistente");
  tray.on("double-click", showWindow);
  updateTrayMenu();
}

// ── Life cycle ───────────────────────────────────────────────────────────────
function harden() {
  app.on("web-contents-created", (_event, contents) => {
    for (const name of ["will-navigate", "will-redirect", "will-attach-webview"]) contents.on(name, (e) => e.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  registerScheme(protocol);
  harden();
  registerIpc();
  app.on("second-instance", showWindow);
  app.on("before-quit", () => {
    isQuitting = true;
  });
  app.on("will-quit", () => {
    globalShortcut.unregisterAll();
    link.stop();
  });
  app.on("window-all-closed", () => app.quit());

  app.whenReady().then(() => {
    saved = loadState(stateFile());
    Menu.setApplicationMenu(null); // Its hidden accelerators would reload or zoom the window
    // The engine owns the microphone; the page needs no permission at all
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    handleScheme(protocol, APP_ROOT);
    createWindow();
    createTray();
    applyShortcut(saved.shortcut);
    link.start();
  });
}
