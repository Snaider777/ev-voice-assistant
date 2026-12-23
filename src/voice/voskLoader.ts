import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

/** Parts of the untyped `vosk` package that EV uses. */
export interface VoskRecognizer {
  acceptWaveform(data: Buffer, length: number): boolean;
  result(): { text: string };
  partialResult(): { partial: string };
  finalResult(): { text: string };
  reset(): void;
  setWords?(enabled: boolean): void;
  free(): void;
}
export interface VoskModel {
  free(): void;
}
export interface VoskModule {
  Model: new (modelPath: string) => VoskModel;
  Recognizer: new (options: { model: VoskModel; sampleRate: number }) => VoskRecognizer;
  setLogLevel?(level: number): void;
}

export const DEFAULT_VOSK_MODEL = "data/models/vosk-model-es-0.42";

export function voskModelPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env["EV_VOSK_MODEL"]?.trim() || DEFAULT_VOSK_MODEL);
}

/**
 * Puts `dir` first in the DLL search path. Vosk appends its folder, so another libstdc++-6.dll that comes
 * earlier in PATH (Git, MSYS2) is loaded instead and the module fails with "Win32 error 127".
 */
export function prependToPath(dir: string, env: NodeJS.ProcessEnv = process.env, delimiter: string = path.delimiter): void {
  const key = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "Path";
  const rest = (env[key] ?? "").split(delimiter).filter((p) => p && p.toLowerCase() !== dir.toLowerCase());
  env[key] = [dir, ...rest].join(delimiter);
}

/** Folder with libvosk.dll and its runtime, or null when the optional package is not installed. */
export function voskDllDir(): string | null {
  try {
    const dir = path.join(path.dirname(createRequire(import.meta.url).resolve("vosk")), "lib", "win-x86_64");
    return fs.existsSync(dir) ? dir : null;
  } catch {
    return null;
  }
}

let modulePromise: Promise<VoskModule> | null = null;
const models = new Map<string, VoskModel>();

/** The only place that imports `vosk`. A failed load can be retried. */
export function loadVosk(): Promise<VoskModule> {
  modulePromise ??= (async () => {
    const dllDir = process.platform === "win32" ? voskDllDir() : null;
    if (dllDir) prependToPath(dllDir);
    try {
      // @ts-expect-error — optional package without types
      const imported = (await import("vosk")) as unknown as VoskModule & { default?: VoskModule };
      const mod = imported.Model ? imported : imported.default!;
      try { mod.setLogLevel?.(-1); } catch { /* only affects Vosk's own log */ }
      return mod;
    } catch (e) {
      modulePromise = null;
      const missing = (e as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND";
      throw new Error(missing ? "VOSK_NOT_INSTALLED: falta el paquete opcional 'vosk'. Ejecuta: npm install vosk" : `VOSK_LOAD_FAILED: ${(e as Error).message}`);
    }
  })();
  return modulePromise;
}

/** Loads a model once and shares it: the large Spanish model takes several GB of memory. */
export async function loadVoskModel(modelPath: string = voskModelPath()): Promise<{ vosk: VoskModule; model: VoskModel }> {
  const resolved = path.resolve(modelPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`VOSK_MODEL_NOT_FOUND: no existe ${resolved}. Descárgalo como explica VOICE_SETUP.md`);
  }
  const vosk = await loadVosk();
  let model = models.get(resolved);
  if (!model) {
    model = new vosk.Model(resolved);
    models.set(resolved, model);
  }
  return { vosk, model };
}
