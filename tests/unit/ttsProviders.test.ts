import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockTTSProvider } from "../../src/providers/tts/mock.js";
import { PiperTTSProvider } from "../../src/providers/tts/piper.js";
import { SpeechProcess } from "../../src/providers/tts/process.js";
import { scaleWavVolume, wavDuration } from "../../src/providers/tts/wav.js";
import { sapiRate, WindowsTTSProvider } from "../../src/providers/tts/windows-tts.js";
import { pcm16ToWav } from "../../src/providers/stt/whisper.js";
import { fakeProcesses, type FakeChild } from "../helpers/fakeProcess.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-tts-"));
  for (const f of ["voz_a.onnx", "voz_b.onnx", "piper.exe"]) fs.writeFileSync(path.join(dir, f), "");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const wav = (seconds: number) => Buffer.from(pcm16ToWav(Buffer.alloc(32000 * seconds, 1)));
const outputFile = (child: FakeChild) => child.args[child.args.indexOf("--output_file") + 1]!;

describe("SpeechProcess", () => {
  it("kill() really ends the process", async () => {
    const marker = path.join(dir, "marker");
    const proc = new SpeechProcess();
    const run = proc.run({
      command: process.execPath,
      args: ["-e", `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(marker)}, ""), 1200)`],
      timeoutMs: 10_000,
    });
    await new Promise((r) => setTimeout(r, 150));
    await proc.kill();
    expect(await run).toBe("cancelled");
    await new Promise((r) => setTimeout(r, 1500));
    expect(fs.existsSync(marker)).toBe(false);
  });
  it("rejects on failure and on timeout", async () => {
    const proc = new SpeechProcess();
    await expect(proc.run({ command: process.execPath, args: ["-e", "process.exit(3)"], timeoutMs: 5000 })).rejects.toThrow("3");
    await expect(proc.run({ command: process.execPath, args: ["-e", "setTimeout(()=>{},9000)"], timeoutMs: 200 })).rejects.toThrow("TTS_TIMEOUT");
  });
});

describe("PiperTTSProvider", () => {
  const piper = (spawnImpl: ReturnType<typeof fakeProcesses>["spawnImpl"]) =>
    new PiperTTSProvider({ modelPath: path.join(dir, "voz_a.onnx"), piperPath: path.join(dir, "piper.exe"), voicesDir: dir, spawnImpl, fallback: new MockTTSProvider() });

  it("stop() during synthesis prevents the playback", async () => {
    const { spawnImpl, children } = fakeProcesses();
    const tts = piper(spawnImpl);
    const result = tts.synthesize("hola");
    await vi.waitFor(() => expect(children).toHaveLength(1));
    await tts.stop();
    expect((await result).cancelled).toBe(true);
    expect(children).toHaveLength(1);
  });

  it.runIf(process.platform === "win32")("stop() during playback kills the player, and the path never goes in the command", async () => {
    const { spawnImpl, children } = fakeProcesses((c) => {
      if (c.command.endsWith("piper.exe")) {
        fs.writeFileSync(outputFile(c), wav(1));
        c.exit(0);
      }
    });
    const tts = piper(spawnImpl);
    const result = tts.synthesize("uno\ndos", { voice: "voz_b", speed: 2 });
    await vi.waitFor(() => expect(children).toHaveLength(2));
    const [synth, player] = children as [FakeChild, FakeChild];
    expect(synth.args).toContain(path.join(dir, "voz_b.onnx"));
    expect(synth.args.slice(-2)).toEqual(["--length_scale", "0.500"]);
    expect(synth.stdinText).toBe("uno dos");
    expect(player.command).toBe("powershell.exe");
    expect(player.env.EV_TTS_FILE).toBe(outputFile(synth));
    expect(player.args.join(" ")).not.toContain(outputFile(synth));
    await tts.stop();
    expect(player.killed).toBe(true);
    expect((await result).cancelled).toBe(true);
    expect(fs.existsSync(outputFile(synth))).toBe(false);
  });

  it("uses the fallback when Piper fails, and an unknown voice uses the default model", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { spawnImpl, children } = fakeProcesses((c) => c.exit(1));
    const result = await piper(spawnImpl).synthesize("hola", { voice: "Microsoft Sabina Desktop" });
    expect(children[0]!.args).toContain(path.join(dir, "voz_a.onnx"));
    expect(new TextDecoder().decode(result.audio)).toContain("MOCK_AUDIO");
    vi.restoreAllMocks();
  });
});

describe("WindowsTTSProvider", () => {
  it("sends text and voice through variables and applies speed and volume", async () => {
    const { spawnImpl, children } = fakeProcesses((c) => c.exit(0));
    const text = "hola'; Remove-Item C:\\";
    const res = await new WindowsTTSProvider({ rate: 0, spawnImpl }).synthesize(text, { voice: "Voz A", speed: 3, volume: 0.4 });
    const script = children[0]!.args.at(-1)!;
    expect(script).not.toContain("Remove-Item");
    expect(children[0]!.env).toMatchObject({ EV_TTS_TEXT: text, EV_TTS_VOICE: "Voz A" });
    expect(script).toContain("$synth.Rate = 10;");
    expect(script).toContain("$synth.Volume = 40;");
    expect(res.played).toBe(true);
  });
  it("stop() kills the voice", async () => {
    const { spawnImpl, children } = fakeProcesses();
    const tts = new WindowsTTSProvider({ spawnImpl });
    const result = tts.synthesize("hola");
    await tts.stop();
    expect(children[0]!.killed).toBe(true);
    expect(await result).toMatchObject({ cancelled: true, played: false });
  });
  it("speed 1 keeps the configured rate", () => {
    expect([sapiRate(2), sapiRate(0, 1 / 3), sapiRate(8, 4)]).toEqual([2, -10, 10]);
  });
});

it("WAV duration and volume", () => {
  const w = Buffer.from(pcm16ToWav(Buffer.from(new Int16Array([1000, -1000]).buffer)));
  expect(wavDuration(wav(2))).toBeCloseTo(2);
  expect(scaleWavVolume(w, 0.5)).toBe(true);
  expect([w.readInt16LE(44), w.readInt16LE(46)]).toEqual([500, -500]);
  expect(wavDuration(Buffer.from("no es audio"))).toBeNull();
});
