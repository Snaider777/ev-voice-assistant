import dgram from "node:dgram";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { MicrophoneState } from "../voice/microphoneSelector.js";

/**
 * Local UDP link between the engine and the desktop window (Electron), with two shared secrets.
 *
 * - When it starts, the engine writes two random values in data/runtime/ipc.json (user folder, ignored by git):
 *   `token` signs the actions of the window and `eventToken` the events of the engine. The engine never sends
 *   `token`, so a program that receives the events still cannot give EV orders.
 * - Events go only to the address of the last valid packet from the window, while one arrived recently. The
 *   window sends a "ping" every 5 s, so with the window closed the conversation goes nowhere.
 * - Ports: 41234 (window) and 41235 (engine).
 */

export const ENGINE_PORT = 41235;
/** Events stop when the window has been silent for this long. */
const WINDOW_SILENT_MS = 30_000;
const MAX_COMMAND_LENGTH = 2000;
const MAX_INCOMING_BYTES = 8192;
const MAX_ID_LENGTH = 100;
const MAX_MICROPHONE_NAME = 300;
/** UDP datagrams carry at most 65,507 bytes; the window also rejects anything above 64 KB. */
export const MAX_EVENT_BYTES = 60_000;
const SNAPSHOT_TEXT_LENGTH = 500;
const SNAPSHOT_TOPICS: readonly SnapshotTopic[] = ["memory", "reminders", "notes"];

export type DesktopEvent =
  | { type: "status"; status: { state: string; isListening: boolean; activeUserId: string | null; isSpeaking?: boolean; spokenText?: string } }
  | { type: "heard"; text: string; userId: string | null }
  /** `id`: same as the deltas of that turn. Reminders and status answers have none and close no stream. */
  | { type: "response"; id?: string; text: string; userId: string | null; usedTool?: string }
  | { type: "nowPlaying"; userId: string | null; platform: "spotify" | "youtube"; title: string; artist?: string; isPlaying: boolean; shuffle?: "on" | "off" | null }
  | { type: "activity"; text: string }
  /** Loudness of the microphone from 0 to 1, a few times per second while it changes. */
  | { type: "level"; level: number }
  /**
   * What happens with the sentence being heard, never its words: `voice` someone talks, `called` EV heard its name,
   * `missed` the sentence was not for EV, `over` it was said while EV spoke, `none` it ended.
   */
  | { type: "hearing"; state: HearingState }
  /** Voice test: what was heard, and whether it would wake EV. */
  | { type: "voiceTest"; active: boolean; result?: VoiceTestResult }
  | { type: "voice"; spoken: string; state: string }
  /** Partial answer while the model writes. `id` groups the deltas; the final "response" replaces them. */
  | { type: "delta"; id: string; text: string }
  /** A question of `userId` waiting for yes/no, or null when it was answered, cancelled or expired. */
  | { type: "confirmation"; userId: string | null; pending: { id: string; message: string; expiresAt: number } | null }
  /** Heartbeat every 5 s and on change, so the window can tell when the engine is closed. */
  | { type: "engine"; engine: EngineInfo }
  /** Answer to a `query` packet: what the panels show for the active user only. */
  | { type: "snapshot"; topic: SnapshotTopic; userId: string | null; items: SnapshotItem[] };

export type HearingState = "voice" | "called" | "missed" | "over" | "none";
export interface VoiceTestResult {
  text: string;
  accepted: boolean;
  /** EV can learn it as another way of calling it. */
  learnable: boolean;
}

export interface EngineInfo {
  llm: { provider: string; model: string; ready: boolean };
  /** `loading`: the voice model is still loading, so the reason is not a failure. */
  voice: { ready: boolean; loading?: boolean; reason?: string; microphone?: MicrophoneState; learnedCalls?: number };
  activeUserId: string | null;
  permissionsMode: string | null;
}
export type SnapshotTopic = "memory" | "reminders" | "notes";
export interface SnapshotItem {
  id: string;
  text: string;
  /** Secondary line: category, due date... */
  detail?: string;
  shared?: boolean;
}

/** UI → engine. Every packet also carries `token`. */
export type UIAction =
  | { type: "command"; text: string }
  | { type: "confirm"; id: string; accept: boolean }
  /** Stop speaking and cancel the running task (§35). */
  | { type: "stop" }
  | { type: "pause"; paused: boolean }
  /** Hear with this microphone, or with the one Windows prefers (null). */
  | { type: "microphone"; name: string | null }
  | { type: "voiceTest"; active: boolean }
  /** Learn the last sentence of the voice test as a way of calling EV. */
  | { type: "learnCall" }
  | { type: "forgetCalls" }
  | { type: "query"; topic: SnapshotTopic }
  | { type: "delete"; topic: SnapshotTopic; id: string }
  /** The window has just opened and needs the current state. */
  | { type: "hello" }
  /** "Still here", every 5 s. It has no answer. */
  | { type: "ping" }
  | { type: "shutdown" };

export function tokensMatch(a: unknown, b: string): boolean {
  if (typeof a !== "string") return false;
  // Bytes, not characters: timingSafeEqual throws when they differ ("ñ" takes two)
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
}

function readPacket(raw: Buffer | string, token: string): Record<string, unknown> | null {
  if (raw.length > MAX_INCOMING_BYTES) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw.toString());
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const packet = data as Record<string, unknown>;
  return tokensMatch(packet.token, token) ? packet : null;
}

const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_ID_LENGTH;
const isTopic = (v: unknown): v is SnapshotTopic => SNAPSHOT_TOPICS.includes(v as SnapshotTopic);

/** Validates a packet from the window. Returns only the known fields, or null. */
export function parseUIAction(raw: Buffer | string, token: string): UIAction | null {
  const p = readPacket(raw, token);
  if (!p) return null;
  switch (p.type) {
    case "command": {
      const text = typeof p.text === "string" ? p.text.trim() : "";
      return text && text.length <= MAX_COMMAND_LENGTH ? { type: "command", text } : null;
    }
    case "confirm":
      return isId(p.id) && typeof p.accept === "boolean" ? { type: "confirm", id: p.id, accept: p.accept } : null;
    case "pause":
      return typeof p.paused === "boolean" ? { type: "pause", paused: p.paused } : null;
    case "microphone":
      return p.name === null || (typeof p.name === "string" && p.name.length > 0 && p.name.length <= MAX_MICROPHONE_NAME) ? { type: "microphone", name: p.name } : null;
    case "voiceTest":
      return typeof p.active === "boolean" ? { type: "voiceTest", active: p.active } : null;
    case "learnCall":
    case "forgetCalls":
      return { type: p.type };
    case "query":
      return isTopic(p.topic) ? { type: "query", topic: p.topic } : null;
    case "delete":
      return isTopic(p.topic) && isId(p.id) ? { type: "delete", topic: p.topic, id: p.id } : null;
    case "stop":
    case "hello":
    case "ping":
    case "shutdown":
      return { type: p.type };
    default:
      return null;
  }
}

/** Valida un paquete entrante de la UI. Devuelve el texto de la orden o null. */
export function parseCommandPacket(raw: Buffer | string, token: string): string | null {
  const action = parseUIAction(raw, token);
  return action?.type === "command" ? action.text : null;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Applies `edit` to the text an event shows, whatever its type. */
function mapText(event: DesktopEvent, edit: (text: string) => string): DesktopEvent {
  switch (event.type) {
    case "status":
      return { ...event, status: { ...event.status, spokenText: edit(event.status.spokenText ?? "") } };
    case "voice":
      return { ...event, spoken: edit(event.spoken) };
    case "heard":
    case "response":
    case "activity":
    case "delta":
      return { ...event, text: edit(event.text) };
    case "confirmation":
      return event.pending ? { ...event, pending: { ...event.pending, message: edit(event.pending.message) } } : event;
    default:
      return event;
  }
}

/** Serializes an event so that it always fits in one datagram: long texts are cut and long lists lose their last items. */
export function encodeEvent(event: DesktopEvent, token: string): Buffer {
  const encode = (e: DesktopEvent) => Buffer.from(JSON.stringify({ ...e, token }));
  if (event.type === "snapshot") {
    const items = event.items.map((i) => ({ ...i, text: clip(i.text, SNAPSHOT_TEXT_LENGTH), ...(i.detail ? { detail: clip(i.detail, 200) } : {}) }));
    let out = encode({ ...event, items });
    while (out.length > MAX_EVENT_BYTES && items.length > 0) {
      items.length = Math.floor(items.length * 0.8);
      out = encode({ ...event, items });
    }
    return out;
  }
  let out = encode(event);
  for (let max = 20_000; out.length > MAX_EVENT_BYTES && max > 100; max = Math.floor(max / 2)) {
    out = encode(mapText(event, (t) => clip(t, max)));
  }
  return out;
}

export class DesktopBridge {
  /** Signs the actions of the window. It never leaves this process except in ipc.json. */
  readonly token = randomBytes(24).toString("hex");
  /** Signs the events of the engine. */
  readonly eventToken = randomBytes(24).toString("hex");
  private readonly sender = dgram.createSocket("udp4");
  private server: dgram.Socket | null = null;
  private window: { address: string; port: number; seenAt: number } | null = null;

  constructor(
    private readonly runtimeDir = path.resolve("data/runtime"),
    private readonly port = ENGINE_PORT,
  ) {
    // Windows reports a closed window as an error on the sending socket; without a listener it would end EV
    this.sender.on("error", () => {});
  }

  /** Escribe data/runtime/ipc.json para que la interfaz conozca los tokens de esta sesión. */
  writeTokenFile(): void {
    fs.mkdirSync(this.runtimeDir, { recursive: true });
    const file = path.join(this.runtimeDir, "ipc.json");
    fs.writeFileSync(file, JSON.stringify({ token: this.token, eventToken: this.eventToken, pid: process.pid, startedAt: Date.now() }), { encoding: "utf-8", mode: 0o600 });
  }

  send(event: DesktopEvent): void {
    const { window } = this;
    if (!window || Date.now() - window.seenAt > WINDOW_SILENT_MS) return;
    try {
      this.sender.send(encodeEvent(event, this.eventToken), window.port, window.address, () => {});
    } catch {
      // la interfaz es opcional (§41: EV debe funcionar sin UI)
    }
  }

  /**
   * Escucha las acciones de la interfaz (solo con token válido).
   * Los tokens se publican en ipc.json SOLO si este proceso obtuvo el puerto, para no pisar los de otro.
   */
  listen(onAction: (action: UIAction) => void, onReady?: (ok: boolean) => void): void {
    const server = dgram.createSocket("udp4");
    let listening = false;
    server.on("listening", () => {
      listening = true;
      try {
        this.writeTokenFile();
        onReady?.(true);
      } catch {
        onReady?.(false);
      }
    });
    server.on("message", (msg, rinfo) => {
      if (rinfo.address !== "127.0.0.1") return;
      const action = parseUIAction(msg, this.token);
      if (!action) return;
      const missedEvents = this.window !== null && Date.now() - this.window.seenAt > WINDOW_SILENT_MS;
      this.window = { address: rinfo.address, port: rinfo.port, seenAt: Date.now() };
      // A window that comes back after being silent needs the current state, although it did not notice
      onAction(missedEvents && action.type === "ping" ? { type: "hello" } : action);
    });
    server.on("error", () => {
      // Puerto ocupado por otro programa: EV sigue por voz y terminal, sin interfaz.
      if (!listening) onReady?.(false);
    });
    server.bind(this.port, "127.0.0.1");
    this.server = server;
  }

  close(): void {
    try { this.server?.close(); } catch { /* cerrado */ }
    try { this.sender.close(); } catch { /* cerrado */ }
    try {
      const file = path.join(this.runtimeDir, "ipc.json");
      const current = JSON.parse(fs.readFileSync(file, "utf-8")) as { token?: string };
      if (current.token === this.token) fs.rmSync(file, { force: true });
    } catch { /* sin archivo o de otra instancia */ }
  }
}
