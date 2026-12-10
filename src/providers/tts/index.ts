export * from "./types.js";
export * from "./mock.js";
export * from "./piper.js";
export * from "./windows-tts.js";

import type { AppConfig } from "../../config/index.js";
import type { TextToSpeechProvider } from "./types.js";
import { MockTTSProvider } from "./mock.js";
import { PiperTTSProvider } from "./piper.js";
import { WindowsTTSProvider } from "./windows-tts.js";

export function createTTSProvider(config: AppConfig): TextToSpeechProvider {
  // Fallback encadenado: intenta el provider pedido, luego windows-tts (local), luego mock
  const winFallback = (): TextToSpeechProvider => {
    if (process.platform === "win32") {
      try { return new WindowsTTSProvider(); } catch {}
    }
    return new MockTTSProvider();
  };

  // Lee el provider desde env primero (tiene prioridad sobre config.tts.provider)
  const envProvider = process.env["EV_TTS_PROVIDER"] ?? config.tts.provider;

  switch (envProvider) {
    case "mock":
      return new MockTTSProvider();

    case "piper":
      try { return new PiperTTSProvider(); } catch { return winFallback(); }

    case "windows-tts":
      try { return new WindowsTTSProvider("Microsoft Sabina Desktop", Number(process.env.EV_SPEECH_RATE ?? "2")); } catch { return new MockTTSProvider(); }

    default:
      // Auto / fallback: intentar Piper si está configurado, si no windows-tts (Sabina local)
      try { return new PiperTTSProvider(); } catch {}
      if (process.platform === "win32") {
        try { return new WindowsTTSProvider("Microsoft Sabina Desktop", 2); } catch {}
      }
      return new MockTTSProvider();
  }
}

