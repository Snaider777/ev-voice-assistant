"use strict";
// EV Desktop — proceso principal de Electron.
// Ventana flotante (modo compacto / expandido), bandeja del sistema y puente UDP autenticado con el motor.
//   Motor → escritorio : UDP 127.0.0.1:41234 — paquetes JSON con `token`
//   Escritorio → motor : UDP 127.0.0.1:41235 — { type: "command", token, text }
// El motor escribe el token compartido en <repo>/data/runtime/ipc.json y puede rotarlo al reiniciarse.

const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen, session } = require("electron");
const path = require("path");
const fs = require("fs");
const dgram = require("dgram");
const crypto = require("crypto");

// ── Configuración ────────────────────────────────────────────────────────────
const HOST = "127.0.0.1";
const STATUS_PORT = 41234;
const COMMAND_PORT = 41235;
const MAX_PACKET_BYTES = 64 * 1024;
const MAX_COMMAND_CHARS = 2000;
const MAX_TOKEN_CHARS = 512;
const TOKEN_FILE_MAX_BYTES = 4096;
const TOKEN_REREAD_MIN_INTERVAL_MS = 200;
const TOKEN_PATTERN = /^[0-9a-f]{16,512}$/i;
const COMMAND_RATE_WINDOW_MS = 10_000;
const COMMAND_RATE_MAX = 25;
const QUIT_AFTER_SHUTDOWN_COMMAND_MS = 400;
const TEXT_LIMITS = Object.freeze({ spoken: 4000, heard: 4000, response: 20000, title: 300, activity: 300, tool: 64 });

const REPO_ROOT = path.resolve(__dirname, "../../..");
const IPC_FILE = path.join(REPO_ROOT, "data", "runtime", "ipc.json");
const INDEX_FILE = path.join(__dirname, "..", "index.html");
const ASSETS_DIR = path.join(__dirname, "..", "assets");

const WINDOW_SIZES = Object.freeze({
  compact: Object.freeze({ width: 380, height: 420 }),
  expanded: Object.freeze({ width: 420, height: 720 }),
});
const ENGINE_STATES = new Set(["idle", "listening", "processing", "executing", "speaking", "paused"]);
const PLATFORMS = new Set(["spotify", "youtube"]);
const USER_ID_PATTERN = /^[a-z0-9_-]{1,64}$/i;
const FALLBACK_USERS = Object.freeze([
  Object.freeze({ id: "alex", name: "Alex", spoken: "Álex" }),
  Object.freeze({ id: "sam", name: "Sam", spoken: "Sam" }),
]);
const MAX_PROFILES = 12;
const MAX_NAME_CHARS = 40;
const CONFIG_FILE_MAX_BYTES = 256 * 1024;

/** Lee un JSON de configuración pequeño; null si no existe o no es válido. */
function readJsonConfig(file) {
  try {
    if (fs.statSync(file).size > CONFIG_FILE_MAX_BYTES) return null;
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

/**
 * Perfiles para el selector y la bandeja: config/local.json (ignorado por git) o, si no existe,
 * los perfiles de ejemplo de config/default.json. Solo id y nombres; nada privado sale de aquí.
 */
function loadKnownUsers() {
  const local = readJsonConfig(path.join(REPO_ROOT, "config", "local.json"));
  const base = readJsonConfig(path.join(REPO_ROOT, "config", "default.json"));
  const list = Array.isArray(local?.profiles) ? local.profiles : Array.isArray(base?.profiles) ? base.profiles : [];
  const users = [];
  for (const p of list.slice(0, MAX_PROFILES)) {
    if (!p || typeof p.id !== "string" || !USER_ID_PATTERN.test(p.id)) continue;
    const name = typeof p.displayName === "string" && p.displayName.trim() ? p.displayName.trim().slice(0, MAX_NAME_CHARS) : p.id;
    const spoken = typeof p.spokenName === "string" && p.spokenName.trim() ? p.spokenName.trim().slice(0, MAX_NAME_CHARS) : name;
    users.push(Object.freeze({ id: p.id, name, spoken }));
  }
  return Object.freeze(users.length > 0 ? users : [...FALLBACK_USERS]);
}

const KNOWN_USERS = loadKnownUsers();

/** Avatar: assets/local/<archivo> (personal, ignorado por git) si existe; si no, el avatar original del proyecto. */
function assetPath(file) {
  const local = path.join(ASSETS_DIR, "local", file);
  return fs.existsSync(local) ? local : path.join(ASSETS_DIR, file);
}

function avatarUrlForRenderer() {
  return fs.existsSync(path.join(ASSETS_DIR, "local", "avatar_clean.png")) ? "assets/local/avatar_clean.png" : "assets/avatar_clean.png";
}

const MSG = Object.freeze({
  engineOffline: "EV no está en ejecución",
  sendFailed: "No se pudo enviar el comando a EV",
  invalidCommand: "El comando debe tener entre 1 y 2000 caracteres",
  rateLimited: "Demasiados comandos seguidos. Espera un momento.",
  forbidden: "Origen no permitido",
});

// ── Estado del proceso principal ─────────────────────────────────────────────
let win = null;
let tray = null;
let statusServer = null;
let isQuitting = false;
let isAlwaysOnTop = true;
let currentMode = "compact";
let lastStatus = null; // { state, isListening, activeUserId }
let lastNowPlaying = null;
let cachedToken = null;
let lastTokenReadAt = 0;
let recentCommandTimes = [];

// ── Token compartido (data/runtime/ipc.json) ─────────────────────────────────
function readTokenFile() {
  try {
    const stat = fs.statSync(IPC_FILE);
    if (!stat.isFile() || stat.size > TOKEN_FILE_MAX_BYTES) return null;
    const raw = fs.readFileSync(IPC_FILE, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    const token = parsed && typeof parsed.token === "string" ? parsed.token.trim() : "";
    return TOKEN_PATTERN.test(token) ? token : null;
  } catch {
    return null; // Archivo ausente o ilegible: el motor no está en ejecución.
  }
}

function reloadToken() {
  lastTokenReadAt = Date.now();
  cachedToken = readTokenFile();
  return cachedToken;
}

function tokensEqual(a, b) {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function isAuthenticToken(candidate) {
  if (typeof candidate !== "string" || candidate.length === 0 || candidate.length > MAX_TOKEN_CHARS) return false;
  if (cachedToken && tokensEqual(candidate, cachedToken)) return true;
  // El motor pudo reiniciarse y rotar el token: releer el archivo, con límite de frecuencia
  // para que una ráfaga de paquetes falsos no provoque lecturas de disco continuas.
  if (Date.now() - lastTokenReadAt < TOKEN_REREAD_MIN_INTERVAL_MS) return false;
  const fresh = reloadToken();
  return fresh !== null && tokensEqual(candidate, fresh);
}

// ── Saneamiento de paquetes del motor ────────────────────────────────────────
function cleanString(value, maxLength) {
  if (typeof value !== "string") return "";
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

function cleanUserId(value) {
  return typeof value === "string" && USER_ID_PATTERN.test(value) ? value.toLowerCase() : null;
}

function cleanState(value) {
  const state = typeof value === "string" ? value.toLowerCase() : "";
  if (state === "working") return "executing";
  return ENGINE_STATES.has(state) ? state : "idle";
}

function statusEvent(state, isListening, activeUserId, spokenText) {
  return { type: "status", state, isListening, activeUserId, spokenText };
}

function toRendererEvent(packet) {
  switch (packet.type) {
    case "status": {
      const status = packet.status && typeof packet.status === "object" ? packet.status : {};
      return statusEvent(
        cleanState(status.state),
        status.isListening !== false,
        cleanUserId(status.activeUserId),
        cleanString(status.spokenText, TEXT_LIMITS.spoken),
      );
    }
    case "voice": // Legado (despedida al cerrar): se trata como un estado con texto hablado.
      return statusEvent(
        cleanState(packet.state),
        lastStatus ? lastStatus.isListening : true,
        lastStatus ? lastStatus.activeUserId : null,
        cleanString(packet.spoken, TEXT_LIMITS.spoken),
      );
    case "heard": {
      const text = cleanString(packet.text, TEXT_LIMITS.heard).trim();
      return text ? { type: "heard", text, userId: cleanUserId(packet.userId) } : null;
    }
    case "response": {
      const text = cleanString(packet.text, TEXT_LIMITS.response);
      if (!text.trim()) return null;
      const usedTool = cleanString(packet.usedTool, TEXT_LIMITS.tool).trim() || null;
      return { type: "response", text, userId: cleanUserId(packet.userId), usedTool };
    }
    case "nowPlaying": {
      const title = cleanString(packet.title, TEXT_LIMITS.title).trim();
      if (!PLATFORMS.has(packet.platform) || !title) return null;
      return {
        type: "nowPlaying",
        platform: packet.platform,
        title,
        artist: cleanString(packet.artist, TEXT_LIMITS.title).trim() || null,
        isPlaying: packet.isPlaying === true,
        shuffle: packet.shuffle === "on" || packet.shuffle === "off" ? packet.shuffle : null,
      };
    }
    case "activity": {
      const text = cleanString(packet.text, TEXT_LIMITS.activity).trim();
      return text ? { type: "activity", text } : null;
    }
    default:
      return null;
  }
}

function rememberEngineState(event) {
  if (event.type === "nowPlaying") {
    lastNowPlaying = event;
    return;
  }
  if (event.type !== "status") return;
  const previous = lastStatus;
  lastStatus = { state: event.state, isListening: event.isListening, activeUserId: event.activeUserId };
  const trayChanged =
    !previous ||
    previous.activeUserId !== lastStatus.activeUserId ||
    isEngineListening(previous) !== isEngineListening(lastStatus);
  if (trayChanged) updateTrayMenu();
}

function handleEnginePacket(msg) {
  if (msg.length === 0 || msg.length > MAX_PACKET_BYTES) return;
  let packet;
  try {
    packet = JSON.parse(msg.toString("utf8"));
  } catch {
    return; // JSON inválido: se descarta en silencio (posible ruido en el puerto).
  }
  if (!packet || typeof packet !== "object" || Array.isArray(packet)) return;
  if (!isAuthenticToken(packet.token)) return;
  const event = toRendererEvent(packet);
  if (!event) return;
  rememberEngineState(event);
  sendToRenderer(event);
  if (event.type === "status") reassertAlwaysOnTop();
}

function startStatusServer() {
  statusServer = dgram.createSocket("udp4");
  statusServer.on("error", (err) => console.error("[EV desktop] Error UDP (estado):", err.message));
  statusServer.on("message", handleEnginePacket);
  statusServer.bind(STATUS_PORT, HOST);
}

// ── Envío de comandos al motor ───────────────────────────────────────────────
function normalizeCommandText(value) {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return text && text.length <= MAX_COMMAND_CHARS ? text : null;
}

function allowCommandNow(now) {
  recentCommandTimes = recentCommandTimes.filter((t) => now - t < COMMAND_RATE_WINDOW_MS);
  if (recentCommandTimes.length >= COMMAND_RATE_MAX) return false;
  recentCommandTimes = [...recentCommandTimes, now];
  return true;
}

function sendUdp(buffer) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        socket.close();
      } catch {
        /* el socket ya estaba cerrado */
      }
      resolve(result);
    };
    socket.on("error", (err) => {
      console.error("[EV desktop] Error UDP (comando):", err.message);
      finish({ ok: false, error: MSG.sendFailed });
    });
    socket.send(buffer, COMMAND_PORT, HOST, (err) => {
      if (err) console.error("[EV desktop] No se pudo enviar el comando:", err.message);
      finish(err ? { ok: false, error: MSG.sendFailed } : { ok: true });
    });
  });
}

async function dispatchCommand(text) {
  if (!allowCommandNow(Date.now())) return { ok: false, error: MSG.rateLimited };
  // Releer siempre antes de enviar: cubre "sin token en caché" y tokens rotados por un reinicio del motor.
  const token = reloadToken();
  if (!token) return { ok: false, error: MSG.engineOffline };
  const payload = Buffer.from(JSON.stringify({ type: "command", token, text }), "utf8");
  return sendUdp(payload);
}

// ── Ventana ──────────────────────────────────────────────────────────────────
function sendToRenderer(event) {
  if (win && !win.isDestroyed()) win.webContents.send("ev:event", event);
}

function replayStateToRenderer() {
  sendToRenderer({ type: "mode", mode: currentMode });
  if (lastStatus) {
    sendToRenderer(statusEvent(lastStatus.state, lastStatus.isListening, lastStatus.activeUserId, ""));
  }
  if (lastNowPlaying) sendToRenderer(lastNowPlaying);
}

function reassertAlwaysOnTop() {
  if (isAlwaysOnTop && win && !win.isDestroyed()) win.setAlwaysOnTop(true, "screen-saver");
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(value, max));
}

function applyWindowMode(mode) {
  currentMode = mode;
  if (win && !win.isDestroyed()) {
    const { width, height } = WINDOW_SIZES[mode];
    const bounds = win.getBounds();
    const area = screen.getDisplayMatching(bounds).workArea;
    win.setBounds({
      x: clamp(bounds.x, area.x, area.x + area.width - width),
      y: clamp(bounds.y, area.y, area.y + area.height - height),
      width,
      height,
    });
  }
  updateTrayMenu();
  sendToRenderer({ type: "mode", mode });
  return mode;
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  reassertAlwaysOnTop();
}

function createWindow() {
  const { width, height } = WINDOW_SIZES[currentMode];
  win = new BrowserWindow({
    width,
    height,
    title: "EV",
    icon: assetPath("avatar.ico"),
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    frame: false,
    transparent: true,
    hasShadow: true,
    alwaysOnTop: isAlwaysOnTop,
    backgroundColor: "#00000000",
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

  win.loadFile(INDEX_FILE);
  win.webContents.on("did-finish-load", replayStateToRenderer);
  win.once("ready-to-show", () => {
    win.show();
    reassertAlwaysOnTop();
  });

  win.on("close", (e) => {
    if (!isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    win = null;
  });

  // Re-afirmar always-on-top cuando la ventana pierde el foco (Windows puede bajarla).
  win.on("blur", () => {
    if (isAlwaysOnTop && win && !win.isDestroyed()) {
      win.setAlwaysOnTop(true, "screen-saver");
      win.moveTop();
    }
  });
}

// ── IPC (renderer → main) ────────────────────────────────────────────────────
function isTrustedSender(event) {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
  const frameUrl = event.senderFrame ? event.senderFrame.url : "";
  return typeof frameUrl === "string" && frameUrl.startsWith("file:");
}

function registerIpcHandlers() {
  ipcMain.handle("ev:sendText", async (event, text) => {
    if (!isTrustedSender(event)) return { ok: false, error: MSG.forbidden };
    const clean = normalizeCommandText(text);
    if (!clean) return { ok: false, error: MSG.invalidCommand };
    return dispatchCommand(clean);
  });

  ipcMain.handle("ev:setMode", (event, mode) => {
    if (!isTrustedSender(event)) return currentMode;
    if (mode !== "compact" && mode !== "expanded") return currentMode;
    return applyWindowMode(mode);
  });

  ipcMain.handle("ev:toggleAlwaysOnTop", (event) => {
    if (!isTrustedSender(event)) return isAlwaysOnTop;
    isAlwaysOnTop = !isAlwaysOnTop;
    win.setAlwaysOnTop(isAlwaysOnTop, "screen-saver");
    if (isAlwaysOnTop) win.moveTop();
    return isAlwaysOnTop;
  });

  ipcMain.handle("ev:getAppInfo", (event) =>
    isTrustedSender(event)
      ? { users: KNOWN_USERS.map((u) => ({ id: u.id, name: u.name, spoken: u.spoken })), avatar: avatarUrlForRenderer() }
      : null,
  );
  ipcMain.handle("ev:getAlwaysOnTop", (event) => (isTrustedSender(event) ? isAlwaysOnTop : false));

  ipcMain.on("ev:minimize", (event) => {
    if (isTrustedSender(event)) win.minimize();
  });

  ipcMain.on("ev:hide", (event) => {
    if (isTrustedSender(event)) win.hide();
  });
}

// ── Bandeja del sistema ──────────────────────────────────────────────────────
function isEngineListening(status) {
  return Boolean(status) && status.isListening !== false && status.state !== "paused";
}

function userDisplayName(userId) {
  const known = KNOWN_USERS.find((u) => u.id === userId);
  if (known) return known.name;
  return userId ? userId.charAt(0).toUpperCase() + userId.slice(1) : "Sin perfil";
}

async function sendFromTray(text) {
  const result = await dispatchCommand(text);
  if (!result.ok) {
    sendToRenderer({ type: "activity", text: result.error, level: "error" });
    if (tray) tray.displayBalloon?.({ title: "EV", content: result.error });
  }
}

function quitApp() {
  isQuitting = true;
  app.quit();
}

async function shutdownEverything() {
  // Pide al motor que se cierre ("hasta luego, EV") y luego cierra la interfaz.
  await dispatchCommand("hasta luego, EV");
  setTimeout(quitApp, QUIT_AFTER_SHUTDOWN_COMMAND_MS);
}

function buildTrayTemplate() {
  // Sin estado conocido asumimos que escucha (comportamiento por defecto del motor).
  const listening = lastStatus ? isEngineListening(lastStatus) : true;
  const activeUserId = lastStatus ? lastStatus.activeUserId : null;
  const nextMode = currentMode === "compact" ? "expanded" : "compact";
  return [
    { label: "Mostrar EV", click: showWindow },
    {
      label: nextMode === "expanded" ? "Modo expandido" : "Modo compacto",
      click: () => applyWindowMode(nextMode),
    },
    { type: "separator" },
    {
      label: listening ? "Pausar escucha" : "Reanudar escucha",
      click: () => sendFromTray(listening ? "ponte en pausa" : "oye EV"),
    },
    {
      label: `Usuario: ${userDisplayName(activeUserId)}`,
      submenu: KNOWN_USERS.map((user) => ({
        label: user.name,
        type: "checkbox",
        checked: activeUserId === user.id,
        click: () => sendFromTray(`soy ${user.name}`),
      })),
    },
    { type: "separator" },
    { label: "Cerrar solo la interfaz", click: quitApp },
    { label: "Cerrar EV completamente", click: shutdownEverything },
  ];
}

function updateTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate(buildTrayTemplate()));
}

function createTray() {
  let icon = nativeImage.createEmpty();
  try {
    icon = nativeImage.createFromPath(assetPath("avatar_clean.png")).resize({ width: 16, height: 16 });
  } catch (err) {
    console.error("[EV desktop] No se pudo cargar el icono de la bandeja:", err.message);
  }
  tray = new Tray(icon);
  tray.setToolTip("EV — Asistente personal");
  tray.on("double-click", showWindow);
  updateTrayMenu();
}

// ── Endurecimiento de seguridad ──────────────────────────────────────────────
function hardenWebContents() {
  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-navigate", (e) => e.preventDefault());
    contents.on("will-redirect", (e) => e.preventDefault());
    contents.on("will-attach-webview", (e) => e.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
  });
}

function denyAllPermissions() {
  // La interfaz no necesita micrófono, cámara ni notificaciones: el motor captura el audio.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
}

// ── Ciclo de vida ────────────────────────────────────────────────────────────
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  hardenWebContents();
  registerIpcHandlers();

  app.on("second-instance", showWindow);
  app.on("before-quit", () => {
    isQuitting = true;
  });
  app.on("will-quit", () => {
    try {
      statusServer?.close();
    } catch {
      /* ya cerrado */
    }
  });

  app.whenReady().then(() => {
    denyAllPermissions();
    reloadToken();
    startStatusServer();
    createWindow();
    createTray();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
