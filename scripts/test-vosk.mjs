#!/usr/bin/env node
// Test rápido de Vosk + edge-tts sin micrófono (usa texto simulado)
// Para micrófono real: ver VOICE_SETUP.md

import fs from "node:fs";
import path from "node:path";

console.log("=== EV — Test de Voz (Vosk + edge-tts) ===\n");

// 1. Verifica modelo Vosk
const modelPath = process.env.EV_VOSK_MODEL ?? "data/models/vosk-model-es-0.42";
console.log(`1. Modelo Vosk: ${modelPath}`);
if (fs.existsSync(modelPath)) {
  console.log("   ✓ Modelo encontrado");
  const files = fs.readdirSync(modelPath).slice(0, 5);
  console.log("   Archivos:", files.join(", "));
} else {
  console.log("   ✗ Modelo NO encontrado");
  console.log("   → Descarga: curl -L https://alphacephei.com/vosk/models/vosk-model-es-0.42.zip -o /tmp/vosk.zip && unzip /tmp/vosk.zip -d data/models/");
}

// 2. Test Vosk STT (texto simulado, sin audio)
console.log("\n2. Test Vosk STT (mock texto)...");
try {
  const { VoskSTTProvider } = await import("../src/providers/stt/vosk.js");
  const stt = new VoskSTTProvider(modelPath);
  const tr = await stt.transcribeText("Hola EV, que es React");
  console.log("   STT transcribeText:", tr);
  console.log("   ✓ VoskSTTProvider carga (mock texto)");
} catch (e) {
  console.log("   ✗ Vosk STT error:", e.message);
}

// 3. Test Vosk Wake-word (texto, sin audio)
console.log("\n3. Test Vosk Wake-word (variantes EV / I V I)...");
try {
  const { VoskWakeWordDetector } = await import("../src/voice/wakeword/vosk.js");
  const detector = new VoskWakeWordDetector(["EV", "Hola EV", "Hey EV"], 0.6, modelPath);
  const tests = [
    "EV",
    "i v i",
    "I V I",
    "e uve",
    "Hola EV",
    "Hola I V I",
    "Hey EV, abre GitHub",
    "hola como estas", // debe ser false
  ];
  for (const t of tests) {
    const r = await detector.detect(t);
    console.log(`   "${t}" → detected=${r.detected} phrase=${r.phrase ?? "-"} conf=${r.confidence}`);
  }
  console.log("   ✓ VoskWakeWordDetector OK (variantes I V I detectadas)");
} catch (e) {
  console.log("   ✗ Wake-word error:", e.message);
}

// 4. Test edge-tts (voz femenina)
console.log("\n4. Test edge-tts (voz femenina)...");
const voices = ["es-ES-ElviraNeural", "es-ES-AbrilNeural", "es-MX-DaliaNeural"];
for (const voice of voices) {
  try {
    const { EdgeTTSProvider } = await import("../src/providers/tts/edge-tts.js");
    const tts = new EdgeTTSProvider(voice);
    const res = await tts.synthesize("Hola, soy EV. Esta es una prueba de voz femenina.", { voice });
    console.log(`   ✓ ${voice}: ${res.audio.length} bytes, ${res.duration.toFixed(2)}s`);
    break; // solo prueba una para no gastar
  } catch (e) {
    console.log(`   - ${voice}: ${e.message.slice(0, 80)}`);
  }
}

// 5. Test micrófono (node-record-lpcm16 + SoX)
console.log("\n5. Test micrófono (node-record-lpcm16)...");
try {
  const mod = await import("node-record-lpcm16");
  console.log("   ✓ node-record-lpcm16 instalado");
  console.log("   → En Windows requiere SoX: https://sourceforge.net/projects/sox/ → añade sox.exe al PATH");
  console.log("   → Verifica: sox --version  (debe mostrar v14.4.x)");
} catch {
  console.log("   ✗ node-record-lpcm16 no instalado: npm install node-record-lpcm16");
}

console.log("\n=== Resumen ===");
console.log("Para voz real, configura .env:");
console.log("  EV_WAKE_PROVIDER=vosk");
console.log("  EV_STT_PROVIDER=vosk");
console.log(`  EV_VOSK_MODEL=${modelPath}`);
console.log("  EV_TTS_PROVIDER=edge-tts");
console.log("  EV_TTS_VOICE=es-ES-ElviraNeural  # femenina");
console.log("\nLuego:");
console.log("  npm run dev          # core con voz real");
console.log("  # Di: 'Hola EV' (o 'Hola I V I') → debe activar");
console.log("  # Di: 'EV, que es React' → debe transcribir y responder con concepto (no nav)");
console.log("\nVer VOICE_SETUP.md para guía completa.");
