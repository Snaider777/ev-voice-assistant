<p align="center">
  <img src="docs/brand/ev-mark.svg" alt="EV" width="96" />
</p>

# EV

**One assistant for the household, private for each person.** A local-first voice assistant for Windows, written in TypeScript.

Say "Oye EV", tell it who you are, and ask. EV answers out loud, looks things up and cites its sources, sets reminders, plays your music, finds files by description, writes in ChatGPT or Gemini for you, and remembers what each person asked it to remember without ever mixing one person's data with another's. The language model runs on your own PC with Ollama, or in the cloud if you prefer.

[Leer en español](#en-español)

![EV desktop window in demo mode](docs/screenshots/demo.gif)

<p>
  <img src="docs/screenshots/compact.png" alt="Compact window with the animated 3D orb" width="32%" />
  <img src="docs/screenshots/expanded.png" alt="Conversation in the expanded window" width="32%" />
  <img src="docs/screenshots/confirmation.png" alt="EV asks before sending a file to the Recycle Bin" width="32%" />
</p>

The captures show the window in demo mode, with the neutral example profiles that ship with the project.

## What makes it interesting

- **The model proposes, EV decides.** The language model never touches the system. It can only request one of 60 typed tools, and every request, from the model or from a spoken rule, goes through the same permission gate: allow, ask or refuse, according to the tool's risk and the person's mode.
- **Web pages cannot give orders.** Text from pages, files and other people's shared notes reaches the model marked as external data. While it is in the conversation, actions need a spoken yes, and so does opening an address that only the page suggested.
- **It says what happened, not what it hoped.** Tools read the result back (Windows' real volume, the message that actually left the text box) before EV says "done". If the model claims an action it never requested, EV corrects itself.
- **Privacy between people, enforced in code.** Memory, notes, reminders, history, browser profile and pending questions belong to one user. Switching person cancels what was in progress and hides late answers.
- **Fast paths and a model.** Clear requests are resolved by precise rules in well under a second. Everything else goes to the model with at most eight relevant tools, which keeps a 3B local model usable.

## What it can do

| Area | Examples |
|---|---|
| Voice | Local wake word (Vosk), optional re-transcription with whisper.cpp, spoken answers with Piper or Windows voices, "EV, para" to interrupt, a live sound meter, automatic change to a microphone that works, and a voice test that learns how you call EV |
| Web | Research with sources without an API key, reading a page, weather |
| Everyday | Reminders, private and shared notes, memory with "recuerda…" and "olvida…" |
| PC | Open any app from the Start menu, volume, media keys, battery and disk status |
| Files | Search by description with the Windows index, open, copy, create, send to the Recycle Bin |
| Browser | Open and read pages, fill forms, Spotify and YouTube, prompts in ChatGPT and Gemini, WhatsApp drafts sent only after a yes |
| Development | Git status, branches and commits, open projects in VS Code or Antigravity |

| Risk of the tool | SAFE | NORMAL | AUTONOMOUS |
|---|---|---|---|
| Read only | Allow | Allow | Allow |
| Low (open a page, volume) | Ask | Allow | Allow |
| Medium (create a file, open an app) | Ask | Ask | Allow |
| High (send, submit, delete) | Ask | Ask | Ask |
| Critical | Refuse | Refuse | Ask |

In any mode, a commit that includes files that may be private, or a repository that runs its own programs, is asked about.

A question expires after 60 seconds, and only an answer that matches it counts as a yes.

## Architecture

```mermaid
flowchart LR
    Mic[Microphone] --> Wake[Vosk wake word]
    Wake --> Whisper[whisper.cpp re-transcription]
    Whisper --> Users[Profile and session]
    Users --> Assistant[Rules, model turn and planner]
    Assistant --> Perms[Permission gate]
    Perms --> Tools[Tool registry]
    Tools --> Web[Web research]
    Tools --> Browser[Brave and Playwright]
    Tools --> Files[Files, apps, Git]
    Tools --> Everyday[Reminders, notes, weather]
    Assistant --> Memory[(SQLite memory per user)]
    Assistant --> LLM[LLM provider]
    Assistant --> TTS[Piper or Windows TTS]
    Assistant -. UDP with token .-> Desktop[Electron window and tray]
```

Tool inputs are validated with Zod, and the same schemas are converted to JSON Schema for the model. Speech recognition runs in its own process, so EV keeps answering typed requests while the voice model loads. Speech, language model, search and text to speech all sit behind provider interfaces, so each one can be swapped (Ollama, Claude, Gemini, OpenAI or any compatible endpoint for the model, for example) and replaced by a mock in tests.

```text
src/
  config/        configuration schema (Zod), config/default.json plus config/local.json plus .env
  bootstrap/     startup, shutdown and wiring of the parts
  core/          assistant, agent and planner, users and sessions, memory, permissions, intents
  voice/         listening loop, wake word, turns, interruption, transcript cleanup
  providers/     LLM, speech to text, text to speech and search providers (real and mock)
  tools/         browser, web, files, Git, system, messaging, productivity and weather tools
  security/      path allowlist (blocks AppData, .ssh, browser profiles, .env, EV's own data)
  ui/            bridge to the desktop window
apps/desktop/    Electron window and tray, with a three.js character on the stage
tests/           unit and integration tests (Vitest)
```

The window follows a small design system with three layers of tokens and checked contrast in both themes. See [docs/DESIGN_SYSTEM.md](docs/DESIGN_SYSTEM.md) and the [brand guide](docs/BRAND.md).

## Tech stack

TypeScript, Node.js 22, Zod, Vitest, ESLint, sql.js (SQLite in WebAssembly), Ollama, Vosk, whisper.cpp, Piper, Windows SAPI and Core Audio, Playwright, Chrome DevTools Protocol, Electron, three.js.

## Getting started

EV targets Windows 10 and 11. The engine and the tests run with mock providers, so you can try the whole flow by text without a microphone, API keys or a browser.

```powershell
git clone <this repository>
cd EV
npm install
npm test
npm run dev
```

The `vosk` package, used for the real wake word, is an optional native dependency. It needs the Visual Studio C++ build tools. When it cannot be built, npm skips it and EV still runs in text mode.

`npm run dev` opens a text prompt. Try `soy Alex`, `qué hora es`, `recuerda que prefiero respuestas cortas`, `recuérdame estirar en 10 minutos`, `cambia a Sam` and `qué recuerdas de mí`.

The default model is a mock that only repeats fixed answers. For real conversation install [Ollama](https://ollama.com), run `ollama pull qwen2.5:3b` and set `EV_LLM_PROVIDER=ollama` and `EV_LLM_MODEL=qwen2.5:3b` in `.env`.

The desktop window is optional.

```powershell
npm run desktop:install
npm run desktop
```

`Iniciar_EV.bat` starts Ollama, the window and the engine together. In the window, Ctrl+K opens the most used sentences and Ctrl+Alt+E shows or hides it. That shortcut is the same as AltGr+E, which types € on Spanish keyboards, so it can be turned off in the settings.

Served from a local web server, `apps/desktop/index.html` runs in demo mode, as in the captures.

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

Main variables in `.env` are `EV_LLM_PROVIDER` (mock, ollama, anthropic, gemini, openai, openai-compatible), `EV_STT_PROVIDER` and `EV_WAKE_PROVIDER` (mock or vosk), `EV_TTS_PROVIDER` (mock, piper, windows-tts), `EV_SEARCH_PROVIDER` (fetch needs no key, brave needs `EV_SEARCH_API_KEY`), and `EV_PERMISSIONS_MODE`. Real voice needs a Vosk Spanish model, optionally whisper.cpp and Piper, and SoX for the microphone. [VOICE_SETUP.md](VOICE_SETUP.md) walks through it and [docs/VOICE_COMMANDS_GUIDE.md](docs/VOICE_COMMANDS_GUIDE.md) lists the spoken commands (both in Spanish).

## Tests

```powershell
npm test
npm run typecheck
npm run lint
```

There are 1,718 tests in 89 files covering profiles and switching, isolation between users, permissions and confirmations, prompt injection, tools, the voice turn logic, web research, browser adapters, file search, the design tokens and the window. They use mock providers and neutral data, never read `config/local.json` and never open real windows, so they need no paid API. GitHub Actions runs them on every push and pull request.

## Privacy and security

- Microphone audio is processed in memory and never written to disk. Wake word detection and transcription run locally.
- Memory, notes, reminders and browser profiles stay in `data/`, which is ignored by git and closed to EV's own file tools.
- With a cloud model, the conversation and the memories relevant to it are sent to that provider. With Ollama nothing leaves the PC except web searches, weather and the pages you ask for.
- Web requests refuse private and local addresses, including after redirects and DNS changes.
- Apps are launched without a shell, file access goes through an allowlist that follows the real path, and the window and the engine talk over a local channel with per-session tokens.

## Status and limits

EV is Windows only and speaks mainly Spanish. What has and has not been checked:

- **Exercised for real:** text conversation with Ollama and the desktop window, web research, weather, reminders, notes, the Recycle Bin, and speech recognition with synthetic audio.
- **Tested only against simulated pages:** WhatsApp, ChatGPT, Gemini, YouTube and Spotify in this version. They depend on each site's current layout and on being signed in.
- **Not implemented:** recognising people by their voice (EV asks, or you say "soy Alex"), repeating reminders, and messaging outside WhatsApp.
- **Small models make mistakes.** A 3B model sometimes answers instead of acting on an indirect request. It cannot act without the permission gate.

## License

All rights reserved. The code is public so it can be read and reviewed, but it may not be copied, modified or redistributed without the author's permission.

## En español

**Un asistente para la casa, privado para cada persona.** Di "Oye EV", dile quién eres y pídele lo que necesites. EV responde en voz alta, investiga y cita sus fuentes, pone recordatorios y música, encuentra archivos cuando los describes, escribe por ti en ChatGPT o Gemini, y recuerda lo que cada quien le pide sin mezclar la memoria de una persona con la de otra.

### Cómo está hecho

El motor está escrito en TypeScript sobre Node.js. El modelo de lenguaje (Ollama en tu PC, o Claude, Gemini u OpenAI) nunca toca el sistema: solo puede pedir una de 60 herramientas, y cada petición pasa por el mismo control de permisos, que la permite, pregunta antes o la rechaza. Lo que viene de páginas y archivos llega marcado como dato externo y no puede dar órdenes. Enviar, borrar y otras acciones importantes siempre esperan tu "sí".

Vosk escucha en local y whisper.cpp vuelve a transcribir cada orden. La voz sale de Piper o de las voces de Windows. La memoria se guarda en SQLite por usuario. La ventana, en Electron, muestra un personaje 3D animado, la conversación, los recordatorios, las notas y las preguntas pendientes.

### Instalación rápida

Con Node.js 22 o posterior en Windows, ejecuta `npm install`, luego `npm test` y después `npm run dev` para probar todo por texto, sin micrófono ni claves. El paquete `vosk` de la voz es opcional y necesita las herramientas de compilación de C++ de Visual Studio. Si no compila, npm lo omite y EV sigue funcionando por texto. Para usar tus propios perfiles copia `config/local.example.json` como `config/local.json` y `.env.example` como `.env`. Ninguno de los dos se sube a git, así que los nombres, el contexto privado, las playlists y las claves se quedan solo en tu PC. La guía de voz está en [VOICE_SETUP.md](VOICE_SETUP.md) y la lista de comandos en [docs/VOICE_COMMANDS_GUIDE.md](docs/VOICE_COMMANDS_GUIDE.md).

### Licencia

Todos los derechos reservados. El código es público para que se pueda leer y revisar, pero no se puede copiar, modificar ni redistribuir sin permiso del autor.
