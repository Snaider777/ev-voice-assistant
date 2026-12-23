#!/usr/bin/env node
// Test de micrófono real: graba 4s, transcribe con Vosk, responde con la voz de Windows
import fs from "node:fs";

console.log("=== EV — Test micrófono real (4s) ===\n");
console.log("Habla claro a 20cm del micrófono. Di: 'Hola I V I, que es React'\n");

const modelPath = process.env.EV_VOSK_MODEL ?? "data/models/vosk-model-es-0.42";
if (!fs.existsSync(modelPath)) {
  console.error(`✗ Modelo no encontrado: ${modelPath}`);
  process.exit(1);
}
console.log(`✓ Modelo: ${modelPath}`);

// Verifica SoX
try {
  const { execSync } = await import("node:child_process");
  const ver = execSync("sox --version", { encoding: "utf-8" }).trim();
  console.log(`✓ SoX: ${ver}`);
} catch {
  console.error("✗ SoX no encontrado en PATH. Reinstala y añade C:\\Program Files (x86)\\sox-14-4-2\\ al PATH");
  process.exit(1);
}

// Carga Vosk y Windows TTS nativo
let VoskSTT, WindowsTTS, Microphone;
try {
  VoskSTT = (await import("../src/providers/stt/vosk.js")).VoskSTTProvider;
  WindowsTTS = (await import("../src/providers/tts/windows-tts.js")).WindowsTTSProvider;
  Microphone = (await import("../src/voice/microphone.js")).Microphone;
} catch (e) {
  console.error("✗ Import falló:", e.message);
  process.exit(1);
}

const stt = new VoskSTT(modelPath);
const tts = new WindowsTTS();
const mic = new Microphone();

let chunks = [];
let done = false;

console.log("\n● Grabando 4s con dispositivo PREDETERMINADO (ignora AUDIODEV en Windows)...");
console.log("   → SoX usará: -t waveaudio default (tu micrófono USB ya es el predeterminado en mmsys.cpl)\n");
console.log("   DI AHORA, claro y a 20cm: 'Hola I V I, que es React'\n");

mic.on("data", (chunk) => {
  if (!done) {
    chunks.push(Buffer.from(chunk));
    process.stdout.write(`.`); // feedback visual por chunk
  }
});
mic.on("error", (e) => console.error("\nMic error:", e.message));

await mic.start();
await new Promise((r) => setTimeout(r, 4000));
await mic.stop();
done = true;
console.log("");

const audio = Buffer.concat(chunks);
console.log(`✓ Grabado: ${audio.length} bytes (${(audio.length/32000).toFixed(1)}s) — ${audio.length > 5000 ? "OK bytes reales" : "SOSPECHOSO (posible silencio)"}`);

if (audio.length < 1000) {
  console.error("✗ Audio muy corto — verifica micrófono en Configuración → Sonido → Entrada y que no esté silenciado");
  console.error("  Prueba directa: sox -t waveaudio default --no-show-progress --rate 16000 --channels 1 --encoding signed-integer --bits 16 --type wav test.wav trim 0 2 && sox --info test.wav");
  process.exit(1);
}

// Transcribe con Vosk
console.log("\n→ Transcribiendo con Vosk...");
try {
  // Vosk espera PCM 16kHz, node-record-lpcm16 ya da WAV con header — quitamos header 44 bytes si es WAV
  let pcm = audio;
  if (audio.slice(0,4).toString() === "RIFF") {
    pcm = audio.subarray(44);
    console.log(`  (quitado header WAV, PCM: ${pcm.length} bytes)`);
  }
  const tr = await stt.transcribe(new Uint8Array(pcm));
  console.log(`✓ Transcripción: "${tr.text}" (lang=${tr.language}, conf=${tr.confidence})`);

  // Wake-word check
  const { VoskWakeWordDetector } = await import("../src/voice/wakeword/vosk.js");
  const wake = new VoskWakeWordDetector(["EV","Hola EV"], 0.6, modelPath);
  const wd = await wake.detect(tr.text);
  console.log(`  Wake-word: detected=${wd.detected} phrase=${wd.phrase ?? "-"} conf=${wd.confidence}`);

  // TTS con Windows nativo (System.Speech)
  console.log("\n→ Sintetizando con Windows TTS nativo...");
  try {
    const res = await tts.synthesize(`Escuché: ${tr.text}`, {});
    console.log(`✓ TTS Windows: "${res.text.slice(0, 60)}" voz=${res.voice} (sonó por altavoces)`);
  } catch (e) {
    console.log(`  ✗ TTS Windows: ${e.message.slice(0,120)}`);
  }

  console.log("\n=== FIN — Si viste transcripción correcta, el pipeline Vosk está listo ===");
  console.log("Ahora prueba el flujo completo:");
  console.log("  1. Configura .env: EV_WAKE_PROVIDER=vosk, EV_STT_PROVIDER=vosk, EV_TTS_PROVIDER=windows-tts");
  console.log("  2. npx tsx src/index.ts  (no npm run dev, para evitar batch)");
  console.log("  3. Di: 'Hola I V I' → debe activar");
  console.log("  4. Di: 'Hola I V I, que es React detallado' → debe responder concepto (no nav) y hablar con voz Windows");

} catch (e) {
  console.error("✗ Transcripción falló:", e.message);
  console.error(e.stack?.slice(0,500));
}
