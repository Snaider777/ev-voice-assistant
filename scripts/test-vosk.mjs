#!/usr/bin/env node
// Comprueba la voz sin micrófono: modelo Vosk, palabra de activación y voz de respuesta.
// Uso: npx tsx scripts/test-vosk.mjs   (con el micrófono: npx tsx scripts/test-mic-record.mjs)
import fs from "node:fs";
import { loadConfig } from "../src/config/index.js";
import { createTTSProvider } from "../src/providers/tts/index.js";
import { VoskWakeWordDetector } from "../src/voice/wakeword/vosk.js";

const config = loadConfig();
const modelPath = process.env.EV_VOSK_MODEL ?? "data/models/vosk-model-es-0.42";
let failed = false;
const report = (ok, text) => {
  if (!ok) failed = true;
  console.log(`${ok ? "✓" : "✗"} ${text}`);
};

report(fs.existsSync(modelPath), `Modelo Vosk en ${modelPath}. Si falta, sigue VOICE_SETUP.md`);

const detector = new VoskWakeWordDetector(config.wakeWord.phrases, config.wakeWord.sensitivity, modelPath);
for (const [text, expected] of [["Oye EV", true], ["Hola EV", true], ["Hola I V I", true], ["EV, abre GitHub", true], ["hola cómo estás", false]]) {
  const { detected } = await detector.detect(text);
  report(detected === expected, `«${text}» ${detected ? "activa a EV" : "no activa a EV"}`);
}

const tts = createTTSProvider(config, { onWarning: (message) => console.log(`  ${message}`) });
try {
  await tts.synthesize("Hola, soy EV. Esta es una prueba de voz.", { language: config.language, speed: config.tts.speed, volume: config.tts.volume });
  report(true, `Voz de respuesta: ${tts.name}${tts.name === "mock" ? " (simulada, no suena)" : ""}`);
} catch (e) {
  report(false, `Voz de respuesta (${tts.name}): ${e.message}`);
}
process.exit(failed ? 1 : 0);
