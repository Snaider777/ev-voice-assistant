export * from "./types.js";
export * from "./mock.js";
export * from "./piper.js";
export * from "./windows-tts.js";

import type { AppConfig } from "../../config/index.js";
import type { TextToSpeechProvider } from "./types.js";
import { MockTTSProvider } from "./mock.js";
import { PiperTTSProvider } from "./piper.js";
import { WindowsTTSProvider } from "./windows-tts.js";

export interface TTSFactoryOptions {
  platform?: NodeJS.Platform;
  onWarning?: (message: string) => void;
}

/** Piper speaks through Windows voices when it is missing or fails. `mock` never makes a sound. */
export function createTTSProvider(config: AppConfig, options: TTSFactoryOptions = {}): TextToSpeechProvider {
  const { provider, voice } = config.tts;
  if (provider === "mock") return new MockTTSProvider();

  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    options.onWarning?.(`La voz "${provider}" solo funciona en Windows; EV responderá por escrito.`);
    return new MockTTSProvider();
  }
  const envRate = Number(process.env.EV_SPEECH_RATE ?? "2");
  const windows = new WindowsTTSProvider({ voice: voice === "default" ? undefined : voice, rate: Number.isFinite(envRate) ? envRate : 2 });
  if (provider === "windows-tts" || provider === "microsoft") return windows;
  if (provider !== "piper") options.onWarning?.(`El proveedor de voz "${provider}" no está implementado; uso Piper.`);
  return new PiperTTSProvider({ fallback: windows });
}
