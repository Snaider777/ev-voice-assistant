import type { Logger } from "../logging/index.js";
import type { Assistant } from "../core/assistant/index.js";
import type { SpeechRecognitionProvider } from "../providers/stt/types.js";
import type { TextToSpeechProvider } from "../providers/tts/types.js";
import type { WakeWordDetector } from "./wakeword/types.js";
import type { SpeakerIdentificationService } from "./speaker/types.js";
import { isInterruptionCommand } from "./interruption.js";
import { hasWakeWord, stripWakeWord } from "./transcript.js";
import type { VoiceState, VoiceStatus, AudioBuffer } from "./types.js";
import { PronunciationDictionary } from "../core/users/pronunciation.js";

/**
 * VoicePipeline §18 §35
 * Microphone → WakeWord → Listening → STT → UserIdentification → Intent (Assistant) → TTS → idle
 * Privacy: raw audio not uploaded continuously, never stored permanently (§18).
 */
export interface VoicePipelineOptions {
  logger: Logger;
  assistant: Assistant;
  wakeWordDetector: WakeWordDetector;
  sttProvider: SpeechRecognitionProvider;
  ttsProvider: TextToSpeechProvider;
  speakerService?: SpeakerIdentificationService;
  pronunciation?: PronunciationDictionary;
}

export interface VoiceTurnOptions {
  /** The caller speaks the answer itself. */
  skipTts?: boolean;
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
}

export interface VoiceTurnResult {
  spokenText: string;
  displayText: string;
  usedTool?: string;
  /** Who the answer is for. Missing when EV was interrupted. */
  userId?: string | null;
}

export class VoicePipeline {
  private logger: Logger;
  private assistant: Assistant;
  private wakeWordDetector: WakeWordDetector;
  private stt: SpeechRecognitionProvider;
  private tts: TextToSpeechProvider;
  private speaker?: SpeakerIdentificationService;
  private pronunciation: PronunciationDictionary;
  private state: VoiceState = "idle";
  private speaking = false;
  private shouldStopSpeaking = false;
  private listeners: Array<(status: VoiceStatus) => void> = [];
  private awaitingIdentificationUntil: number | null = null;

  constructor(opts: VoicePipelineOptions) {
    this.logger = opts.logger.child("voice-pipeline");
    this.assistant = opts.assistant;
    this.wakeWordDetector = opts.wakeWordDetector;
    this.stt = opts.sttProvider;
    this.tts = opts.ttsProvider;
    this.speaker = opts.speakerService;
    this.pronunciation = opts.pronunciation ?? new PronunciationDictionary();
  }

  getState(): VoiceState {
    return this.state;
  }

  getStatus(): VoiceStatus {
    return {
      state: this.state,
      activeUserId: this.assistant.getActiveUserId(),
      isSpeaking: this.speaking,
      isListening: this.state === "listening",
    };
  }

  onStatusChange(cb: (status: VoiceStatus) => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb);
    };
  }

  private setState(s: VoiceState): void {
    this.state = s;
    this.logger.debug("Voice state", { state: s });
    const status = this.getStatus();
    for (const cb of this.listeners) cb(status);
  }

  /** Interruption §35 — stop speaking immediately */
  async interrupt(): Promise<void> {
    this.shouldStopSpeaking = true;
    this.speaking = false;
    if (this.tts.stop) await this.tts.stop();
    this.logger.info("Interrupted speaking");
    this.setState("idle");
  }

  /**
   * Handle raw text input as if it came from wake-word + STT.
   * Useful for testing without real mic: input like "Hola EV, abre GitHub"
   */
  async handleVoiceText(rawInput: string, options: VoiceTurnOptions = {}): Promise<VoiceTurnResult | null> {
    // Speaking gives way to the user. A stop phrase ends the turn; anything else is still processed.
    if (this.speaking) {
      const stopOnly = isInterruptionCommand(rawInput);
      if (stopOnly || hasWakeWord(rawInput)) await this.interrupt();
      if (stopOnly) return { spokenText: "", displayText: "(interrumpido)" };
    }

    // Wake-word detection §18
    const wake = await this.wakeWordDetector.detect(rawInput);
    if (!wake.detected) {
      this.logger.debug("Wake word not detected", { input: rawInput.slice(0, 80) });
      return null;
    }

    this.logger.info("Wake word detected", { phrase: wake.phrase, confidence: wake.confidence });
    this.setState("listening");

    // Extract utterance after wake word (if text contains it)
    const utterance = this.extractUtterance(rawInput, wake.phrase);

    // If no utterance after wake word, just greet with identification
    if (!utterance || utterance.trim().length === 0) {
      this.setState("processing");
      // Greet
      const active = this.assistant.getActiveUserId();
      let greetText: string;
      if (!active) {
        greetText = `Dime, ¿qué necesitas? ${this.assistant.whoAreYouQuestion()}`;
      } else {
        const profile = this.assistant.getActiveProfile();
        greetText = `Dime, ${profile?.displayName ?? active} ¿qué necesitas?`;
      }
      if (options.skipTts) {
        return { spokenText: this.pronunciation.applyToText(greetText), displayText: greetText };
      }
      return await this.speak(greetText);
    }

    // STT step — if rawInput was text, simulate STT transcribeText
    this.setState("processing");
    let transcriptText = utterance;
    let transcriptLang = "es";
    if (this.stt.transcribeText) {
      const tr = await this.stt.transcribeText(utterance);
      transcriptText = tr.text;
      transcriptLang = tr.language;
      this.logger.debug("STT", { text: transcriptText, language: transcriptLang, confidence: tr.confidence });
    } else {
      // fallback: encode utterance as audio bytes and transcribe
      const audio: AudioBuffer = new TextEncoder().encode(utterance);
      const tr = await this.stt.transcribe(audio);
      transcriptText = tr.text || utterance;
    }

    // Explicit switch: the name (or one of its configured aliases, for Vosk mishearings) of a registered profile
    const hasExplicitSwitch = this.assistant.matchUserInText(transcriptText) !== null;

    // Speaker identification §6 (optional)
    const speakerResult = await this.tryIdentifySpeaker(transcriptText);
    if (speakerResult && speakerResult.userId && speakerResult.confidence >= 0.7) {
      if (this.assistant.getActiveUserId() !== speakerResult.userId) {
        this.logger.info("Speaker identified", { userId: speakerResult.userId, confidence: speakerResult.confidence });
        const identified = this.assistant.getProfile(speakerResult.userId);
        await this.assistant.handleText(`EV, soy ${identified?.displayName ?? speakerResult.userId}`);
      }
    } else if (!hasExplicitSwitch && speakerResult && speakerResult.confidence < 0.5 && !this.assistant.getActiveUserId()) {
      this.awaitingIdentificationUntil = Date.now() + 60000; // 60s para responder "soy <nombre>" sin wake
      const askId = `No pude identificarte con suficiente confianza. ${this.assistant.whoAreYouQuestion()}`;
      if (options.skipTts) {
        return { spokenText: this.pronunciation.applyToText(askId), displayText: askId };
      }
      return await this.speak(askId);
    }

    // Forward to Assistant (handles user switching, memory, tools, LLM)
    const response = await this.assistant.handleText(transcriptText, { signal: options.signal, onDelta: options.onDelta });

    // If assistant asks for clarification due to no active user, speak it
    // Always speak assistant's response
    if (options.skipTts) {
      return { spokenText: response.spokenText, displayText: response.text, usedTool: response.usedTool, userId: response.userId };
    }
    return await this.speak(response.spokenText);
  }

  /** Handle AudioBuffer directly (real mic path). */
  async handleAudio(audio: AudioBuffer): Promise<{ spokenText: string; displayText: string } | null> {
    // Si estamos esperando identificación, acepta "soy <nombre>" o solo el nombre sin wake por 60s
    const awaiting = this.awaitingIdentificationUntil !== null && Date.now() < this.awaitingIdentificationUntil;
    if (awaiting) {
      let text: string;
      try {
        const tr = await this.stt.transcribe(audio);
        text = tr.text?.trim() ?? "";
        if (text) this.logger.info("Heard (awaiting)", { text: text.slice(0, 80) });
      } catch {
        try { text = new TextDecoder().decode(audio).trim(); } catch { text = ""; }
      }
      if (!text) return null;
      const matched = this.assistant.matchUserInText(text);
      if (!matched) {
        this.logger.debug("Awaiting identification, pero no nombra un perfil, ignorado", { text: text.slice(0, 40) });
        return null;
      }
      this.awaitingIdentificationUntil = null;
      const toHandle = `soy ${this.assistant.getProfile(matched)?.displayName ?? matched}`;
      const res = await this.assistant.handleText(toHandle);
      return this.speak(res.spokenText);
    }

    // Si no hay usuario activo y nombra un perfil sin wake, trátalo directo (crítico para conversación natural)
    if (!this.assistant.getActiveUserId()) {
      try {
        const trCheck = await this.stt.transcribe(audio);
        const matchedCheck = this.assistant.matchUserInText(trCheck.text ?? "");
        if (matchedCheck) {
          const toHandle = `soy ${this.assistant.getProfile(matchedCheck)?.displayName ?? matchedCheck}`;
          const res = await this.assistant.handleText(toHandle);
          this.awaitingIdentificationUntil = null;
          return this.speak(res.spokenText);
        }
      } catch {}
    }

    // Siempre loguea lo escuchado (incluso silencio) para debug en tiempo real — ahora en INFO para que lo veas
    try {
      const trDbg = await this.stt.transcribe(audio).catch(() => ({ text: "" } as never));
      const dbgText = trDbg.text?.trim() ?? "";
      if (dbgText) this.logger.info("Heard", { text: dbgText.slice(0, 80), len: audio.length });
      else this.logger.info("Heard (vacío/silencio)", { len: audio.length });
    } catch (e) {
      this.logger.info("Heard error", { error: (e as Error).message, len: audio.length });
    }
    // Intento 1: si el buffer es texto codificado (tests), úsalo directo
    let asText: string;
    try {
      const decoded = new TextDecoder().decode(audio).trim();
      const isTextLike = decoded.length > 0 && decoded.length < 500 && /^[\x20-\x7E\xC0-\xFF\s.,¡!¿?áéíóúñÁÉÍÓÚÑ]+$/.test(decoded) && !decoded.includes("\uFFFD");
      if (isTextLike) {
        asText = decoded;
        const wake = await this.wakeWordDetector.detect(asText);
        if (!wake.detected) {
          if (asText.length > 2) this.logger.info("Heard (no wake)", { text: asText.slice(0, 60) });
          return null;
        }
        return this.handleVoiceText(asText);
      }
    } catch {}

    // Intento 2: audio PCM real — wake detection sobre PCM (Vosk)
    const wake = await this.wakeWordDetector.detect(audio);
    if (!wake.detected) return null;
    this.logger.info("Wake word detected (PCM)", { phrase: wake.phrase, confidence: wake.confidence });

    // Transcribe el mismo buffer para obtener texto completo (wake + comando si están juntos)
    let transcript = "";
    try {
      const tr = await this.stt.transcribe(audio);
      transcript = tr.text?.trim() ?? "";
      if (transcript) this.logger.info("Heard (PCM)", { text: transcript.slice(0, 80) });
    } catch {
      transcript = "";
    }
    if (!transcript) {
      try { transcript = new TextDecoder().decode(audio).trim(); } catch { transcript = ""; }
    }
    if (!transcript) return this.handleVoiceText(wake.phrase ?? "Hola EV");
    return this.handleVoiceText(transcript);
  }

  private async speak(text: string): Promise<{ spokenText: string; displayText: string }> {
    const spoken = this.pronunciation.applyToText(text);
    this.speaking = true;
    this.shouldStopSpeaking = false;
    this.setState("speaking");

    // Muestra en consola ANTES de sintetizar (para que el usuario vea qué dirá EV, manteniendo el texto escrito)
    console.log(`\n[EV habla → ${text.slice(0, 120)}]`);

    let result: import("../providers/tts/types.js").SynthesisResult;
    try {
      result = await this.tts.synthesize(spoken, {
        voice: this.assistant.getActiveProfile()?.preferences.voice ?? "default",
        speed: this.assistant.getActiveProfile()?.preferences.speechRate ?? 1.0,
        language: this.assistant.getActiveProfile()?.language ?? "es",
      });
    } catch (e) {
      // TTS falló — no crashear el pipeline de voz
      this.logger.warn("TTS synthesize failed", { error: (e as Error).message?.slice(0, 120) });
      this.speaking = false;
      this.setState("idle");
      return { spokenText: spoken, displayText: text };
    }

    if (this.shouldStopSpeaking) {
      this.speaking = false;
      this.setState("idle");
      return { spokenText: "", displayText: "(interrumpido)" };
    }

    this.logger.info("TTS synthesized", { text: result.text.slice(0, 80), voice: result.voice, duration: result.duration });

    this.speaking = false;
    this.setState("idle");
    return { spokenText: result.text, displayText: text };
  }

  /** The request without the wake word, wherever it was said: "oye EV, abre X" or "abre X, EV". */
  private extractUtterance(fullText: string, phrase?: string): string {
    let rest = stripWakeWord(fullText);
    if (rest === fullText.trim() && phrase) {
      const idx = fullText.toLowerCase().indexOf(phrase.toLowerCase());
      if (idx >= 0) {
        const after = fullText.slice(idx + phrase.length).replace(/^[\s,:-]+/, "").trim();
        rest = after || fullText.slice(0, idx).replace(/[\s,:-]+$/, "").trim();
      }
    }
    // Only a call for attention: greet instead of asking the model
    return /^(?:por\s+favor|me\s+escuchas|est[aá]s\s+ah[ií])\??$/i.test(rest) || !/[\p{L}\p{N}]/u.test(rest) ? "" : rest;
  }

  private async tryIdentifySpeaker(text: string): Promise<{ userId: string | null; confidence: number } | null> {
    if (!this.speaker) return null;
    if (this.speaker.identifyText) {
      return this.speaker.identifyText(text);
    }
    const audio = new TextEncoder().encode(text);
    return this.speaker.identify(audio);
  }
}
