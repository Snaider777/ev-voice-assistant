import readline from "node:readline";
import { execFile } from "node:child_process";
import { loadConfig } from "./config/index.js";
import { createLogger } from "./logging/index.js";
import { UserRegistry } from "./core/users/registry.js";
import { profilesFromConfig } from "./core/users/defaults.js";
import { SessionManager } from "./core/users/session.js";
import { PronunciationDictionary, defaultPronunciation } from "./core/users/pronunciation.js";
import { SQLiteMemoryStore } from "./core/memory/sqlite.js";
import { ToolRegistry } from "./tools/registry.js";
import { createGetTimeTool, createGetUserInfoTool } from "./tools/builtins.js";
import { createWebSearchTool, createReadWebpageTool, createWebResearchTool } from "./tools/web/index.js";
import { WebFetcher } from "./tools/web/fetcher.js";
import { WebResearchService } from "./tools/web/research.js";
import { createSearchProvider } from "./providers/search/index.js";
import { createBrowserService } from "./tools/browser/index.js";
import { createBrowserTools } from "./tools/browser/tools.js";
import { BrowserTaskService } from "./tools/browser/tasks.js";
import { MessagingStore } from "./tools/messaging/store.js";
import { createMessagingTools } from "./tools/messaging/index.js";
import { Allowlist } from "./security/allowlist.js";
import { createFilesystemTools } from "./tools/filesystem/tools.js";
import { createWindowsIndexSearcher } from "./tools/filesystem/windowsIndex.js";
import { createGitTools } from "./tools/git/tools.js";
import { createAntigravityTools } from "./tools/antigravity/tools.js";
import { createSystemTools, createDefaultSystemState } from "./tools/system/tools.js";
import { MockSystemTray } from "./tools/system/tray.js";
import { Planner } from "./core/planner/planner.js";
import { Agent } from "./core/agent/agent.js";
import { PersistentSpeakerService } from "./voice/speaker/persistent.js";
import { PermissionManager } from "./core/permissions/manager.js";
import { createLLMProvider } from "./providers/llm/index.js";
import { Assistant } from "./core/assistant/index.js";
import { createSTTProvider } from "./providers/stt/index.js";
import { WhisperServerSTT, buildWhisperPrompt } from "./providers/stt/whisper.js";
import { createTTSProvider } from "./providers/tts/index.js";
import type { TextToSpeechProvider } from "./providers/tts/index.js";
import { createWakeWordDetector } from "./voice/wakeword/index.js";
import { VoicePipeline } from "./voice/pipeline.js";
import { Microphone } from "./voice/microphone.js";
import { isInterruptionCommand } from "./voice/interruption.js";
import { UtteranceBuffer } from "./voice/utteranceBuffer.js";
import {
  normalizeTranscript,
  mergeTranscripts,
  hasWakeWord,
  isResumeWake,
  isPauseCommand,
  isCloseCommand,
  isStatusQuery,
} from "./voice/transcript.js";
import { DesktopBridge } from "./ui/desktopBridge.js";

/**
 * Reproduce texto por TTS con fallback automático.
 * windows-tts / piper hablan directo a altavoces (ya reproducido).
 * Otros proveedores devuelven audio que se reproduce sin shell (execFile + ruta por variable de entorno).
 * Si el provider principal falla, hace fallback a windows-tts (Sabina, local, siempre disponible).
 */
async function speakText(tts: TextToSpeechProvider, text: string): Promise<void> {
  if (!text || text.trim().length === 0) return;
  // Aplica pronunciación fonética: EV se pronuncia siempre como "Ivi", manteniendo "EV" en pantalla
  const spoken = defaultPronunciation.applyToText(text);
  const clean = spoken.trim().slice(0, 600); // EV habla conciso, evita SAPI timeout con textos larguísimos
  const trySynthesize = async (provider: TextToSpeechProvider): Promise<boolean> => {
    try {
      const result = await provider.synthesize(clean);
      const alreadyPlayed = (result.audio as unknown as { _alreadyPlayed?: boolean })?._alreadyPlayed;
      if (alreadyPlayed) return true;
      if (result.audio && result.audio.length > 1000 && process.platform === "win32") {
        const { promises: fs } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        const isWav = result.audio[0] === 0x52; // 'R' RIFF
        const tmp = join(tmpdir(), `ev-tts-${Date.now()}.${isWav ? "wav" : "mp3"}`);
        await fs.writeFile(tmp, Buffer.from(result.audio));
        const dur = Math.ceil((result.duration ?? clean.length * 0.06) + 1);
        // La ruta va en una variable de entorno, nunca interpolada en el comando.
        const script = isWav
          ? "$p=New-Object System.Media.SoundPlayer($env:EV_TTS_FILE); $p.PlaySync(); $p.Dispose();"
          : `Add-Type -AssemblyName presentationCore; $p=New-Object System.Windows.Media.MediaPlayer; $p.Open([uri]::new($env:EV_TTS_FILE,'Absolute')); $p.Play(); Start-Sleep -Seconds ${dur}; $p.Close();`;
        await new Promise<void>((resolve) =>
          execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: (dur + 5) * 1000, windowsHide: true, env: { ...process.env, EV_TTS_FILE: tmp } }, () => resolve()),
        );
        fs.unlink(tmp).catch(() => {});
      }
      return true;
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      console.error(`[EV][tts] ${provider.name} falló: ${msg.slice(0, 200)}`);
      return false;
    }
  };

  const ok = await trySynthesize(tts);
  if (!ok && tts.name !== "windows-tts") {
    try {
      const { WindowsTTSProvider } = await import("./providers/tts/windows-tts.js");
      const fallback = new WindowsTTSProvider("Microsoft Sabina Desktop", 2);
      console.log("[EV][tts] Fallback a windows-tts (Sabina)...");
      await trySynthesize(fallback as unknown as TextToSpeechProvider);
    } catch {}
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ debugEnabled: config.debugLogging, prefix: "EV" });

  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    logger.error("Unhandled rejection", { error: msg.slice(0, 200) });
    console.error(`[EV:error] Error inesperado: ${msg.slice(0, 120)}`);
  });

  logger.info("EV starting", { llm: config.llm.provider, language: config.language });

  const users = new UserRegistry();
  const profiles = profilesFromConfig(config.profiles, config.language);
  for (const profile of profiles) users.register(profile);

  const sessions = new SessionManager();
  const pronunciation = new PronunciationDictionary();
  pronunciation.addProfiles(profiles);
  for (const [word, spoken] of Object.entries(config.pronunciations)) pronunciation.set(word, spoken);
  const memory = new SQLiteMemoryStore({ basePath: config.memory.basePath });
  await memory.load();

  const searchProvider = createSearchProvider(config);
  const fetcher = new WebFetcher();
  const webResearch = new WebResearchService({ searchProvider, fetcher, logger });
  const browser = createBrowserService(config);
  const messagingStore = new MessagingStore();
  const browserTaskService = new BrowserTaskService({ browser, research: webResearch, logger });
  void browserTaskService;
  const allowlist = new Allowlist();
  const systemState = createDefaultSystemState();
  const systemTray = new MockSystemTray();
  const planner = new Planner();
  const speakerService = new PersistentSpeakerService();

  const tools = new ToolRegistry();
  tools.register(createGetTimeTool({ locale: config.locale, timeZone: config.timeZone }));
  tools.register(createGetUserInfoTool(() => sessions.getActiveUserId()));
  tools.register(createWebSearchTool(webResearch));
  tools.register(createReadWebpageTool(fetcher));
  tools.register(createWebResearchTool(webResearch));
  const register = (group: Record<string, unknown>) => {
    for (const t of Object.values(group)) tools.register(t as never);
  };
  register(createBrowserTools(browser, () => sessions.getActiveUserId()));
  register(createMessagingTools(messagingStore, browser, () => sessions.getActiveUserId()));
  // Archivos: índice de Windows Search (rápido, todo tu perfil) con respaldo de recorrido de carpetas
  register(createFilesystemTools(allowlist, { windowsIndex: createWindowsIndexSearcher() }));
  register(createGitTools(allowlist));
  register(createAntigravityTools(allowlist, { projectRoots: config.antigravity.projectRoots }));
  register(createSystemTools(allowlist, systemState));

  const permissions = new PermissionManager();
  const llm = createLLMProvider(config);
  const agent = new Agent({ logger, tools, permissions });

  // Puente seguro con la interfaz de escritorio (token en data/runtime/ipc.json, publicado al obtener el puerto)
  const bridge = new DesktopBridge();

  const assistant = new Assistant({
    config,
    logger,
    llm,
    users,
    sessions,
    memory,
    tools,
    permissions,
    pronunciation,
    webResearch,
    browser,
    messagingStore,
    allowlist,
    systemState,
    systemTray,
    planner,
    agent,
    speakerService,
    onEvent: (event) => {
      if (event.type === "activity") bridge.send({ type: "activity", text: event.text });
      else bridge.send({ type: "nowPlaying", platform: event.platform, title: event.title, artist: event.artist, isPlaying: event.isPlaying, shuffle: event.shuffle });
    },
  });

  let processRecognizedText: (rawText: string, opts?: { audio?: Buffer; typed?: boolean }) => Promise<void> = async () => {};
  let voiceReady = false;

  // Órdenes escritas en la interfaz de escritorio (solo con token válido)
  bridge.listen(
    (text) => {
      console.log(`\n[EV GUI →]: ${text}`);
      if (voiceReady) {
        processRecognizedText(text, { typed: true }).catch(() => {});
        return;
      }
      bridge.send({ type: "heard", text, userId: assistant.getActiveUserId() });
      assistant.handleText(text).then((res) => {
        console.log(`[EV${res.userId ? ` · ${res.userId}` : ""}] ${res.text}`);
        bridge.send({ type: "response", text: res.text, userId: res.userId, usedTool: res.usedTool });
      }).catch(() => {});
    },
    (ok) => { if (!ok) logger.warn("Interfaz de escritorio no disponible (¿otra instancia de EV abierta?)"); },
  );

  /** Nombre hablado del usuario activo (spokenName del perfil, §17). */
  const spokenName = (): string => assistant.getActiveProfile()?.spokenName ?? "";
  const withName = (base: string): string => (spokenName() ? `${base}, ${spokenName()}` : base);

  const tts = createTTSProvider(config);

  const voiceEnabled = process.env.EV_STT_PROVIDER === "vosk" || process.env.EV_WAKE_PROVIDER === "vosk" || config.stt.provider === "vosk";
  let mic: Microphone | null = null;
  let whisper: WhisperServerSTT | null = null;
  let voskRec: {
    acceptWaveform: (d: Buffer, n: number) => boolean;
    result: () => { text: string };
    partialResult: () => { partial: string };
    finalResult: () => { text: string };
    reset: () => void;
    free: () => void;
  } | null = null;

  if (voiceEnabled) {
    try {
      const stt = createSTTProvider(config);
      const wake = createWakeWordDetector(config);
      const voicePipeline = new VoicePipeline({
        logger,
        assistant,
        wakeWordDetector: wake,
        sttProvider: stt,
        ttsProvider: tts,
        speakerService,
        pronunciation,
      });
      voicePipeline.onStatusChange((status) => bridge.send({ type: "status", status: { ...status, activeUserId: assistant.getActiveUserId() } as never }));

      // ── Whisper (re-transcripción precisa de cada orden, GPU local) ──
      if (process.env.EV_WHISPER_REFINE !== "false") {
        whisper = new WhisperServerSTT({
          log: (m) => logger.info(`[whisper] ${m}`),
          prompt: buildWhisperPrompt(profiles.flatMap((p) => [p.displayName]), config.whisperPrompt),
        });
        whisper.start().then((ok) => console.log(ok ? "\n[EV] Whisper listo: reconocimiento de voz mejorado activo." : "\n[EV] Whisper no disponible; uso solo Vosk."));
      }

      // ── Vosk streaming (wake word + detección de fin de frase) ──
      const modelPath = process.env.EV_VOSK_MODEL ?? "data/models/vosk-model-es-0.42";
      // @ts-ignore — vosk no trae tipos
      const voskMod = await import("vosk");
      try { (voskMod as unknown as { setLogLevel?: (l: number) => void }).setLogLevel?.(-1); } catch {}
      const VoskModel = (voskMod as unknown as { Model: new (p: string) => unknown }).Model;
      const model = new VoskModel(modelPath);
      const Rec = (voskMod as unknown as { Recognizer: new (o: unknown) => typeof voskRec }).Recognizer;
      voskRec = new Rec({ model, sampleRate: 16000 }) as typeof voskRec;
      try { (voskRec as unknown as { setWords: (b: boolean) => void }).setWords(true); } catch {}

      let followUpUntil = 0;
      let isSpeaking = false;
      let isPaused = false;
      let lastPartialText = "";
      const utterance = new UtteranceBuffer();

      const notifyDesktop = (state: string, isListening: boolean, spokenText?: string) =>
        bridge.send({ type: "status", status: { state, isListening, activeUserId: assistant.getActiveUserId(), isSpeaking: state === "speaking", spokenText: spokenText || "" } });

      const shutdown = async () => {
        const bye = `${withName("Hasta luego")}. Cerrando EV.`;
        console.log(`[EV voz → ${bye}]`);
        bridge.send({ type: "voice", spoken: bye, state: "idle" });
        try { await speakText(tts, bye); } catch {}
        try { await mic?.stop(); } catch {}
        try { voskRec?.free(); } catch {}
        try { await whisper?.stop(); } catch {}
        try { (memory as unknown as { db?: { close?: () => void } })?.db?.close?.(); } catch {}
        bridge.close();
        setTimeout(() => process.exit(0), 800);
      };

      // Cola de voz serializada: evita superposición de respuestas
      let speakQueue: Promise<void> = Promise.resolve();
      const speakResponse = async (res: { spokenText: string; text?: string; usedTool?: string }) => {
        const display = res.text ?? res.spokenText;
        if (display) bridge.send({ type: "response", text: display, userId: assistant.getActiveUserId(), usedTool: res.usedTool });
        const task = async () => {
          if (!res.spokenText) return;
          isSpeaking = true;
          try { voskRec?.reset(); } catch {}
          utterance.reset();
          lastPartialText = "";
          notifyDesktop("speaking", false, display);
          try {
            await speakText(tts, res.spokenText);
          } catch (e) {
            logger.warn("TTS failed", { error: (e as Error).message });
          } finally {
            isSpeaking = false;
            try { voskRec?.reset(); } catch {}
            utterance.reset();
            lastPartialText = "";
            if (assistant.getActiveUserId() && !isPaused) followUpUntil = Date.now() + 15000;
            notifyDesktop(isPaused ? "paused" : "listening", !isPaused);
          }
        };
        speakQueue = speakQueue.then(task, task);
        return speakQueue;
      };

      mic = new Microphone();
      let lastHandledText = "";
      let lastHandledAt = 0;
      let silenceTimer: NodeJS.Timeout | null = null;
      const NOISE_WORDS = new Set(["se", "pues", "de", "la", "el", "un", "ah", "eh", "oh", "mm", "em"]);

      /** Órdenes que se ejecutan sin decir "Oye EV" (acciones directas). */
      const isDirectAction = (t: string) => {
        const l = t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
          .replace(/^(?:oye|hola|hey)?\s*(?:ivi|ivy|ibi|ev|eve|y\s+ve|y\s+vi)[,\s]*/i, "").trim();
        return /^(reproduce|pon|pone|ponme|dale\s+play|play|reanud(?:a|o|ar)?|paus(?:a|ar|alo)?|para\s+(?:la\s+musica|el\s+video)|siguiente|la\s+siguiente|cancion\s+anterior|la\s+anterior|salta|activa\s+el\s+aleatorio|quita\s+el\s+aleatorio|que\s+(?:cancion\s+)?(?:esta\s+)?sonando|sube\s+el\s+volumen|baja\s+el\s+volumen|ajusta\s+el\s+volumen|abre\b|abrir\b|abrelo|abrela|muestralo|muestrame|reinicia\s+brave|el\s+(?:primero|segundo|tercero|mix|1|2|3)|ve\s+al\s+inicio|recomendaciones|que\s+hora|dime\s+la\s+hora|la\s+hora|que\s+dia|que\s+fecha|hora\b|busca\b|buscar\b|escribe\s+en\b|dicta\s+a\b|ayudame\s+con\s+un\s+prompt|que\s+proyectos|que\s+sesiones|cuales\s+proyectos|cuales\s+sesiones|que\s+opciones|con\s+que\s+puedo|como\s+puedo\s+abrir|ve\s+a\s+la|ve\s+al|envialo|mandalo|dale|hazlo|procede)\b/.test(l)
          || /(?:que\s+hora|dime\s+la\s+hora|tienes\s+la\s+hora|que\s+dia|que\s+fecha|que\s+proyectos|que\s+sesiones|que\s+opciones|abrirlo)/.test(l);
      };

      /** ¿Vale la pena re-transcribir con Whisper? (no mientras EV habla ni en pausa sin wake word) */
      const shouldRefine = (voskText: string) =>
        !!whisper?.isReady() && !isSpeaking && (!isPaused || hasWakeWord(voskText)) && !NOISE_WORDS.has(voskText.trim().toLowerCase());

      const runAssistant = async (textToSend: string, viaPipeline: boolean) => {
        notifyDesktop(isDirectAction(textToSend) ? "executing" : "processing", false);
        let timedOut = false;
        const timeout = new Promise<never>((_, r) => setTimeout(() => { timedOut = true; r(new Error("LLM Timeout")); }, 30000));
        const work: Promise<{ spokenText: string; text?: string; usedTool?: string } | null> = viaPipeline
          ? voicePipeline.handleVoiceText(textToSend, { skipTts: true }).then((r) => (r ? { spokenText: r.spokenText, text: r.displayText } : null))
          : assistant.handleText(textToSend).then((r) => ({ spokenText: r.spokenText, text: r.text, usedTool: r.usedTool }));
        try {
          const res = await Promise.race([work, timeout]);
          if (timedOut || !res) return;
          console.log(`[EV voz → ${(res.text ?? res.spokenText).slice(0, 160)}]`);
          await speakResponse(res);
          followUpUntil = Date.now() + 20000;
        } catch (e) {
          if (String(e).includes("LLM Timeout")) {
            work.then((r) => {
              if (!r) return;
              console.log(`[EV voz (tardía) → ${(r.text ?? r.spokenText).slice(0, 160)}]`);
              speakResponse(r);
              followUpUntil = Date.now() + 20000;
            }).catch(() => {});
            await speakResponse({ spokenText: pronunciation.applyToText(`${withName("Un momento")}, me está tomando un poco más.`) });
          } else {
            await speakResponse({ spokenText: "Lo siento, hubo un error." });
          }
        }
      };

      processRecognizedText = async (rawText: string, opts: { audio?: Buffer; typed?: boolean } = {}) => {
        const raw = rawText.trim();
        if (!raw) return;
        if (!opts.typed && NOISE_WORDS.has(raw.toLowerCase()) && !assistant.getPending(assistant.getActiveUserId() || "")) return;

        // Vosk detecta; Whisper (si está listo) corrige el contenido de la orden.
        let text: string;
        if (opts.typed) {
          text = raw;
        } else if (opts.audio && shouldRefine(raw)) {
          const t0 = Date.now();
          const refined = await whisper!.transcribePcm(opts.audio);
          text = mergeTranscripts(raw, refined);
          if (process.env.EV_DEBUG_VOICE === "true") console.log(`\n[EV voz] Vosk: "${raw}" | Whisper: "${refined ?? "-"}" (${Date.now() - t0} ms)`);
        } else {
          text = normalizeTranscript(raw);
        }
        if (!text) return;

        // Dedup: ignora duplicado idéntico dentro de 2 s
        if (text === lastHandledText && Date.now() - lastHandledAt < 2000) return;

        // Continuación de una oración reciente (<8 s) que empieza con conector
        if (!opts.typed && /^(?:y|pero|tambi[eé]n|adem[aá]s)\s+\S/i.test(text) && lastHandledText && Date.now() - lastHandledAt < 8000) {
          text = `${lastHandledText}, ${text}`;
          console.log(`\n[EV Continuación]: "${text}"`);
        }

        lastHandledText = text;
        lastHandledAt = Date.now();
        console.log(`\n[EV Escuchó]: ${text}`);
        bridge.send({ type: "heard", text, userId: assistant.getActiveUserId() });
        const lower = text.toLowerCase();

        // Si está hablando, silenciar voz de inmediato para escuchar al usuario
        if (isSpeaking) {
          console.log(`\n[EV voz] Interrupción recibida. Silenciando voz.`);
          try { await tts.stop?.(); } catch {}
          isSpeaking = false;
          notifyDesktop("listening", true);
          if (isInterruptionCommand(text)) return;
        }

        // Cierre por voz: "EV, ciérrate / es todo por hoy / hasta luego"
        if (isCloseCommand(text) && (isResumeWake(text) || opts.typed)) {
          await shutdown();
          return;
        }

        // Consulta de estado mientras procesa: "¿estás ahí?"
        if (isStatusQuery(text)) {
          const busyMsg = `${withName("Sigo aquí")}. Estoy procesando tu pedido, un momento.`;
          await speakResponse({ text: busyMsg, spokenText: pronunciation.applyToText(busyMsg) });
          return;
        }

        // Pausa / descanso → duerme hasta "Oye EV" o "despierta"
        if (isPauseCommand(text)) {
          isPaused = true;
          followUpUntil = 0;
          const msg = /descanso|descansa|dormir|duerme|duermete/i.test(text)
            ? "Entendido, descansando. Di Oye EV o despierta cuando me necesites."
            : "Entendido, en pausa. Di Oye EV cuando quieras volver.";
          await speakResponse({ text: msg, spokenText: pronunciation.applyToText(msg) });
          return;
        }
        if (isPaused) {
          if (isResumeWake(text) || opts.typed) {
            isPaused = false;
            const display = assistant.getActiveProfile()?.displayName;
            const shown = display ? `¡Hola de nuevo, ${display}! ¿En qué te ayudo?` : "¡Hola! ¿En qué te puedo ayudar?";
            const said = spokenName() ? `¡Hola de nuevo, ${spokenName()}! ¿En qué te ayudo?` : shown;
            await speakResponse({ text: shown, spokenText: said });
            followUpUntil = Date.now() + 15000;
          } else {
            console.log(`[EV pausa] ignorado (esperando Oye EV / despierta): "${text}"`);
          }
          return;
        }

        // Identificación rápida cuando aún no hay perfil activo
        const namedUser = assistant.getActiveUserId() ? null : assistant.matchUserInText(lower);
        if (namedUser) {
          const res = await assistant.handleText(`soy ${assistant.getProfile(namedUser)?.displayName ?? namedUser}`);
          await speakResponse(res);
          followUpUntil = Date.now() + 20000;
          return;
        }

        const inFollowUp = (Date.now() < followUpUntil || isDirectAction(text) || !!opts.typed) && !!assistant.getActiveUserId();
        await runAssistant(text, !inFollowUp);
        notifyDesktop("listening", true);
      };

      mic.on("data", async (chunk: Uint8Array) => {
        if (!voskRec) return;
        const buf = Buffer.from(chunk);
        utterance.push(buf);
        const isFinal = voskRec.acceptWaveform(buf, buf.length);
        if (isFinal) {
          if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
          lastPartialText = "";
          const text = voskRec.result().text?.trim() ?? "";
          const audio = utterance.isActive() ? utterance.take() : undefined;
          if (text) {
            if (isSpeaking && text.length < 4) return; // ruido corto durante el habla
            await processRecognizedText(text, { audio });
          }
          return;
        }
        const partial = voskRec.partialResult().partial?.trim() ?? "";
        if (!partial) return;
        if (!utterance.isActive() && !isSpeaking) utterance.begin();
        if (!isSpeaking) process.stdout.write(`\r\x1b[K[Escuchando en vivo]: ${partial}`);
        if (partial === lastPartialText) return;
        lastPartialText = partial;
        if (silenceTimer) clearTimeout(silenceTimer);
        // Fin de frase por 500 ms de silencio
        if (partial.length >= 3 && !isSpeaking) {
          silenceTimer = setTimeout(async () => {
            try {
              if (!voskRec) return;
              const finalRes = voskRec.finalResult().text?.trim() || "";
              voskRec.reset();
              const audio = utterance.isActive() ? utterance.take() : undefined;
              const chosen = finalRes || partial;
              // Si el parcial tenía la wake word clara y el final la perdió, usar el parcial
              const textToProcess = isResumeWake(chosen) ? chosen : (isResumeWake(partial) ? partial : chosen);
              lastPartialText = "";
              if (textToProcess) await processRecognizedText(textToProcess, { audio });
            } catch {}
          }, 500);
        }
      });
      mic.on("error", (e: Error) => {
        const msg = e.message || String(e);
        if (msg.includes("WARN rate") || msg.includes("WARN dither") || msg.includes("clipped")) return;
        logger.warn("Mic error", { error: msg });
        console.error(`[EV][mic] Error: ${msg}`);
      });
      await mic.start();
      logger.info("Voice activo (Vosk streaming)", { model: modelPath });
      voiceReady = true;

      const welcomeMsg = "EV iniciada y lista. Di Oye EV para activarme.";
      console.log(`\n[EV voz → ${welcomeMsg}]`);
      setTimeout(() => speakResponse({ text: welcomeMsg, spokenText: "Ivi iniciada y lista. Di Oye Ivi para activarme." }), 1500);
    } catch (e) {
      logger.warn("Voice no pudo iniciar (¿falta SoX, el modelo de Vosk o el paquete opcional 'vosk'?)", { error: (e as Error).message });
      logger.info("Continuando en modo texto. Ver VOICE_SETUP.md");
    }
  }

  // CLI REPL (siempre disponible, incluso con voz activa)
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log(`\nEV (se pronuncia "Ivi") — Asistente personal (${voiceEnabled ? "voz Vosk + Whisper + texto" : "modo texto"})`);
  if (voiceEnabled) console.log('Voz: di "Oye EV" | Pausa: "ponte en pausa" → reanuda con "Oye EV" | Cierre: "EV, hasta luego"');
  console.log(`Ejemplos: 'soy ${profiles[0]?.displayName ?? "Alex"}' | 'pon mi playlist en aleatorio' | 'abre Gemini' | 'busca el archivo X' | guía: docs/VOICE_COMMANDS_GUIDE.md | 'salir'\n`);

  // Cola de líneas: las que llegan mientras EV responde (o habla) no se pierden
  const pendingLines: string[] = [];
  let lineWaiter: ((line: string) => void) | null = null;
  let inputClosed = false;
  rl.on("line", (line) => {
    if (lineWaiter) {
      const resolve = lineWaiter;
      lineWaiter = null;
      resolve(line);
    } else {
      pendingLines.push(line);
    }
  });
  const ask = () => {
    const queued = pendingLines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (inputClosed) {
      void cleanupAndExit();
      return new Promise<string>(() => {});
    }
    rl.setPrompt("> ");
    rl.prompt();
    return new Promise<string>((resolve) => { lineWaiter = resolve; });
  };

  const cleanupAndExit = async (farewell?: string) => {
    if (farewell && voiceEnabled) { try { await speakText(tts, farewell); } catch {} }
    try { await mic?.stop(); } catch {}
    try { await whisper?.stop(); } catch {}
    try { (memory as unknown as { db?: { close?: () => void } })?.db?.close?.(); } catch {}
    bridge.close();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    console.log("\n[EV] Deteniendo sistema...");
    void cleanupAndExit("Hasta luego.");
  });
  // Si la consola se cierra (Ctrl+Z/Ctrl+D o entrada redirigida que termina): terminar lo que quedó en cola y salir limpio
  rl.on("close", () => {
    inputClosed = true;
    if (lineWaiter) void cleanupAndExit();
  });

  while (true) {
    const line = await ask();
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(salir|exit|quit)$/i.test(trimmed) || (isCloseCommand(trimmed) && (hasWakeWord(trimmed) || /^hasta luego$/i.test(trimmed)))) {
      console.log("Hasta luego.");
      await cleanupAndExit("Hasta luego, cerrando EV.");
    }
    if (voiceReady) {
      // Misma lógica que la voz (pausa, identidad, seguimiento)
      await processRecognizedText(trimmed, { typed: true });
      continue;
    }
    try {
      const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 25000));
      const res = await Promise.race([assistant.handleText(trimmed), timeout]);
      if (!res) {
        console.log("[EV] El LLM tardó demasiado. Intenta de nuevo.");
        continue;
      }
      console.log(`[EV${res.userId ? ` · ${res.userId}` : ""}] ${res.text}`);
      bridge.send({ type: "response", text: res.text, userId: res.userId, usedTool: res.usedTool });
      if (process.env.EV_TTS_ECHO === "true") await speakText(tts, res.spokenText);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.error("Assistant error", { error: msg });
      console.log(`[EV:error] ${msg.slice(0, 200)}`);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
