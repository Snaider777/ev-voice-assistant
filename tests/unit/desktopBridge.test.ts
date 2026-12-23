import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import dgram from "node:dgram";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DesktopBridge, encodeEvent, MAX_EVENT_BYTES, parseCommandPacket, parseUIAction, tokensMatch, type DesktopEvent } from "../../src/ui/desktopBridge.js";

describe("DesktopBridge — validación de paquetes de la interfaz", () => {
  const token = "a".repeat(48);
  const pkt = (o: unknown) => Buffer.from(JSON.stringify(o));

  it("acepta una orden con el token correcto", () => {
    expect(parseCommandPacket(pkt({ type: "command", token, text: "  pon mi playlist  " }), token)).toBe("pon mi playlist");
  });
  it.each([
    ["sin token", { type: "command", text: "elimina notas.txt" }],
    ["token incorrecto", { type: "command", token: "b".repeat(48), text: "sí" }],
    ["tipo distinto", { type: "status", token, text: "hola" }],
    ["texto vacío", { type: "command", token, text: "   " }],
    ["texto no string", { type: "command", token, text: 42 }],
    ["texto demasiado largo", { type: "command", token, text: "x".repeat(2001) }],
  ])("rechaza: %s", (_name, obj) => {
    expect(parseCommandPacket(pkt(obj), token)).toBeNull();
  });
  it("rechaza JSON inválido y paquetes enormes", () => {
    expect(parseCommandPacket(Buffer.from("{no json"), token)).toBeNull();
    expect(parseCommandPacket(Buffer.alloc(9000, 32), token)).toBeNull();
  });
  it("tokensMatch compara en tiempo constante y exige misma longitud", () => {
    expect(tokensMatch(token, token)).toBe(true);
    expect(tokensMatch("abc", token)).toBe(false);
    expect(tokensMatch(undefined, token)).toBe(false);
  });
});

describe("DesktopBridge — acciones y eventos nuevos", () => {
  const token = "a".repeat(48);
  const parse = (o: object) => parseUIAction(Buffer.from(JSON.stringify({ token, ...o })), token);

  it.each([
    { type: "command", text: "hola" },
    { type: "confirm", id: "q1", accept: false },
    { type: "stop" },
    { type: "pause", paused: true },
    { type: "query", topic: "memory" },
    { type: "delete", topic: "notes", id: "n1" },
    { type: "hello" },
    { type: "ping" },
    { type: "shutdown" },
  ])("acepta $type y descarta los campos de más", (action) => {
    expect(parse({ ...action, userId: "sam", extra: 1 })).toEqual(action);
  });
  it.each([
    { type: "confirm", id: "q1" },
    { type: "confirm", id: "q1", accept: "true" },
    { type: "confirm", id: "x".repeat(101), accept: true },
    { type: "pause", paused: 1 },
    { type: "query", topic: "passwords" },
    { type: "query", topic: "__proto__" },
    { type: "delete", topic: "memory", id: "" },
    { type: "delete", id: "n1" },
    { type: "borrar" },
    {},
  ])("rechaza %j", (action) => {
    expect(parse(action)).toBeNull();
  });
  it("un token con tildes del mismo largo se rechaza sin lanzar error", () => {
    expect(tokensMatch("ñ".repeat(48), token)).toBe(false);
    expect(parse({ type: "stop", token: "ñ".repeat(48) })).toBeNull();
    expect(parseUIAction("null", token)).toBeNull();
  });
  it("todo evento cabe en un datagrama y lleva el token", () => {
    const long = "ñ\n".repeat(60_000);
    const events: DesktopEvent[] = [
      { type: "response", text: long, userId: "alex" },
      { type: "status", status: { state: "speaking", isListening: true, activeUserId: null, spokenText: long } },
      { type: "confirmation", userId: "alex", pending: { id: "q", message: long, expiresAt: 1 } },
      { type: "snapshot", topic: "notes", userId: "alex", items: Array.from({ length: 2000 }, (_, i) => ({ id: `n${i}`, text: long.slice(0, 900) })) },
    ];
    for (const e of events) {
      const out = encodeEvent(e, token);
      expect(out.length).toBeLessThanOrEqual(MAX_EVENT_BYTES);
      expect(JSON.parse(out.toString())).toMatchObject({ type: e.type, token });
    }
    const items = (JSON.parse(encodeEvent(events[3]!, token).toString()) as { items: Array<{ id: string }> }).items;
    expect(items.length).toBeGreaterThan(20);
    expect(items[0]!.id).toBe("n0");
  });
});

describe("DesktopBridge — a quién le habla el motor", () => {
  let dir: string;
  let bridge: DesktopBridge;
  let window: dgram.Socket;
  let port: number;
  let received: Array<Record<string, unknown>>;
  const actions: string[] = [];

  const bind = (socket: dgram.Socket, at = 0) => new Promise<number>((r) => socket.bind(at, "127.0.0.1", () => r(socket.address().port)));
  const say = (action: object) => new Promise((r) => window.send(JSON.stringify(action), port, "127.0.0.1", r));
  const settle = () => new Promise((r) => setTimeout(r, 40));

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-bridge-"));
    const probe = dgram.createSocket("udp4");
    port = await bind(probe);
    await new Promise<void>((r) => probe.close(() => r()));
    window = dgram.createSocket("udp4");
    received = [];
    actions.length = 0;
    window.on("message", (m) => received.push(JSON.parse(m.toString())));
    await bind(window);
    bridge = new DesktopBridge(dir, port);
    await new Promise((r) => bridge.listen((a) => actions.push(a.type), r));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    bridge.close();
    window.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("guarda dos secretos distintos y nunca envía el de las órdenes", async () => {
    const file = JSON.parse(fs.readFileSync(path.join(dir, "ipc.json"), "utf-8"));
    expect(file).toMatchObject({ token: bridge.token, eventToken: bridge.eventToken, pid: process.pid });
    expect(file.token).not.toBe(file.eventToken);
    await say({ type: "hello", token: file.token });
    await vi.waitFor(() => expect(actions).toEqual(["hello"]));
    bridge.send({ type: "activity", text: "hola" });
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({ type: "activity", text: "hola", token: file.eventToken });
    // With what travels in the events nobody can give orders
    await say({ type: "command", text: "sí", token: received[0]!.token });
    await settle();
    expect(actions).toEqual(["hello"]);
  });

  it("no envía nada hasta un paquete válido, y deja de hacerlo si la ventana calla", async () => {
    bridge.send({ type: "activity", text: "uno" });
    await say({ type: "hello", token: "x".repeat(48) });
    await settle();
    bridge.send({ type: "activity", text: "dos" });
    await say({ type: "ping", token: bridge.token });
    await vi.waitFor(() => expect(actions).toEqual(["ping"]));
    bridge.send({ type: "activity", text: "tres" });
    await vi.waitFor(() => expect(received.map((e) => e.text)).toEqual(["tres"]));
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
    bridge.send({ type: "activity", text: "cuatro" });
    await settle();
    expect(received).toHaveLength(1);
    // It comes back without knowing that it missed something: that counts as opening again
    await say({ type: "ping", token: bridge.token });
    await vi.waitFor(() => expect(actions).toEqual(["ping", "hello"]));
    await say({ type: "ping", token: bridge.token });
    await vi.waitFor(() => expect(actions).toEqual(["ping", "hello", "ping"]));
  });
});
