"use strict";
// Pure validation of everything that crosses a process border: engine packets, window actions and links.
// Types live in src/ui/desktopBridge.ts (DesktopEvent, UIAction).

const MAX_COMMAND_CHARS = 2000;
const MAX_ID_CHARS = 100;
const MAX_ITEMS = 500;
const MAX_URL_CHARS = 2048;
const LIMITS = Object.freeze({ spoken: 4000, heard: 4000, response: 20000, delta: 20000, title: 300, activity: 300, tool: 64, message: 2000, item: 2000, detail: 300, name: 120, reason: 300, microphone: 300 });

const ENGINE_STATES = new Set(["idle", "listening", "processing", "executing", "speaking", "paused"]);
const HEARING_STATES = new Set(["voice", "called", "missed", "over", "none"]);
const MAX_MICROPHONES = 20;
const PLATFORMS = new Set(["spotify", "youtube"]);
const TOPICS = new Set(["memory", "reminders", "notes"]);
const USER_ID_PATTERN = /^[a-z0-9_-]{1,64}$/i;

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const clip = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
const isId = (v) => typeof v === "string" && v.length > 0 && v.length <= MAX_ID_CHARS;

function cleanUserId(value) {
  return typeof value === "string" && USER_ID_PATTERN.test(value) ? value.toLowerCase() : null;
}

function cleanState(value) {
  const state = typeof value === "string" ? value.toLowerCase() : "";
  if (state === "working") return "executing";
  return ENGINE_STATES.has(state) ? state : "idle";
}

/** Control characters never reach the engine. Returns null when the text is empty or too long. */
function cleanCommand(value) {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return text && text.length <= MAX_COMMAND_CHARS ? text : null;
}

/** Window → main → engine. Returns only the known fields, or null. */
function parseAction(value) {
  if (!isObject(value)) return null;
  switch (value.type) {
    case "command": {
      const text = cleanCommand(value.text);
      return text ? { type: "command", text } : null;
    }
    case "confirm":
      return isId(value.id) && typeof value.accept === "boolean" ? { type: "confirm", id: value.id, accept: value.accept } : null;
    case "pause":
      return typeof value.paused === "boolean" ? { type: "pause", paused: value.paused } : null;
    case "microphone":
      return value.name === null || (typeof value.name === "string" && value.name.length > 0 && value.name.length <= LIMITS.microphone) ? { type: "microphone", name: value.name } : null;
    case "voiceTest":
      return typeof value.active === "boolean" ? { type: "voiceTest", active: value.active } : null;
    case "query":
      return TOPICS.has(value.topic) ? { type: "query", topic: value.topic } : null;
    case "delete":
      return TOPICS.has(value.topic) && isId(value.id) ? { type: "delete", topic: value.topic, id: value.id } : null;
    case "stop":
    case "hello":
    case "learnCall":
    case "forgetCalls":
    case "shutdown":
      return { type: value.type };
    default:
      return null;
  }
}

function snapshotItem(item) {
  if (!isObject(item) || !isId(item.id)) return null;
  const text = clip(item.text, LIMITS.item);
  if (!text.trim()) return null;
  return { id: item.id, text, detail: clip(item.detail, LIMITS.detail), shared: item.shared === true };
}

function microphoneInfo(value) {
  const names = Array.isArray(value.names) ? value.names.slice(0, MAX_MICROPHONES).map((n) => clip(n, LIMITS.microphone).trim()).filter(Boolean) : [];
  return { name: clip(value.name, LIMITS.microphone) || null, choice: clip(value.choice, LIMITS.microphone) || null, names, flat: value.flat === true };
}

/** Engine → window. `last` is the previous status, needed by the old "voice" packet. Returns null for unknown packets. */
function toRendererEvent(packet, last = null) {
  switch (packet.type) {
    case "status": {
      const s = isObject(packet.status) ? packet.status : {};
      return {
        type: "status",
        state: cleanState(s.state),
        isListening: s.isListening !== false,
        activeUserId: cleanUserId(s.activeUserId),
        spokenText: clip(s.spokenText, LIMITS.spoken),
      };
    }
    case "voice": // Farewell when the engine closes
      return {
        type: "status",
        state: cleanState(packet.state),
        isListening: last ? last.isListening : true,
        activeUserId: last ? last.activeUserId : null,
        spokenText: clip(packet.spoken, LIMITS.spoken),
      };
    case "heard": {
      const text = clip(packet.text, LIMITS.heard).trim();
      return text ? { type: "heard", text, userId: cleanUserId(packet.userId) } : null;
    }
    case "response": {
      const text = clip(packet.text, LIMITS.response);
      if (!text.trim()) return null;
      return { type: "response", id: isId(packet.id) ? packet.id : null, text, userId: cleanUserId(packet.userId), usedTool: clip(packet.usedTool, LIMITS.tool).trim() || null };
    }
    case "delta": {
      const text = clip(packet.text, LIMITS.delta);
      return isId(packet.id) && text ? { type: "delta", id: packet.id, text } : null;
    }
    case "confirmation": {
      const userId = cleanUserId(packet.userId);
      if (packet.pending === null) return { type: "confirmation", userId, pending: null };
      const p = isObject(packet.pending) ? packet.pending : {};
      const message = clip(p.message, LIMITS.message).trim();
      if (!isId(p.id) || !message || !Number.isFinite(p.expiresAt)) return null;
      return { type: "confirmation", userId, pending: { id: p.id, message, expiresAt: p.expiresAt } };
    }
    case "engine": {
      const e = isObject(packet.engine) ? packet.engine : {};
      const llm = isObject(e.llm) ? e.llm : {};
      const voice = isObject(e.voice) ? e.voice : {};
      return {
        type: "engine",
        engine: {
          llm: { provider: clip(llm.provider, LIMITS.name), model: clip(llm.model, LIMITS.name), ready: llm.ready === true },
          voice: { ready: voice.ready === true, loading: voice.loading === true, reason: clip(voice.reason, LIMITS.reason),
            ...(isObject(voice.microphone) ? { microphone: microphoneInfo(voice.microphone) } : {}),
            ...(Number.isInteger(voice.learnedCalls) ? { learnedCalls: voice.learnedCalls } : {}) },
          activeUserId: cleanUserId(e.activeUserId),
          permissionsMode: clip(e.permissionsMode, LIMITS.name) || null,
        },
      };
    }
    case "snapshot": {
      if (!TOPICS.has(packet.topic) || !Array.isArray(packet.items)) return null;
      const items = packet.items.slice(0, MAX_ITEMS).map(snapshotItem).filter(Boolean);
      return { type: "snapshot", topic: packet.topic, userId: cleanUserId(packet.userId), items };
    }
    case "nowPlaying": {
      const title = clip(packet.title, LIMITS.title).trim();
      if (!PLATFORMS.has(packet.platform) || !title) return null;
      return {
        type: "nowPlaying",
        userId: cleanUserId(packet.userId),
        platform: packet.platform,
        title,
        artist: clip(packet.artist, LIMITS.title).trim() || null,
        isPlaying: packet.isPlaying === true,
        shuffle: packet.shuffle === "on" || packet.shuffle === "off" ? packet.shuffle : null,
      };
    }
    case "level":
      return Number.isFinite(packet.level) ? { type: "level", level: Math.min(1, Math.max(0, packet.level)) } : null;
    case "hearing":
      return HEARING_STATES.has(packet.state) ? { type: "hearing", state: packet.state } : null;
    case "voiceTest": {
      const text = isObject(packet.result) ? clip(packet.result.text, LIMITS.heard).trim() : "";
      return { type: "voiceTest", active: packet.active === true, result: text ? { text, accepted: packet.result.accepted === true, learnable: packet.result.learnable === true } : null };
    }
    case "activity": {
      const text = clip(packet.text, LIMITS.activity).trim();
      return text ? { type: "activity", text } : null;
    }
    default:
      return null;
  }
}

const REPLAYED = new Set(["status", "engine", "nowPlaying", "confirmation"]);

/**
 * Last event of each kind, to repaint the page after a reload. When the active person changes, what belongs to the
 * previous one is forgotten.
 */
function remember(latest, event) {
  if (!REPLAYED.has(event.type)) return latest;
  const next = { ...latest, [event.type]: event };
  const activeUserId = event.type === "status" ? event.activeUserId : event.type === "engine" ? event.engine.activeUserId : latest.activeUserId;
  if (activeUserId === latest.activeUserId) return next;
  for (const kind of ["nowPlaying", "confirmation"]) if (next[kind]?.userId !== activeUserId) delete next[kind];
  return { ...next, activeUserId };
}

/** Only http(s) addresses without credentials may leave the window. Returns the normalized address or null. */
function safeExternalUrl(value) {
  if (typeof value !== "string" || value.length > MAX_URL_CHARS) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password || !url.hostname) return null;
    return url.href;
  } catch {
    return null;
  }
}

module.exports = { MAX_COMMAND_CHARS, USER_ID_PATTERN, cleanCommand, parseAction, toRendererEvent, remember, safeExternalUrl };
