"use strict";
// UDP link with the engine: shared tokens, connection state and delivery.
// UDP never says whether a packet arrived, so the engine's own packets (heartbeat every 5 s) are the only proof of life.

const crypto = require("crypto");
const { toRendererEvent } = require("./packets");

const HOST = "127.0.0.1";
const EVENTS_PORT = 41234;
const ACTIONS_PORT = 41235;
const OFFLINE_AFTER_MS = 12_000;
const TICK_MS = 1000;
const HELLO_EVERY_MS = 3000;
/** The engine forgets a window that is silent for 30 s. */
const PING_EVERY_MS = 5000;
const SESSION_REREAD_MS = 200;
const MAX_PACKET_BYTES = 64 * 1024;
const TOKEN_PATTERN = /^[0-9a-f]{16,512}$/i;
const RATE_WINDOW_MS = 10_000;
const RATE_MAX = Object.freeze({ command: 25, other: 60 });

const MSG = Object.freeze({
  offline: "EV está cerrado o no responde, así que no lo envié.",
  connecting: "Todavía estoy conectando con EV. Prueba en unos segundos.",
  blocked: "Otro programa usa la conexión de EV. Cierra las otras ventanas de EV y vuelve a abrir esta.",
  sendFailed: "No pude enviarlo a EV. Prueba otra vez.",
  rateLimited: "Son muchas órdenes seguidas. Espera unos segundos.",
});

function tokensEqual(a, b) {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

const isToken = (v) => typeof v === "string" && TOKEN_PATTERN.test(v);

function isAlive(pid) {
  try {
    process.kill(pid, 0); // Signal 0 only asks
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/**
 * The two secrets of ipc.json, or null when no engine is behind them. The window signs with `token` and the engine
 * with `eventToken`, so a program that reads the events cannot give orders. A crash leaves the file: `pid` tells it.
 */
function parseSession(raw, alive = isAlive) {
  if (!raw || !isToken(raw.token) || !isToken(raw.eventToken)) return null;
  if (Number.isInteger(raw.pid) && raw.pid > 0 && !alive(raw.pid)) return null;
  return { token: raw.token, eventToken: raw.eventToken };
}

class EngineLink {
  /**
   * @param {{ dgram: typeof import("dgram"), readSession: () => { token: string, eventToken: string } | null, onEvent: (event: object) => void,
   *   onConnection: (state: string, reason: string | null) => void, now?: () => number }} deps
   * Connection states: connecting | online | offline | blocked (another program owns the port).
   * Reason when offline: "closed" (it exited) or "silent" (its session is still there, so it crashed or is very busy).
   */
  constructor({ dgram, readSession, onEvent, onConnection, now = Date.now }) {
    Object.assign(this, { dgram, onEvent, onConnection, now });
    this.readSession = readSession;
    this.connection = "connecting";
    this.reason = null;
    this.session = null;
    this.sessionReadAt = -Infinity;
    this.lastSeenAt = now();
    this.greetedAt = -Infinity;
    this.greetedToken = null;
    this.sent = { command: [], other: [] };
    this.lastStatus = null;
    this.socket = null;
    this.timer = null;
  }

  start() {
    this.socket = this.dgram.createSocket("udp4");
    let bound = false;
    this.socket.on("listening", () => (bound = true));
    // Once bound, an error only means that a packet found the engine closed, and the heartbeat already tells that
    this.socket.on("error", () => bound || this.setConnection("blocked"));
    this.socket.on("message", (msg) => this.receive(msg));
    this.socket.bind(EVENTS_PORT, HOST);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  stop() {
    clearInterval(this.timer);
    try {
      this.socket?.close();
    } catch {
      /* already closed */
    }
  }

  setConnection(state, reason = null) {
    if ((this.connection === state && this.reason === reason) || this.connection === "blocked") return;
    this.connection = state;
    this.reason = reason;
    if (state !== "online") {
      this.lastStatus = null;
      this.greetedToken = null; // The page forgot the state, and only a hello brings it back
    }
    this.onConnection(state, reason);
  }

  /** Once per second: notices a closed engine, greets one that has just started and tells it that the window is open. */
  tick() {
    if (this.connection === "blocked") return;
    const now = this.now();
    const session = this.reloadSession();
    // A clean exit removes the session file, so there is no need to wait for the timeout
    if ((this.connection === "online" && !session) || now - this.lastSeenAt > OFFLINE_AFTER_MS) this.setConnection("offline", session ? "silent" : "closed");
    if (!session) return;
    const online = this.connection === "online";
    const isNew = session.token !== this.greetedToken; // An engine that restarted knows nothing of this window
    if (!isNew && now - this.greetedAt < (online ? PING_EVERY_MS : HELLO_EVERY_MS)) return;
    this.greetedAt = now;
    this.greetedToken = session.token;
    void this.transmit({ type: online && !isNew ? "ping" : "hello" }, session.token);
  }

  reloadSession() {
    this.sessionReadAt = this.now();
    this.session = this.readSession();
    return this.session;
  }

  isEngineOpen() {
    return this.reloadSession() !== null;
  }

  isAuthentic(candidate) {
    if (typeof candidate !== "string" || !candidate) return false;
    if (this.session && tokensEqual(candidate, this.session.eventToken)) return true;
    // The engine may have restarted with new tokens. Limited, so forged packets cannot cause constant disk reads
    if (this.now() - this.sessionReadAt < SESSION_REREAD_MS) return false;
    const fresh = this.reloadSession();
    return fresh !== null && tokensEqual(candidate, fresh.eventToken);
  }

  receive(msg) {
    if (msg.length === 0 || msg.length > MAX_PACKET_BYTES) return;
    let packet;
    try {
      packet = JSON.parse(msg.toString("utf8"));
    } catch {
      return;
    }
    if (!packet || typeof packet !== "object" || Array.isArray(packet) || !this.isAuthentic(packet.token)) return;
    const event = toRendererEvent(packet, this.lastStatus);
    if (!event) return;
    this.lastSeenAt = this.now();
    this.setConnection("online");
    if (event.type === "status") this.lastStatus = event;
    this.onEvent(event);
  }

  /** `ok: true` means "handed to the network", never "done": only an engine packet proves that. */
  async send(action) {
    if (this.connection !== "online") return { ok: false, error: MSG[this.connection] };
    // Stopping and answering a question are never refused
    if (action.type !== "stop" && action.type !== "confirm" && !this.allow(action.type === "command" ? "command" : "other")) {
      return { ok: false, error: MSG.rateLimited };
    }
    const session = this.reloadSession();
    if (!session) {
      this.setConnection("offline", "closed");
      return { ok: false, error: MSG.offline };
    }
    return this.transmit(action, session.token);
  }

  /** Sent even while EV does not answer: a busy engine reads it as soon as it is free. */
  async shutdown() {
    const session = this.reloadSession();
    return session ? this.transmit({ type: "shutdown" }, session.token) : { ok: false, error: MSG.offline };
  }

  allow(kind) {
    const now = this.now();
    const recent = this.sent[kind].filter((t) => now - t < RATE_WINDOW_MS);
    const allowed = recent.length < RATE_MAX[kind];
    this.sent[kind] = allowed ? [...recent, now] : recent;
    return allowed;
  }

  /** Always from the socket that listens: the engine answers to the address of the last packet. */
  transmit(action, token) {
    return new Promise((resolve) => {
      const finish = (err) => resolve(err ? { ok: false, error: MSG.sendFailed } : { ok: true });
      try {
        this.socket.send(Buffer.from(JSON.stringify({ ...action, token })), ACTIONS_PORT, HOST, finish);
      } catch (err) {
        finish(err);
      }
    });
  }
}

module.exports = { EngineLink, parseSession, MSG, OFFLINE_AFTER_MS, ACTIONS_PORT, EVENTS_PORT };
