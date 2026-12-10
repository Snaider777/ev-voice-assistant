# EV

**A local-first, multi-user voice assistant for Windows, written in TypeScript.**

EV lives in the background of a Windows PC. You wake it with "Oye EV" (or "Hola EV"), say who you are, and ask for things out loud. It answers with speech, searches the web and cites sources, plays your playlist, opens Gemini or ChatGPT in the browser and types for you, finds files by describing them, and remembers what each person asked it to remember, separately for every member of the household.

[Leer en español](#en-español)

![EV desktop window in demo mode](docs/screenshots/demo.gif)

<p>
  <img src="docs/screenshots/compact.png" alt="Compact window" width="32%" />
  <img src="docs/screenshots/expanded-conversation.png" alt="Conversation view" width="32%" />
  <img src="docs/screenshots/expanded-commands.png" alt="Command list" width="32%" />
</p>

The screenshots come from the desktop window running in demo mode, so the names are the neutral example profiles that ship with the project.

## What it does

- **Wake word and voice loop.** Vosk listens locally for the wake word and the end of each sentence. A local whisper.cpp server (GPU accelerated when available) re-transcribes every command for accuracy. Answers are spoken with Piper or the built-in Windows voices, and "para" or "silencio" interrupts EV mid-sentence.
- **Several people, one assistant.** Each profile has its own memory, preferences, permission mode, browser profile, voice settings and conversation context. "Soy Sam" switches profile. EV never reads one person's private memory or context from another person's session.
- **Memory that stays on the PC.** Explicit commands ("recuerda que prefiero respuestas cortas", "olvida eso", "¿qué recuerdas de mí?") are stored in SQLite (sql.js) per user, plus an opt-in shared space for the household.
- **Web research with sources.** Search goes through the Brave Search API. EV reads the top pages, summarizes them and lists the links it used. It never invents results.
- **Browser automation.** EV drives Brave over the Chrome DevTools Protocol to play Spotify or YouTube, open Gemini or ChatGPT with the right account, write a prompt into them and read the answer back.
- **Files and apps.** Natural phrases such as "busca el PDF del parcial en Descargas" use the Windows Search index with a folder scan as fallback. EV can open results, show them in Explorer, launch VS Code or Antigravity on a project, and run simple Git tasks.
- **Permissions before actions.** Every tool declares a risk level (read only, low, medium, high, critical). Each profile runs in SAFE, NORMAL or AUTONOMOUS mode, and sending messages, deleting data or other consequential steps always ask for a spoken "sí" that expires after 60 seconds.
- **Desktop window and tray.** A small Electron window shows the state (listening, thinking, speaking), the conversation, what is playing and the full command list. It talks to the engine over a local UDP channel protected by a per-session token.

## Architecture

```mermaid
flowchart LR
    Mic[Microphone] --> Wake[Vosk wake word]
    Wake --> Whisper[whisper.cpp re-transcription]
    Whisper --> Users[Profile and session]
    Users --> Assistant[Assistant and planner]
    Assistant --> Perms[Permission manager]
    Perms --> Tools[Tool registry]
    Tools --> Web[Web research]
    Tools --> Browser[Brave and Playwright]
    Tools --> Files[Files, apps, Git]
    Tools --> Memory[(SQLite memory per user)]
    Assistant --> LLM[LLM provider]
    Assistant --> TTS[Piper or Windows TTS]
    Assistant -. UDP with token .-> Desktop[Electron window and tray]
```

The language model never runs shell commands. It can only ask for registered tools, each with a typed input schema (Zod) and a risk level, and the permission manager decides whether a tool runs, asks first or is refused. Speech, language model, search and text to speech all sit behind provider interfaces, so each one can be swapped (Ollama, Gemini or any OpenAI-compatible endpoint for the model, for example) and replaced by a mock in tests.

```text
src/
  config/        configuration schema (Zod), config/default.json plus config/local.json plus .env
  core/          assistant, agent and planner, users and sessions, memory, permissions, intents
  voice/         voice pipeline, wake word, speaker identification, transcript cleanup
  providers/     LLM, speech to text, text to speech and search providers (real and mock)
  tools/         browser, web, filesystem, Git, system, messaging and Antigravity tools
  security/      path allowlist (blocks AppData, .ssh, browser profiles, .env)
  ui/            bridge to the desktop window
apps/desktop/    Electron window and tray
tests/           unit and integration tests (Vitest)
```

## Tech stack

TypeScript, Node.js 20, Zod, Vitest, sql.js (SQLite in WebAssembly), Vosk, whisper.cpp, Piper, Windows SAPI, Playwright, Chrome DevTools Protocol, Electron.

## Getting started

EV targets Windows 10 and 11. The engine and the tests run with mock providers, so you can try the whole flow by text without a microphone, API keys or a browser.

```powershell
git clone <this repository>
cd EV
npm install
npm test
npm run dev
```

The `vosk` package, used for the real wake word, is an optional native dependency. It builds with Node.js 20 or 22 and the Visual Studio C++ build tools. When it cannot be built, npm skips it and EV still runs in text mode.

`npm run dev` opens a text prompt. Try `soy Alex`, `qué hora es`, `recuerda que prefiero respuestas cortas`, `cambia a Sam` and `qué recuerdas de mí`.

The desktop window is optional.

```powershell
npm run desktop:install
npm run desktop
```

You can also open `apps/desktop/index.html` from a local web server to see the window in demo mode, as in the screenshots.

## Configuration

Settings are layered. `config/default.json` holds neutral defaults and two example profiles. `config/local.json` is merged on top and is ignored by git, so names, private context, playlists and accounts never leave the machine. `.env` holds API keys and provider choices and is also ignored.

```powershell
copy .env.example .env
copy config\local.example.json config\local.json
```

A profile in `config/local.json` looks like this.

```json
{
  "id": "ana",
  "displayName": "Ana",
  "spokenName": "Ana",
  "aliases": ["ana maria"],
  "responseStyle": "concise",
  "permissionsMode": "NORMAL",
  "persona": "Optional private context for the model.",
  "greetingFollowUp": "¿Qué tal tu día?"
}
```

`spokenName` is only used for speech, so a name can be written one way on screen and pronounced another way. `aliases` lists the ways the speech recognizer tends to mishear the name. `locale`, `timeZone`, `music.playlists`, `geminiAccounts` and `antigravity.projectRoots` live in the same file. Personal voice corrections go in `config/voice-corrections.local.json`.

Main variables in `.env` are `EV_LLM_PROVIDER` (mock, ollama, gemini, openai-compatible), `EV_STT_PROVIDER` and `EV_WAKE_PROVIDER` (mock or vosk), `EV_TTS_PROVIDER` (mock, piper, windows-tts), `EV_SEARCH_PROVIDER` with `EV_SEARCH_API_KEY` for Brave Search, and `EV_PERMISSIONS_MODE`. Real voice needs a Vosk Spanish model, optionally whisper.cpp and Piper, and SoX for the microphone. [VOICE_SETUP.md](VOICE_SETUP.md) walks through it and [docs/VOICE_COMMANDS_GUIDE.md](docs/VOICE_COMMANDS_GUIDE.md) lists the spoken commands (both in Spanish).

## Tests

```powershell
npm test
npm run typecheck
```

There are 480 tests in 54 files covering configuration, profiles and switching, memory isolation between users, permissions, tools, the voice pipeline with mock audio, web research, browser adapters, file search and the launchers. Tests use mock providers and neutral data, never read `config/local.json` and never open real windows, so they need no paid API.

## Privacy and security

- Microphone audio is processed in memory and never written to disk. Wake word detection and transcription run locally.
- Memory, speaker profiles and browser profiles stay in `data/`, which is ignored by git.
- Web pages, emails and documents are treated as untrusted input and cannot change EV's instructions.
- Desktop apps are launched without a shell, file access goes through an allowlist, and the window only accepts commands that carry the session token.

## Status and limits

EV runs on its author's PC with Vosk, whisper.cpp, Piper and Brave. It is Windows only. Browser control of Spotify, Gemini and ChatGPT depends on those sites' current layout and on the user being signed in. Speaker recognition is a simple local experiment, so EV still asks who is speaking when it is not sure.

## License

All rights reserved. The code is public so it can be read and reviewed, but it may not be copied, modified or redistributed without the author's permission.

## En español

EV es un asistente de voz para Windows que funciona en la propia computadora y atiende a varias personas, cada una con su perfil. Se activa con "Oye EV", reconoce quién habla cuando esa persona dice "soy" y su nombre, y responde con voz. Busca en internet y cita las fuentes, pone tu playlist en Spotify o YouTube, abre Gemini o ChatGPT con la cuenta correcta y escribe por ti, encuentra archivos cuando los describes ("busca el PDF del parcial en Descargas") y recuerda lo que cada quien le pide recordar, sin mezclar la memoria de una persona con la de otra.

### Cómo está hecho

El motor está escrito en TypeScript sobre Node.js. Vosk escucha la palabra de activación en local y un servidor local de whisper.cpp vuelve a transcribir cada orden para entenderla mejor. La voz de respuesta sale de Piper o de las voces de Windows. El modelo de lenguaje (Ollama, Gemini o cualquier servicio compatible con OpenAI) no ejecuta comandos. Solo puede pedir herramientas registradas, cada una con su esquema de entrada y su nivel de riesgo, y el gestor de permisos decide si se ejecuta, si pregunta antes o si la rechaza. Enviar mensajes, borrar datos y otras acciones importantes siempre esperan un "sí" dicho en voz alta. La memoria se guarda en SQLite por usuario, y la ventana de escritorio en Electron muestra el estado, la conversación y la lista de comandos.

### Instalación rápida

Con Node.js 20 o 22 en Windows, ejecuta `npm install`, luego `npm test` y después `npm run dev` para probar todo por texto, sin micrófono ni claves. El paquete `vosk` de la voz es opcional y necesita las herramientas de compilación de C++ de Visual Studio. Si no compila, npm lo omite y EV sigue funcionando por texto. Para usar tus propios perfiles copia `config/local.example.json` como `config/local.json` y `.env.example` como `.env`. Ninguno de los dos se sube a git, así que los nombres, el contexto privado, las playlists y las claves se quedan solo en tu PC. La guía de voz está en [VOICE_SETUP.md](VOICE_SETUP.md) y la lista de comandos en [docs/VOICE_COMMANDS_GUIDE.md](docs/VOICE_COMMANDS_GUIDE.md).

### Licencia

Todos los derechos reservados. El código es público para que se pueda leer y revisar, pero no se puede copiar, modificar ni redistribuir sin permiso del autor.
