import type { AppConfig } from "../config/index.js";
import type { Logger } from "../logging/index.js";
import { createSTTProvider } from "../providers/stt/index.js";
import { buildWhisperPrompt, WhisperServerSTT } from "../providers/stt/whisper.js";
import type { TextToSpeechProvider } from "../providers/tts/types.js";
import type { Assistant } from "../core/assistant/index.js";
import type { PronunciationDictionary } from "../core/users/pronunciation.js";
import type { UserProfile } from "../core/users/types.js";
import type { Conversation } from "../voice/conversation.js";
import type { EchoGuard } from "../voice/echoGuard.js";
import { LearnedCalls } from "../voice/learnedCalls.js";
import type { Microphone } from "../voice/microphone.js";
import { MicrophoneSelector } from "../voice/microphoneSelector.js";
import { VoicePipeline } from "../voice/pipeline.js";
import { RecognizerProcess, type RecognizerEvents } from "../voice/recognizerProcess.js";
import { voskModelPath } from "../voice/voskLoader.js";
import type { VoiceSettingsStore } from "../voice/voiceSettings.js";
import { VoskWakeWordDetector } from "../voice/wakeword/index.js";

/** Voice was asked for in the configuration, whether or not it can start. */
export function isVoiceRequested(config: Pick<AppConfig, "stt">, env: NodeJS.ProcessEnv = process.env): boolean {
  return config.stt.provider !== "mock" || env["EV_WAKE_PROVIDER"]?.trim() === "vosk";
}

/** Technical reason → sentence for the window and the terminal, with what to do about it. */
export function voiceFailureMessage(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.startsWith("VOSK_NOT_INSTALLED")) return "Falta el paquete de voz. Ejecuta npm install vosk.";
  if (msg.startsWith("VOSK_MODEL_NOT_FOUND")) return "Falta el modelo de voz de Vosk. Descárgalo como explica VOICE_SETUP.md.";
  if (msg.startsWith("VOSK_LOAD_FAILED")) return "El motor de voz Vosk no pudo cargar. Cierra programas para liberar memoria o revisa VOICE_SETUP.md.";
  if (msg.startsWith("SOX_NOT_FOUND")) return "Falta SoX, el programa que captura el micrófono. Revisa VOICE_SETUP.md.";
  if (msg.startsWith("MIC_START_FAILED")) return "No pude abrir el micrófono. Revísalo en Configuración, Sonido, Entrada.";
  return "La voz no pudo iniciar. Revisa VOICE_SETUP.md.";
}

export interface VoiceDeps {
  config: AppConfig;
  logger: Logger;
  assistant: Assistant;
  conversation: Conversation;
  pronunciation: PronunciationDictionary;
  profiles: UserProfile[];
  tts: TextToSpeechProvider;
  echoGuard: EchoGuard;
  isSpeaking: () => boolean;
  /** The microphone and the ways of calling EV that this PC keeps. */
  settings?: VoiceSettingsStore;
  calls?: LearnedCalls;
  /** Another microphone is in use, or the one in use gives total silence, or sound again. */
  onMicrophoneState?: (microphone: MicrophoneSelector) => void;
  onMicrophoneChanged?: (name: string) => void;
  /** EV stopped hearing after starting, or hears again. `loading`: the model is being loaded again. */
  onMicrophone: (working: boolean, reason?: string, loading?: boolean) => void;
  /** Aborted when EV closes, also while the model loads. */
  signal?: AbortSignal;
}

/** Replaceable in tests: nothing below touches real audio by itself. */
export interface VoiceParts {
  createRecognizer: (events: RecognizerEvents) => Pick<RecognizerProcess, "start" | "stop" | "isReady" | "write" | "reset">;
  createMicrophone: () => Microphone | MicrophoneSelector;
  createWhisper: () => WhisperServerSTT | null;
}

export interface VoiceHandle {
  stop(): Promise<void>;
}

function realParts({ config, logger, profiles, settings, isSpeaking }: VoiceDeps): VoiceParts {
  return {
    createRecognizer: (events) => new RecognizerProcess({ modelPath: voskModelPath(), ...events }),
    createMicrophone: () => new MicrophoneSelector({ choice: settings?.read().microphone ?? null, isSpeaking }),
    createWhisper() {
      const chosen = config.stt.provider === "whisper" || config.stt.provider === "faster-whisper";
      if (!chosen && process.env.EV_WHISPER_REFINE === "false") return null;
      return new WhisperServerSTT({
        log: (m) => logger.info(`[whisper] ${m}`),
        prompt: buildWhisperPrompt(profiles.map((p) => p.displayName), config.whisperPrompt),
      });
    },
  };
}

/** Starts listening, which takes over a minute with the large model. When it throws, nothing stays running. */
export async function startVoice(deps: VoiceDeps, parts: VoiceParts = realParts(deps)): Promise<VoiceHandle> {
  const { config, logger, conversation, signal } = deps;
  const mic = parts.createMicrophone();
  const recognizer = parts.createRecognizer({
    onUtterance: (text, audio, overlapped) => void conversation.handleSpoken(text, audio, overlapped),
    onPartial: (text) => conversation.handlePartial(text),
    onDown: (restarting, reason) => {
      logger.warn("Speech recognizer ended", { reason, restarting });
      if (!restarting) void mic.stop();
      deps.onMicrophone(false, restarting ? "Dejé de oírte por un fallo. Estoy volviendo a cargar la voz." : "Dejé de oírte y no pude recuperarme. Cierra EV y ábrelo de nuevo.", restarting);
    },
    // A microphone that also stopped reports itself when it is back
    onUp: () => {
      if (mic.isActive()) deps.onMicrophone(true);
    },
  });
  let started = false;
  mic.on("data", (chunk: Uint8Array) => recognizer.write(chunk, deps.isSpeaking()));
  if (mic instanceof MicrophoneSelector) {
    mic.on("state", () => deps.onMicrophoneState?.(mic));
    mic.on("changed", (to: string, from: string | null) => {
      logger.info("Microphone changed, the previous one was mute", { to, from });
      recognizer.reset();
      deps.onMicrophoneChanged?.(to);
    });
  }
  mic.on("down", (reason: string) => {
    logger.warn("Microphone stopped", { reason });
    recognizer.reset();
    if (started) deps.onMicrophone(false, "El micrófono dejó de responder. Sigo intentando conectarlo.");
  });
  mic.on("up", () => {
    if (started && recognizer.isReady()) deps.onMicrophone(true);
  });
  const stopHearing = () => {
    recognizer.stop();
    return mic.stop();
  };
  signal?.addEventListener("abort", stopHearing, { once: true });
  try {
    signal?.throwIfAborted();
    await recognizer.start();
    await mic.start();
    signal?.throwIfAborted();
    if (!recognizer.isReady()) throw new Error("VOSK_LOAD_FAILED: se cerró al empezar a oír");
  } catch (e) {
    await stopHearing();
    throw e;
  }
  started = true;

  // Only now: a voice that cannot start must not leave whisper-server running
  const whisper = parts.createWhisper();
  void whisper?.start().then((ok) => logger.info(ok ? "Whisper ready" : "Whisper not available, using Vosk only"));

  // The text always comes from Vosk, whatever the provider that refines it
  const wake = new VoskWakeWordDetector(config.wakeWord.phrases, config.wakeWord.sensitivity);
  const asked = process.env.EV_WAKE_PROVIDER?.trim();
  if (asked && asked !== "vosk" && asked !== "mock") logger.warn("EV_WAKE_PROVIDER is not supported, using vosk", { value: asked });
  conversation.attachVoice({
    pipeline: new VoicePipeline({
      logger,
      assistant: deps.assistant,
      wakeWordDetector: wake,
      sttProvider: createSTTProvider(config),
      ttsProvider: deps.tts,
      pronunciation: deps.pronunciation,
    }),
    wake,
    echoGuard: deps.echoGuard,
    ...(deps.calls ? { calls: deps.calls } : {}),
    forget: () => recognizer.reset(),
    ...(whisper ? { refine: (audio: Buffer) => (whisper.isReady() ? whisper.transcribePcm(audio) : Promise.resolve(null)) } : {}),
  });
  conversation.setListening(true);

  return {
    async stop() {
      conversation.setListening(false);
      await stopHearing();
      await whisper?.stop();
    },
  };
}
