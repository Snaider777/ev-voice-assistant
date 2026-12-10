import dgram from "node:dgram";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Puente motor ↔ interfaz de escritorio (Electron) por UDP local con secreto compartido.
 *
 * - Al arrancar, el motor genera un token aleatorio y lo guarda en data/runtime/ipc.json
 *   (carpeta del usuario, ignorada por git). La interfaz lo lee de ahí.
 * - Todo paquete lleva `token`; los que no coinciden se descartan. Así ningún otro programa
 *   local puede dictarle órdenes a EV (antes cualquier proceso podía enviar "elimina X" + "sí").
 * - Puertos: 41234 (motor → UI, estados/eventos) y 41235 (UI → motor, órdenes de texto).
 */

export const UI_PORT = 41234;
export const ENGINE_PORT = 41235;
const MAX_COMMAND_LENGTH = 2000;

export type DesktopEvent =
  | { type: "status"; status: { state: string; isListening: boolean; activeUserId: string | null; isSpeaking?: boolean; spokenText?: string } }
  | { type: "heard"; text: string; userId: string | null }
  | { type: "response"; text: string; userId: string | null; usedTool?: string }
  | { type: "nowPlaying"; platform: "spotify" | "youtube"; title: string; artist?: string; isPlaying: boolean; shuffle?: "on" | "off" | null }
  | { type: "activity"; text: string }
  | { type: "voice"; spoken: string; state: string };

export function tokensMatch(a: unknown, b: string): boolean {
  if (typeof a !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** Valida un paquete entrante de la UI. Devuelve el texto de la orden o null. */
export function parseCommandPacket(raw: Buffer | string, token: string): string | null {
  if (raw.length > 8192) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw.toString());
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const d = data as { type?: unknown; text?: unknown; token?: unknown };
  if (d.type !== "command" || !tokensMatch(d.token, token)) return null;
  if (typeof d.text !== "string") return null;
  const text = d.text.trim();
  if (!text || text.length > MAX_COMMAND_LENGTH) return null;
  return text;
}

export class DesktopBridge {
  readonly token: string;
  private readonly sender = dgram.createSocket("udp4");
  private server: dgram.Socket | null = null;

  constructor(private readonly runtimeDir = path.resolve("data/runtime")) {
    this.token = randomBytes(24).toString("hex");
  }

  /** Escribe data/runtime/ipc.json para que la interfaz conozca el token de esta sesión. */
  writeTokenFile(): void {
    fs.mkdirSync(this.runtimeDir, { recursive: true });
    const file = path.join(this.runtimeDir, "ipc.json");
    fs.writeFileSync(file, JSON.stringify({ token: this.token, startedAt: Date.now() }), { encoding: "utf-8", mode: 0o600 });
  }

  send(event: DesktopEvent): void {
    try {
      const payload = Buffer.from(JSON.stringify({ ...event, token: this.token }));
      this.sender.send(payload, UI_PORT, "127.0.0.1");
    } catch {
      // la interfaz es opcional (§41: EV debe funcionar sin UI)
    }
  }

  /**
   * Escucha órdenes de texto de la interfaz (solo con token válido).
   * El token se publica en ipc.json SOLO si esta instancia obtuvo el puerto: una segunda instancia de EV
   * no puede pisar el token de la primera.
   */
  listen(onCommand: (text: string) => void, onReady?: (ok: boolean) => void): void {
    const server = dgram.createSocket("udp4");
    server.on("listening", () => {
      try {
        this.writeTokenFile();
        onReady?.(true);
      } catch {
        onReady?.(false);
      }
    });
    server.on("message", (msg, rinfo) => {
      if (rinfo.address !== "127.0.0.1") return;
      const text = parseCommandPacket(msg, this.token);
      if (text) onCommand(text);
    });
    server.on("error", () => {
      // Puerto ocupado (¿otra instancia de EV?): esta sigue funcionando por voz y terminal, sin interfaz.
      onReady?.(false);
    });
    server.bind(ENGINE_PORT, "127.0.0.1");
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
