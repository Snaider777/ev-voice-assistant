export * from "./types.js";
export * from "./detector.js";
export * from "./porcupine.js";
export * from "./vosk.js";

import type { AppConfig } from "../../config/index.js";
import { MockWakeWordDetector } from "./detector.js";
import { PorcupineWakeWordDetector } from "./porcupine.js";
import { VoskWakeWordDetector } from "./vosk.js";
import type { WakeWordDetector } from "./types.js";

export function createWakeWordDetector(config: AppConfig): WakeWordDetector {
  const provider = process.env["EV_WAKE_PROVIDER"] ?? "mock";
  if (provider === "porcupine") {
    try { return new PorcupineWakeWordDetector(config.wakeWord.phrases, config.wakeWord.sensitivity); } catch { /* fallback */ }
  }
  if (provider === "vosk") {
    try { return new VoskWakeWordDetector(config.wakeWord.phrases, config.wakeWord.sensitivity); } catch { /* fallback */ }
  }
  return new MockWakeWordDetector(config.wakeWord.phrases, config.wakeWord.sensitivity);
}
