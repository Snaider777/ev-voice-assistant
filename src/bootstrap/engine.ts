import path from "node:path";
import type { AppConfig } from "../config/index.js";
import { resolveTimeZone } from "../config/index.js";
import { Agent } from "../core/agent/agent.js";
import { Assistant } from "../core/assistant/index.js";
import { SQLiteMemoryStore } from "../core/memory/sqlite.js";
import { PermissionManager } from "../core/permissions/manager.js";
import { Planner } from "../core/planner/planner.js";
import { profilesFromConfig } from "../core/users/defaults.js";
import { PronunciationDictionary } from "../core/users/pronunciation.js";
import { UserRegistry } from "../core/users/registry.js";
import { SessionManager } from "../core/users/session.js";
import type { UserProfile } from "../core/users/types.js";
import type { Logger } from "../logging/index.js";
import { createLLMProvider } from "../providers/llm/index.js";
import { createTTSProvider } from "../providers/tts/index.js";
import type { TTSOptions } from "../providers/tts/types.js";
import { ReminderScheduler } from "../tools/productivity/index.js";
import { createAutostart } from "../tools/system/autostart.js";
import { DesktopBridge, type DesktopEvent, type EngineInfo } from "../ui/desktopBridge.js";
import { Conversation } from "../voice/conversation.js";
import { EchoGuard } from "../voice/echoGuard.js";
import { LearnedCalls } from "../voice/learnedCalls.js";
import type { MicrophoneSelector } from "../voice/microphoneSelector.js";
import { VoiceSettingsStore } from "../voice/voiceSettings.js";
import { SpeechOutput } from "../voice/speechOutput.js";
import { EngineHeartbeat, handleUIAction, type VoiceControls } from "./bridgeActions.js";
import { LLMHealth } from "./llmHealth.js";
import { ListeningTray } from "./listeningTray.js";
import { createReminderAnnouncer } from "./reminders.js";
import { startRepl } from "./repl.js";
import { createShutdown } from "./shutdown.js";
import { Snapshots } from "./snapshots.js";
import { createToolServices, productivityDir } from "./tools.js";
import { isVoiceRequested, startVoice, voiceFailureMessage, type VoiceHandle } from "./voice.js";

/** Voice, speed and volume for one user: their profile first, then the general `tts` settings. */
export function voiceOptionsFor(profile: UserProfile | undefined, tts: AppConfig["tts"], fallbackLanguage: string): TTSOptions {
  const own = profile?.preferences.voice;
  return {
    voice: own && own !== "default" ? own : tts.voice,
    speed: tts.speed * (profile?.preferences.speechRate ?? 1),
    volume: tts.volume,
    language: profile?.language ?? fallbackLanguage,
  };
}

/** Builds EV and starts it. Only this file knows how the parts fit together. */
export async function startEngine(config: AppConfig, logger: Logger): Promise<void> {
  const users = new UserRegistry();
  const profiles = profilesFromConfig(config.profiles, config.language, config.permissions.defaultMode);
  for (const profile of profiles) users.register(profile);
  const sessions = new SessionManager();
  const activeUserId = () => sessions.getActiveUserId();
  const pronunciation = new PronunciationDictionary();
  pronunciation.addProfiles(profiles);
  for (const [word, spoken] of Object.entries(config.pronunciations)) pronunciation.set(word, spoken);
  const memory = new SQLiteMemoryStore({ basePath: config.memory.basePath });
  await memory.load();
  const damaged = memory.getDamagedCopy();
  if (damaged) logger.warn("The memory database was damaged and has been rebuilt from its backup", { damagedCopy: damaged });

  const bridge = new DesktopBridge();
  const emit = (event: DesktopEvent) => bridge.send(event);
  let voiceState: EngineInfo["voice"] = { ready: false };
  const voiceSettings = new VoiceSettingsStore(path.join(path.dirname(productivityDir(config)), "voice"));
  const calls = new LearnedCalls(voiceSettings.read().calls, (list) => voiceSettings.update({ calls: list }));
  let microphone: MicrophoneSelector | null = null;
  let nowPlaying: Extract<DesktopEvent, { type: "nowPlaying" }> | null = null;
  const llm = new LLMHealth(createLLMProvider(config), () => heartbeat.send());
  const engineInfo = (): EngineInfo => ({
    llm: { provider: config.llm.provider, model: config.llm.model, ready: llm.ready },
    voice: { ...voiceState, learnedCalls: calls.list().length, ...(microphone ? { microphone: microphone.getState() } : {}) },
    activeUserId: activeUserId(),
    permissionsMode: assistant.getActiveProfile()?.permissions.mode ?? null,
  });
  const heartbeat = new EngineHeartbeat(engineInfo, emit);

  const services = createToolServices(config, logger, llm, activeUserId);
  const permissions = new PermissionManager();
  const assistant: Assistant = new Assistant({
    config,
    logger,
    llm,
    users,
    sessions,
    memory,
    tools: services.tools,
    permissions,
    pronunciation,
    webResearch: services.webResearch,
    browser: services.browser,
    messagingStore: services.messagingStore,
    allowlist: services.allowlist,
    systemState: services.systemState,
    systemTray: new ListeningTray((paused) => conversation.setPaused(paused)),
    planner: new Planner(),
    agent: new Agent({ logger, tools: services.tools, permissions }),
    // No speakerService: EV has no voice recognition of people, and must say so instead of "registering" a voice
    onEvent: (event) => {
      if (event.type === "activity") {
        conversation.toolActivity();
        emit({ type: "activity", text: event.text });
      } else if (event.type === "nowPlaying") {
        nowPlaying = { type: "nowPlaying", userId: event.userId, platform: event.platform, title: event.title, artist: event.artist, isPlaying: event.isPlaying, shuffle: event.shuffle };
        emit(nowPlaying);
      }
    },
  });

  const conversation: Conversation = new Conversation({
    assistant,
    users,
    pronunciation,
    settings: config.voice,
    emit,
    logger,
    print: (line) => console.log(`\n${line}`),
    onUserChanged: () => {
      heartbeat.send();
      void reminders.check();
    },
    onQuestionClosed: () => void reminders.check(),
    onShutdown: (farewell) => {
      goodbye = farewell;
      void shutdown();
    },
  });

  // ── Speech ──
  const voiceRequested = isVoiceRequested(config);
  const echoGuard = new EchoGuard();
  const tts = createTTSProvider(config, { onWarning: (m) => logger.warn(m) });
  let voice: VoiceHandle | null = null;
  const closing = new AbortController();
  const speech = new SpeechOutput({
    provider: tts,
    pronunciation,
    voiceFor: (userId) => voiceOptionsFor(userId ? users.get(userId) : undefined, config.tts, config.language),
    echoGuard,
    logger,
    onStart: (text) => conversation.speechStarted(text),
    onEnd: () => conversation.speechEnded(),
  });
  // Answers are spoken even if the microphone fails; without voice, only when asked for
  const canSpeak = tts.name !== "mock" && (voiceRequested || process.env.EV_TTS_ECHO === "true");
  if (canSpeak) conversation.attachSpeech({ output: speech });

  // ── Reminders ──
  const reminders = new ReminderScheduler({
    store: services.reminders,
    onDue: createReminderAnnouncer({
      conversation,
      getActiveUserId: activeUserId,
      getProfile: (id) => users.get(id),
      timeZone: resolveTimeZone(config),
    }),
    onError: (e) => logger.error("Reminder failed", { error: (e as Error).message }),
  });

  // ── Exit ──
  let goodbye = "";
  let repl: { stop(): void } | null = null;
  const shutdown = createShutdown(
    [
      // First of all EV stops hearing, or loading the voice
      { name: "timers", run: () => { closing.abort(); clearInterval(levels); heartbeat.stop(); reminders.stop(); llm.stop(); } },
      { name: "goodbye", run: async () => {
        if (!goodbye) return;
        console.log(`\n[EV] ${goodbye}`);
        emit({ type: "voice", spoken: goodbye, state: "idle" });
        if (canSpeak) await speech.speak({ text: goodbye, userId: activeUserId() });
      } },
      { name: "speech", run: () => speech.stop() },
      { name: "voice", run: () => voice?.stop() },
      { name: "bridge", run: () => bridge.close() },
      { name: "terminal", run: () => repl?.stop() },
    ],
    (code) => process.exit(code),
    (name, e) => logger.warn("Shutdown step failed", { name, error: (e as Error).message }),
    6000,
  );
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void conversation.close());

  // ── What the window can change about hearing ──
  const voiceControls: VoiceControls = {
    async chooseMicrophone(name) {
      voiceSettings.update({ microphone: name });
      await microphone?.choose(name);
    },
    setTest: (active) => conversation.setVoiceTest(active),
    learn: () => conversation.learnCall(),
    forget: () => calls.clear(),
  };
  let lastLevel = 0;
  const levels = setInterval(() => {
    const level = microphone && voiceState.ready && !conversation.isPaused() ? Math.round(microphone.getLevel() * 20) / 20 : 0;
    if (level !== lastLevel) emit({ type: "level", level: (lastLevel = level) });
  }, 120);
  levels.unref();

  // ── Start ──
  const snapshots = new Snapshots({
    memory: config.memory.enabled ? memory : null,
    notes: services.notes,
    reminders: services.reminders,
    timeZone: resolveTimeZone(config),
  });
  bridge.listen(
    (action) => {
      const sendNowPlaying = () => void (nowPlaying && nowPlaying.userId === activeUserId() && emit(nowPlaying));
      handleUIAction(action, { conversation, voice: voiceControls, snapshots, getActiveUserId: activeUserId, emit, sendEngineInfo: () => heartbeat.send(), sendNowPlaying, logger }).catch((e) =>
        logger.error("Window action failed", { type: action.type, error: (e as Error).message }),
      );
    },
    (ok) => {
      if (!ok) logger.warn("Interfaz de escritorio no disponible (otro programa usa su puerto)");
      heartbeat.start();
      conversation.sendState();
    },
  );
  llm.start();
  if (config.autoStart) void ensureAutostart(logger);

  reminders.start();

  printBanner(voiceRequested, profiles[0]?.displayName ?? "Alex");
  repl = startRepl({ conversation });
  if (voiceRequested) void loadVoice();
  else setVoice(false, "La voz está desactivada en la configuración");

  /** In the background: everything else already works while the model loads. */
  async function loadVoice(): Promise<void> {
    setVoice(false, "Cargando el modelo de voz", true);
    try {
      voice = await startVoice({
        config,
        logger,
        assistant,
        conversation,
        pronunciation,
        profiles,
        tts,
        echoGuard,
        isSpeaking: () => speech.isSpeaking(),
        signal: closing.signal,
        settings: voiceSettings,
        calls,
        onMicrophoneState: (selector) => {
          microphone = selector;
          heartbeat.send();
        },
        onMicrophoneChanged: (name) => emit({ type: "activity", text: `El otro micrófono estaba mudo. Ahora te oigo por ${name}` }),
        onMicrophone: (working, reason, loading) => {
          setVoice(working, reason, loading);
          conversation.setListening(working);
          if (reason) emit({ type: "activity", text: reason });
        },
      });
    } catch (e) {
      if (closing.signal.aborted) return;
      const reason = voiceFailureMessage(e);
      logger.warn("Voice could not start", { error: (e as Error).message });
      console.log(`\n[EV] ${reason} Sigo disponible por escrito.`);
      setVoice(false, reason);
      emit({ type: "activity", text: reason });
      return;
    }
    setVoice(true);
    // Never over an open question: a "vale" said to this would answer it
    if (!conversation.hasQuestion()) conversation.announce({ text: "Ya puedo oírte. Di Oye EV cuando me necesites.", userId: null });
  }

  function setVoice(ready: boolean, reason?: string, loading = false): void {
    voiceState = { ready, ...(loading ? { loading } : {}), ...(reason ? { reason } : {}) };
    heartbeat.send();
  }
}

async function ensureAutostart(logger: Logger): Promise<void> {
  try {
    const autostart = createAutostart();
    if (!(await autostart.isEnabled())) await autostart.enable();
  } catch (e) {
    logger.warn("Autostart could not be enabled", { error: (e as Error).message });
  }
}

function printBanner(withVoice: boolean, exampleName: string): void {
  console.log(`\nEV (se pronuncia "Ivi") — Asistente personal (${withVoice ? "voz y texto" : "modo texto"})`);
  if (withVoice) {
    console.log("Estoy cargando la voz, que puede tardar más de un minuto. Mientras tanto, escríbeme aquí.");
    console.log('Voz: di "Oye EV" | Pausa: "ponte en pausa" → reanuda con "Oye EV" | Cierre: "EV, hasta luego"');
  }
  console.log(`Ejemplos: 'soy ${exampleName}' | 'pon mi playlist en aleatorio' | 'abre Gemini' | 'busca el archivo X' | guía: docs/VOICE_COMMANDS_GUIDE.md | 'salir'\n`);
}
