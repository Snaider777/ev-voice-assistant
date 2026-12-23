import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { pcm16ToWav, WhisperServerSTT } from "../../src/providers/stt/whisper.js";
import { UtteranceBuffer } from "../../src/voice/utteranceBuffer.js";

describe("pcm16ToWav", () => {
  it("genera cabecera WAV PCM16 16 kHz mono correcta", () => {
    const pcm = new Uint8Array(3200);
    const wav = Buffer.from(pcm16ToWav(pcm));
    expect(wav.length).toBe(44 + 3200);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(3200);
  });
});

describe("WhisperServerSTT", () => {
  const okFetch = (text: string) =>
    vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith("/inference")
        ? new Response(JSON.stringify({ text }), { status: 200 })
        : new Response("ok", { status: 200 }),
    ) as unknown as typeof fetch;

  it("reutiliza un servidor ya activo y transcribe", async () => {
    const fetchImpl = okFetch(" Pon mi playlist en aleatorio.\n");
    const spawnImpl = vi.fn();
    const stt = new WhisperServerSTT({ fetchImpl, spawnImpl: spawnImpl as never });
    expect(await stt.start()).toBe(true);
    expect(spawnImpl).not.toHaveBeenCalled();
    const text = await stt.transcribePcm(new Uint8Array(16000 * 2));
    expect(text).toBe("Pon mi playlist en aleatorio.");
  });

  it("devuelve null con audio demasiado corto o si no está listo", async () => {
    const stt = new WhisperServerSTT({ fetchImpl: okFetch("hola") });
    expect(await stt.transcribePcm(new Uint8Array(32000))).toBeNull(); // no iniciado
    await stt.start();
    expect(await stt.transcribePcm(new Uint8Array(100))).toBeNull(); // < 0.3 s
  });

  it("reintenta una vez y devuelve null si el servidor falla", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (!String(url).endsWith("/inference")) return new Response("ok", { status: 200 });
      calls++;
      throw new Error("ECONNABORTED");
    }) as unknown as typeof fetch;
    const stt = new WhisperServerSTT({ fetchImpl, log: () => {} });
    await stt.start();
    expect(await stt.transcribePcm(new Uint8Array(32000))).toBeNull();
    expect(calls).toBe(2);
  });

  it("arranca el proceso sin shell, solo en 127.0.0.1, si no hay servidor", async () => {
    let up = false;
    const fetchImpl = vi.fn(async () => {
      if (!up) throw new Error("down");
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const child = Object.assign(new EventEmitter(), { killed: false, kill: vi.fn() });
    const spawnImpl = vi.fn(() => {
      setTimeout(() => (up = true), 50);
      return child;
    });
    const stt = new WhisperServerSTT({
      fetchImpl,
      spawnImpl: spawnImpl as never,
      serverPath: "package.json", // existe: simula instalación
      modelPath: "package.json",
      startupTimeoutMs: 3000,
    });
    expect(await stt.start()).toBe(true);
    const [, args, opts] = spawnImpl.mock.calls[0] as unknown as [string, string[], { shell: boolean }];
    expect(opts.shell).toBe(false);
    expect(args[args.indexOf("--host") + 1]).toBe("127.0.0.1");
    await stt.stop();
    expect(child.kill).toHaveBeenCalled();
  });

  it("no arranca si faltan los archivos", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("down"); }) as unknown as typeof fetch;
    const spawnImpl = vi.fn();
    const stt = new WhisperServerSTT({ fetchImpl, spawnImpl: spawnImpl as never, serverPath: "no-existe.exe", modelPath: "no.bin" });
    expect(await stt.start()).toBe(false);
    expect(spawnImpl).not.toHaveBeenCalled();
  });
});

describe("WhisperServerSTT con una ruta equivocada", () => {
  const down = vi.fn(async () => { throw new Error("down"); }) as unknown as typeof fetch;
  it("una carpeta no cuenta como programa instalado", async () => {
    const spawnImpl = vi.fn();
    const stt = new WhisperServerSTT({ fetchImpl: down, spawnImpl: spawnImpl as never, serverPath: "src", modelPath: "package.json" });
    expect(stt.isInstalled()).toBe(false);
    expect(await stt.start()).toBe(false);
    expect(spawnImpl).not.toHaveBeenCalled();
  });
  it("un archivo que no es un programa tampoco falla sin control", async () => {
    const log: string[] = [];
    const stt = new WhisperServerSTT({
      fetchImpl: down,
      spawnImpl: (() => { throw new Error("spawn EFTYPE"); }) as never,
      serverPath: "package.json", modelPath: "package.json", log: (m) => log.push(m),
    });
    expect(await stt.start()).toBe(false);
    expect(log.join(" ")).toContain("EFTYPE");
  });
  it("un programa que no se puede abrir no cierra EV: queda Vosk", async () => {
    const log: string[] = [];
    const child = Object.assign(new EventEmitter(), { killed: false, kill: vi.fn() });
    const stt = new WhisperServerSTT({
      fetchImpl: down,
      spawnImpl: (() => { setTimeout(() => child.emit("error", new Error("spawn ENOENT")), 5); return child; }) as never,
      serverPath: "package.json", modelPath: "package.json", startupTimeoutMs: 10_000, log: (m) => log.push(m),
    });
    expect(await stt.start()).toBe(false);
    expect(log.join(" ")).toContain("ENOENT");
    expect(stt.isReady()).toBe(false);
  });
});

describe("UtteranceBuffer", () => {
  it("reset() olvida también lo que sonó antes de la orden", () => {
    const buf = new UtteranceBuffer(100, 100);
    buf.push(Buffer.from([1, 2]));
    buf.reset();
    buf.push(Buffer.from([3, 4]));
    buf.begin();
    expect([...buf.take()]).toEqual([3, 4]);
  });
  it("incluye el pre-roll al comenzar y reinicia tras take()", () => {
    const buf = new UtteranceBuffer(4, 100);
    buf.push(Buffer.from([1, 2]));
    buf.push(Buffer.from([3, 4]));
    buf.push(Buffer.from([5, 6])); // pre-roll máx 4 bytes → descarta [1,2]
    buf.begin();
    buf.push(Buffer.from([7, 8]));
    expect([...buf.take()]).toEqual([3, 4, 5, 6, 7, 8]);
    expect(buf.isActive()).toBe(false);
  });
  it("respeta el máximo de bytes", () => {
    const buf = new UtteranceBuffer(0, 4);
    buf.begin();
    buf.push(Buffer.from([1, 2, 3]));
    buf.push(Buffer.from([4, 5, 6]));
    expect(buf.take().length).toBe(3);
  });
});
