# Voz real en Windows

EV funciona por texto sin instalar nada de esto. Para hablarle hacen falta cuatro piezas, todas locales: el audio del micrófono no sale de la PC ni se guarda en disco.

| Pieza | Para qué | Obligatoria |
|---|---|---|
| **SoX** | Captura el micrófono | Sí |
| **Vosk** | Oye "Oye EV" y detecta el final de cada frase | Sí |
| **Whisper** (whisper.cpp) | Vuelve a transcribir cada orden con más precisión | No. Sin él, EV usa solo Vosk |
| **Piper** | Voz de EV | No. Sin él, EV usa las voces de Windows |

## 1. SoX

Instala SoX 14.4 para Windows desde <https://sourceforge.net/projects/sox/>. EV lo busca en el PATH y en `C:\Program Files (x86)\sox-14-4-2`. Si está en otra carpeta, indícala en `SOX_PATH`.

```powershell
sox --version
```

## 2. Vosk

El paquete `vosk` se instala con `npm install`. Es nativo y opcional: si no se puede compilar, npm lo omite y EV sigue por texto. Compilarlo requiere las herramientas de C++ de Visual Studio.

Descarga el modelo `vosk-model-es-0.42` de <https://alphacephei.com/vosk/models> y descomprímelo en `data/models/`. En `.env`:

```ini
EV_WAKE_PROVIDER=vosk            # el único motor disponible
EV_STT_PROVIDER=vosk
EV_VOSK_MODEL=data/models/vosk-model-es-0.42
```

El modelo grande usa unos 3 GB de memoria y puede tardar más de un minuto en cargar la primera vez. Mientras tanto la ventana dice "Cargando la voz" y puedes escribirle a EV. En una PC con poca memoria usa `vosk-model-small-es-0.42`, que entiende peor pero carga enseguida.

## 3. Whisper (opcional)

1. Descarga una versión de `whisper-server` de <https://github.com/ggml-org/whisper.cpp/releases> y ponla en `data/models/whisper/bin/Release/`. La variante CUDA necesita una GPU NVIDIA.
2. Descarga `ggml-large-v3-turbo-q5_0.bin` de <https://huggingface.co/ggerganov/whisper.cpp> y ponlo en `data/models/whisper/`.

EV abre el servidor solo en `127.0.0.1` y lo cierra al salir. En una PC con GPU cada orden tarda entre 0,5 y 1,5 segundos.

```ini
EV_WHISPER_REFINE=true          # false: usar solo Vosk
EV_WHISPER_PORT=8178
# EV_WHISPER_SERVER=ruta\al\whisper-server.exe
# EV_WHISPER_MODEL=ruta\al\modelo.bin
```

## 4. Voz de EV

**Piper** suena mejor. Descarga `piper_windows_amd64.zip` de <https://github.com/rhasspy/piper/releases> en `data/piper/`, y una voz en español de <https://huggingface.co/rhasspy/piper-voices> en `data/piper/voices/`. Cada voz son dos archivos: `.onnx` y `.onnx.json`.

```ini
EV_TTS_PROVIDER=piper
EV_PIPER_PATH=data/piper/piper.exe
EV_PIPER_MODEL=data/piper/voices/es_MX-ald-medium.onnx
```

**Las voces de Windows** no necesitan descarga. `EV_SPEECH_RATE` es su velocidad, de -10 a 10.

```ini
EV_TTS_PROVIDER=windows-tts
# EV_TTS_VOICE=Microsoft Sabina Desktop
```

Cada perfil puede tener su voz y su velocidad en `config/local.json` (`voice`, `speechRate`). Ahí se escribe el nombre de la voz, no la ruta del archivo.

## 5. Probar

```powershell
npx tsx scripts/test-vosk.mjs
```

```powershell
npx tsx scripts/test-mic-record.mjs
```

El primero comprueba el modelo, la palabra de activación y la voz de respuesta. El segundo graba cuatro segundos del micrófono y muestra lo que entendió.

Después abre EV con `Iniciar_EV.bat` y prueba: "Oye EV, soy Alex", "¿qué hora es?" y, mientras contesta algo largo, "EV, para".

## Si algo falla

| Qué pasa | Qué hacer |
|---|---|
| "El motor de voz Vosk no pudo cargar" | Reinstala con `npm install vosk`. Otro programa del PATH puede traer una `libstdc++-6.dll` incompatible; EV antepone la carpeta de Vosk para evitarlo. También puede faltar memoria: el modelo grande necesita unos 3,3 GB libres, así que cierra programas o usa el modelo pequeño |
| "EV ya está abierto en otra ventana" | Solo puede haber un EV por carpeta de datos. Usa el que ya está abierto |
| EV no responde y las barras junto al estado no se mueven | El micrófono está mudo. En Ajustes, Micrófono, elige otro. En "Automático", EV cambia solo cuando oye a alguien por otro |
| "Te oí, pero no «Oye EV»" | Te oye, pero no reconoce su nombre. En Ajustes abre la Prueba de voz, di "Oye EV" y pulsa "Así digo «Oye EV»" |
| "No pude abrir el micrófono" | Configuración, Sonido, Entrada. Y Privacidad, Micrófono: permite el acceso a las aplicaciones de escritorio |
| EV se activa cuando nadie lo llamó | Baja `EV_WAKE_WORD_SENSITIVITY`. Con menos de 0.3 exige el saludo completo, "Oye EV" |
| EV confunde siempre la misma palabra | Agrégala a `config/voice-corrections.json`. Los nombres propios van en `config/voice-corrections.local.json`, que git ignora |
| Quieres ver qué oyó cada motor | `EV_DEBUG_VOICE=true` en `.env` |
