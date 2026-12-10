export * from "./types.js";
export * from "./mock.js";
export * from "./whisper.js";
export * from "./vosk.js";

import type { AppConfig } from "../../config/index.js";
import type { SpeechRecognitionProvider } from "./types.js";
import { MockSTTProvider } from "./mock.js";
import { WhisperServerSTT } from "./whisper.js";
import { VoskSTTProvider } from "./vosk.js";

export function createSTTProvider(config: AppConfig): SpeechRecognitionProvider {
  switch (config.stt.provider) {
    case "mock":
      return new MockSTTProvider();
    case "vosk":
      return new VoskSTTProvider();
    case "whisper":
    case "faster-whisper":
      // whisper-server local (ver src/providers/stt/whisper.ts); requiere llamar start()
      return new WhisperServerSTT();
    default:
      if (process.env["EV_STT_PROVIDER"] === "vosk") return new VoskSTTProvider();
      return new MockSTTProvider();
  }
}
