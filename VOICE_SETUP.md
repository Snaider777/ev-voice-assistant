# VOICE_SETUP — EV voz real (Windows)

Este proyecto ya funciona con **mocks** (CI sin hardware). Para voz real, cambia 3 providers vía `.env`. Todo es **local-first** cuando es posible.

## Resumen rápido

| Componente | Mock (default) | Real local (recomendado) | Cloud alternativo |
|------------|----------------|--------------------------|-------------------|
| **Wake-word** | `MockWakeWordDetector` (heurística texto) | **Porcupine** (`@picovoice/porcupine-node`) o **openWakeWord** | — |
| **STT** | `MockSTTProvider` | **whisper.cpp** (`whisper-node`) o **@xenova/transformers** WASM | OpenAI Whisper API |
| **TTS** | `MockTTSProvider` | **Piper** (`piper.exe` + `.onnx`) | **EdgeTTS** (`edge-tts`) gratis |

Cambia en `.env`:

```ini
EV_WAKE_PROVIDER=porcupine   # o mock
PICOVOICE_ACCESS_KEY=...     # solo porcupine
EV_STT_PROVIDER=whisper      # o mock
EV_WHISPER_MODEL=data/models/ggml-base.bin
EV_TTS_PROVIDER=piper        # o mock / edge-tts
EV_TTS_VOICE=data/piper/voices/es_ES-sharvard-medium.onnx
```

Luego `npm run dev` ya usa los reales (factories en `src/providers/*`).

---

## 1) Wake-word — Porcupine (local, <500ms)

**Por qué:** “EV” es corto y da falsos positivos; Porcupine es el más preciso local con sensibilidad configurable.

**Instalación:**

```bash
npm install @picovoice/porcupine-node
```

1. Crea cuenta gratis en https://console.picovoice.ai/ → copia `AccessKey`
2. En `.env`:

```ini
EV_WAKE_PROVIDER=porcupine
PICOVOICE_ACCESS_KEY=tu_access_key
EV_WAKE_WORDS=EV,Hola EV,Hey EV
EV_WAKE_WORD_SENSITIVITY=0.6
```

3. (Opcional) Entrena “EV” custom: Picovoice Console → Porcupine → Train keyword → descarga `EV_es_windows.ppn` a `data/wakeword/EV.ppn` y `Hola-EV_es_windows.ppn` a `data/wakeword/Hola-EV.ppn`.

**Alternativa sin clave — openWakeWord (100% local, sin cloud):**

```bash
pip install openwakeword
# o: npm install openwakeword  (si existe binding)
# Modelo: data/wakeword/ev.tflite
```

En `src/voice/wakeword/porcupine.ts:1` cambia `EV_WAKE_PROVIDER=openwakeword` y apunta al `.tflite`.

**Prueba sin micrófono (ya funciona):**

```ts
import { PorcupineWakeWordDetector } from "./src/voice/wakeword/porcupine.js";
const d = new PorcupineWakeWordDetector(["EV","Hola EV"], 0.6);
await d.detect("Hola EV, abre GitHub"); // → {detected:true, phrase:"Hola EV"}
```

**Prueba con micrófono real** (cuando conectes `node-record-lpcm16`):

```ts
// El VoicePipeline ya maneja AudioBuffer 16kHz PCM
await pipeline.handleAudio(pcmBuffer);
```

Si ves falsos positivos con “EV”, sube `EV_WAKE_WORD_SENSITIVITY=0.7` y usa “Hola EV” como confirmación (§18).

---

## 2) STT — Whisper (local, GPU) ✅ instalado

EV usa **dos motores a la vez**:

- **Vosk** (`data/models/vosk-model-es-0.42`) escucha en tiempo real: detecta "Oye EV" y el final de cada frase.
- **Whisper large-v3-turbo** (whisper.cpp con CUDA, en una GPU NVIDIA local) re-transcribe cada orden con mucha más precisión
  (~0.3–1 s por orden). Si Whisper no está disponible, EV sigue funcionando solo con Vosk.

Archivos (ya descargados y verificados con SHA-256, ~1.8 GB en total):

| Archivo | Origen |
|---|---|
| `data/models/whisper/bin/Release/whisper-server.exe` (+ DLL CUDA 12.4) | GitHub oficial `ggml-org/whisper.cpp`, release `b5454`, `whisper-bin-win-cuda-12.4.0-x64.zip` |
| `data/models/whisper/ggml-large-v3-turbo-q5_0.bin` | Hugging Face `ggerganov/whisper.cpp` |

EV arranca `whisper-server` solo (escucha únicamente en `127.0.0.1:8178`), y lo cierra al salir. El audio nunca se guarda en disco.

Variables opcionales en `.env`:

```ini
EV_WHISPER_REFINE=true          # false = usar solo Vosk
EV_WHISPER_PORT=8178
EV_WHISPER_SERVER=data/models/whisper/bin/Release/whisper-server.exe
EV_WHISPER_MODEL=data/models/whisper/ggml-large-v3-turbo-q5_0.bin
EV_DEBUG_VOICE=true             # muestra lo que oyó Vosk y lo que corrigió Whisper
```

Correcciones propias de palabras: `config/voice-corrections.json` (ver `docs/VOICE_COMMANDS_GUIDE.md`).

---

## 3) TTS — Piper (local, rápido, voz original)

**Piper es la recomendada** — no clona voz de actor, es original y configurable (§20).

**Instalación binario (Windows):**

1. Descarga de https://github.com/rhasspy/piper/releases → `piper_windows_amd64.zip`
2. Descomprime a `data/piper/piper.exe`
3. Descarga voz española (ej. `es_ES-sharvard-medium`):

```bash
mkdir -p data/piper/voices
curl -L https://huggingface.co/rhasspy/piper-voices/resolve/main/es/es_ES/sharvard/medium/es_ES-sharvard-medium.onnx -o data/piper/voices/es_ES-sharvard-medium.onnx
curl -L https://huggingface.co/rhasspy/piper-voices/resolve/main/es/es_ES/sharvard/medium/es_ES-sharvard-medium.onnx.json -o data/piper/voices/es_ES-sharvard-medium.onnx.json
```

`.env`:

```ini
EV_TTS_PROVIDER=piper
EV_TTS_VOICE=data/piper/voices/es_ES-sharvard-medium.onnx
# Opcional: velocidad/tono por usuario (ya en UserPreferences.speechRate)
EV_SPEECH_RATE=1.0
```

**Alternativa npm (sin binario):**

```bash
npm install piper-tts
# Usa misma voz .onnx
```

**Alternativa cloud rápida (gratis, sin local):**

```bash
npm install edge-tts
# En .env: EV_TTS_PROVIDER=edge-tts
# Usa voces Microsoft Edge, no requiere modelo local
```

**Prueba:**

```ts
import { PiperTTSProvider } from "./src/providers/tts/piper.js";
const tts = new PiperTTSProvider();
const wav = await tts.synthesize("Hola Álex, soy EV.", { voice: "es_ES-sharvard-medium", speed: 1.0 });
await tts.stop(); // para interrupción "EV, para"
```

La pronunciación `Alex→Álex` ya se aplica en `PronunciationDictionary:1` solo a `spokenText`, no a UI/DB (§17).

---

## 4) Probar flujo completo de voz (cuando tengas micrófono)

```bash
npm run dev
# En otra terminal, con el core corriendo:
# Habla: "Hola EV" → debe pasar a listening (VoicePipeline state)
# Habla: "EV, soy Alex" → debe cambiar a Alex y decir "Entendido, Álex..."
# Habla: "Hola EV, busca información sobre React" → debe responder con definición (no nav)
# Interrupción: mientras habla, di "EV, para" → debe cortar TTS inmediatamente
```

Si el flujo completo con mocks ya te funciona, solo cambia `.env` a los providers reales y reinicia:

```bash
EV_WAKE_PROVIDER=porcupine
EV_STT_PROVIDER=whisper
EV_TTS_PROVIDER=piper
npm run dev
```

Los factories `src/providers/stt/index.ts:1` y `src/voice/wakeword/index.ts:1` ya eligen real si `EV_*` está seteado, o mock si no.

---

## 5) Troubleshooting Windows

- **better-sqlite3 / whisper-node fallan con `node-gyp`:** instala Visual Studio Build Tools (https://visualstudio.microsoft.com/visual-cpp-build-tools/) y marca “Desktop development with C++”. Alternativa: usa `@xenova/transformers` y `edge-tts` que no requieren compilación.
- **Porcupine “no key”:** asegura `PICOVOICE_ACCESS_KEY` en `.env` y reinicia. Sin clave, el detector cae a mock y verás `[WARN] PORCUPINE_NO_KEY`.
- **Piper sin voz:** verifica que `es_ES-sharvard-medium.onnx` + `.json` estén ambos en `data/piper/voices/`.
- **Falsos positivos “EV”:** sube `EV_WAKE_WORD_SENSITIVITY` a `0.7` y usa siempre “Hola EV” (más largo → más confianza). La implementación ya filtra `sevilla` etc. (`src/voice/wakeword/detector.ts:1`).
- **Permiso micrófono:** Windows → Configuración → Privacidad → Micrófono → permitir a la app/Electron.

¿Dudas? Abre un issue con tu `.env` (sin claves) + `npm test` log.
