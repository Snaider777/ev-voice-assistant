import type { AssistantResponse } from "../core/assistant/index.js";
import { commandBody } from "../core/text.js";
import type { PronunciationDictionary } from "../core/users/pronunciation.js";
import { readIntroduction, type UserMatcher } from "../core/users/session.js";
import type { UserProfile } from "../core/users/types.js";
import type { Logger } from "../logging/index.js";
import type { DesktopEvent } from "../ui/desktopBridge.js";
import type { EchoGuard } from "./echoGuard.js";
import type { VoicePipeline } from "./pipeline.js";
import type { SpeechOutput } from "./speechOutput.js";
import type { WakeWordDetector } from "./wakeword/types.js";
import { interruptionKind } from "./interruption.js";
import {
  fold,
  isCloseCommand,
  isMediaShortcut,
  isPauseCommand,
  isResumeWake,
  isStatusQuery,
  mergeTranscripts,
  normalizeTranscript,
  stripWakeWord,
} from "./transcript.js";
import { TurnAbortedError, TurnQueue, type Turn } from "./turnQueue.js";

export interface TurnCallbacks {
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
}
export interface PendingQuestion {
  id: string;
  message: string;
  expiresAt: number;
}

/** What the conversation needs from the assistant. */
export interface ConversationAssistant {
  handleText(input: string, options?: TurnCallbacks): Promise<AssistantResponse>;
  getActiveUserId(): string | null;
  getActiveProfile(): UserProfile | undefined;
  getProfile(userId: string): UserProfile | undefined;
  getPendingConfirmation(userId: string): PendingQuestion | null;
  resolveConfirmation(id: string, accept: boolean, options?: TurnCallbacks): Promise<AssistantResponse>;
}

export interface ConversationSettings {
  mediaWithoutWakeWord: boolean;
  followUpMs: number;
  acknowledgeAfterMs: number;
  turnTimeoutMs: number;
}

export interface ConversationOptions {
  assistant: ConversationAssistant;
  /** The registered profiles, to know when someone says who they are. */
  users: UserMatcher;
  pronunciation: PronunciationDictionary;
  settings: ConversationSettings;
  emit: (event: DesktopEvent) => void;
  logger: Logger;
  /** Ends EV after saying goodbye. */
  onShutdown: (farewell: string) => void;
  /** Called when another profile becomes active. */
  onUserChanged?: () => void;
  /** Called when EV's question was answered, cancelled or expired. */
  onQuestionClosed?: () => void;
  print?: (line: string) => void;
}

/** Speech output. Without it EV only writes. */
export interface ConversationSpeech {
  output: Pick<SpeechOutput, "speak" | "stop" | "isSpeaking">;
}

/** Everything that exists only while the microphone works. */
export interface ConversationVoice {
  pipeline: Pick<VoicePipeline, "handleVoiceText">;
  wake: Pick<WakeWordDetector, "detect" | "getSensitivity">;
  echoGuard: Pick<EchoGuard, "isActive" | "isEcho">;
  /** More precise transcription of the same audio, or null when unavailable. */
  refine?: (audio: Buffer) => Promise<string | null>;
  /** Drops the sentence being heard. */
  forget: () => void;
}

const NOISE = new Set(["se", "pues", "de", "la", "el", "un", "ah", "eh", "oh", "mm", "em"]);
const CONNECTOR = /^(?:y|tambi[eé]n|adem[aá]s)[\s,]+(?=\S)/i;
const DUPLICATE_MS = 2000;
const CONTINUATION_MS = 8000;
const RECENT_STOP_MS = 3000;
const DELTA_INTERVAL_MS = 80;
/** From this sensitivity, the everyday words that Vosk writes for "EV" also count. */
const WEAK_CALLS_FROM = 0.5;

type Speakable = { text: string; spokenText?: string; userId?: string | null; usedTool?: string };

/**
 * One conversation for the microphone, the window and the terminal. Decides what is meant for EV,
 * runs the turns in order and keeps the window informed.
 */
export class Conversation {
  private readonly turns: TurnQueue;
  private speech: ConversationSpeech | null = null;
  private voice: ConversationVoice | null = null;
  private listening = false;
  private paused = false;
  private acting = false;
  private spokenNow = "";
  private followUpUntil = 0;
  private followUpTimer: NodeJS.Timeout | null = null;
  private confirmationTimer: NodeJS.Timeout | null = null;
  private lastStatus = "";
  private lastConfirmation: string | null = null;
  private lastUserId: string | null = null;
  private lastHeard = { text: "", at: 0 };
  private lastAcceptedAt = 0;
  private lastStopAt = 0;
  private intake: Promise<unknown> = Promise.resolve();
  /** Sentences still being transcribed. stop() starts a new generation, which discards them. */
  private intakeWaiting = 0;
  private intakeGeneration = 0;
  /** "EV, para" stopped the voice, and its sentence is not finished yet. */
  private bargedIn = false;
  private closing = false;

  constructor(private readonly opts: ConversationOptions) {
    this.turns = new TurnQueue(opts.settings.turnTimeoutMs);
  }

  // ── Connections ────────────────────────────────────────────────────────

  attachSpeech(speech: ConversationSpeech): void {
    this.speech = speech;
  }

  attachVoice(voice: ConversationVoice): void {
    this.voice = voice;
  }

  /** The microphone started or stopped delivering audio. */
  setListening(listening: boolean): void {
    this.listening = listening;
    this.refreshStatus();
  }

  /** Wire to SpeechOutput.onStart / onEnd. */
  speechStarted(text: string): void {
    this.voice?.forget();
    this.spokenNow = text;
    this.refreshStatus();
  }
  speechEnded(): void {
    // What the microphone heard was EV itself, except when the user is talking over it
    if (!this.bargedIn) this.voice?.forget();
    this.bargedIn = false;
    this.spokenNow = "";
    this.openFollowUp();
    this.refreshStatus();
  }

  /** A tool is running: the window shows "executing" instead of "processing". */
  toolActivity(): void {
    if (!this.turns.isBusy()) return;
    this.acting = true;
    this.refreshStatus();
  }

  isPaused(): boolean {
    return this.paused;
  }
  /** Something is running, or an order is still being transcribed. */
  isBusy(): boolean {
    return this.turns.isBusy() || this.intakeWaiting > 0;
  }
  /** EV asked something and waits for a yes or a no. */
  hasQuestion(): boolean {
    return this.pending() !== null;
  }
  idle(): Promise<void> {
    return this.turns.idle();
  }

  // ── Input ──────────────────────────────────────────────────────────────

  /** Text from the window or the terminal. It never needs the wake word. */
  async handleTyped(input: string): Promise<void> {
    const text = input.trim();
    if (!text || this.closing) return;
    this.emitHeard(text);

    const stop = interruptionKind(text);
    if (stop === "polite" && this.isSpeaking()) return this.silence();
    if (stop && stop !== "polite") {
      if (this.isSpeaking() || this.isBusy()) return this.stop(stop === "cancel");
      if (!this.pending()) return this.reply("No hay nada en curso.");
    }
    if (isCloseCommand(text)) return this.close();
    if (isPauseCommand(text)) return this.voice ? this.pauseAndSay(text) : this.reply("La escucha por voz no está activa, así que no hay nada que pausar.");
    if (this.paused && isResumeWake(text) && !this.hasRequest(text)) return this.resumeAndGreet();
    if (isStatusQuery(text) && this.answerStatus(text)) return;

    if (this.isSpeaking()) await this.speech?.output.stop();
    await this.runTurn((turn, onDelta) => this.opts.assistant.handleText(text, { signal: turn.signal, onDelta }));
  }

  /** Text recognized so far while EV speaks: "EV, para" must work without waiting for silence. */
  handlePartial(partial: string): void {
    if (!this.voice || !this.isSpeaking()) return;
    const call = lastCall(partial);
    if (!call || !interruptionKind(call) || this.voice.echoGuard.isEcho(call)) return;
    this.bargedIn = true;
    this.silence();
  }

  /** A sentence from the microphone. `duringSpeech`: EV was speaking during part of it. */
  handleSpoken(raw: string, audio?: Buffer, duringSpeech = false): Promise<void> {
    if (!this.voice || this.closing) return Promise.resolve();
    const quick = normalizeTranscript(raw);
    if (!quick) return Promise.resolve();
    const { echoGuard } = this.voice;
    const overlapped = duringSpeech || echoGuard.isActive();

    // Stopping goes first: it never waits for the queue nor for Whisper
    const call = lastCall(quick);
    const candidate = overlapped ? (call ?? quick) : quick;
    const stop = interruptionKind(candidate);
    if (stop && !echoGuard.isEcho(candidate, overlapped)) {
      // "Gracias" ends the answer, but not a task that is still running
      if (stop === "polite" && this.isSpeaking()) return Promise.resolve(this.silence());
      if (stop !== "polite" && (this.isSpeaking() || this.isBusy())) return this.dropAll(stop === "cancel");
      // The voice it was meant for has already stopped
      if (duringSpeech || Date.now() - this.lastStopAt < RECENT_STOP_MS) return stop === "cancel" ? this.dropAll(true) : Promise.resolve();
    }

    if (overlapped) {
      // The recording mixes both voices, so only the words after the call are used
      return call && !echoGuard.isEcho(call, true) ? this.enqueueSpoken(call, undefined) : Promise.resolve();
    }
    if (NOISE.has(quick.toLowerCase()) && !this.pending()) return Promise.resolve();
    return this.enqueueSpoken(raw, audio);
  }

  /** Answer to a question from the window's buttons. */
  async confirm(id: string, accept: boolean): Promise<void> {
    if (this.pending()?.id !== id) {
      this.syncConfirmation(true);
      return this.reply("Esa pregunta ya no está vigente. Si aún lo quieres, pídemelo de nuevo.");
    }
    if (this.isSpeaking()) await this.speech?.output.stop();
    await this.runTurn((turn, onDelta) => this.opts.assistant.resolveConfirmation(id, accept, { signal: turn.signal, onDelta }));
  }

  /** Silences EV and cancels the running task (§35), from the window or the keyboard. */
  stop(dropQuestion = false): Promise<void> {
    this.voice?.forget();
    return this.dropAll(dropQuestion);
  }

  /** Also discards the sentences that are still being transcribed. */
  private dropAll(dropQuestion: boolean): Promise<void> {
    this.intakeGeneration++;
    return this.halt(dropQuestion);
  }

  private async halt(dropQuestion: boolean): Promise<void> {
    const cancelled = this.turns.abort();
    if (cancelled) this.opts.emit({ type: "activity", text: "Tarea cancelada" });
    this.silence();
    const pending = dropQuestion ? this.pending() : null;
    if (pending) await this.opts.assistant.resolveConfirmation(pending.id, false).catch(() => undefined);
    this.refreshStatus();
    this.syncConfirmation();
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.followUpUntil = 0;
    this.refreshStatus();
  }

  /** Says something nobody asked for, such as a reminder. Never interrupts. */
  announce(message: Speakable & { userId: string | null }): void {
    if (!this.closing) this.deliver(message);
  }

  /** Spoken and shown as activity: for notices that belong to no conversation. */
  notify(text: string): void {
    this.opts.print?.(`[EV] ${text}`);
    this.opts.emit({ type: "activity", text });
    this.say({ text });
  }

  /** Sends the current state again, for a window that has just opened. */
  sendState(): void {
    this.lastStatus = "";
    this.refreshStatus();
    this.syncConfirmation(true);
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.turns.abort();
    this.silence();
    for (const timer of [this.followUpTimer, this.confirmationTimer]) if (timer) clearTimeout(timer);
    this.opts.onShutdown(`${this.withName("Hasta luego")}. Cerrando EV.`);
  }

  // ── Microphone sentences ───────────────────────────────────────────────

  /** One sentence at a time: Whisper takes a moment and the order must be kept. */
  private enqueueSpoken(raw: string, audio: Buffer | undefined): Promise<void> {
    const generation = this.intakeGeneration;
    const dropped = () => this.closing || generation !== this.intakeGeneration;
    this.intakeWaiting++;
    const task = this.intake.then(async () => {
      const text = dropped() ? "" : await this.transcribe(raw, audio);
      if (!text || dropped()) return undefined;
      const now = Date.now();
      if (text === this.lastHeard.text && now - this.lastHeard.at < DUPLICATE_MS) return undefined;
      this.lastHeard = { text, at: now };
      return this.routeSpoken(text);
    });
    this.intake = task.catch(() => {}).finally(() => this.intakeWaiting--);
    // The turn itself is not awaited by the next sentence, or "cancela" would arrive too late
    return task.then((turn) => turn?.done).catch((e) => this.opts.logger.error("Voice turn failed", { error: (e as Error).message }));
  }

  private async transcribe(raw: string, audio: Buffer | undefined): Promise<string> {
    const { wake, refine } = this.voice!;
    const weakCalls = wake.getSensitivity() >= WEAK_CALLS_FROM;
    const quick = mergeTranscripts(raw, null, undefined, weakCalls);
    if (!audio || !refine) return quick;
    if (this.paused && !(await this.isWake(quick))) return quick;
    const startedAt = Date.now();
    const refined = await refine(audio).catch(() => null);
    // Off by default: it prints everything that was heard, also from other people
    if (process.env.EV_DEBUG_VOICE === "true") this.opts.print?.(`[EV voz] Vosk: "${raw}" | Whisper: "${refined ?? "-"}" (${Date.now() - startedAt} ms)`);
    // The name that only Vosk heard counts as far as the sensitivity allows
    return mergeTranscripts(raw, refined, undefined, weakCalls, await this.isWake(normalizeTranscript(raw)));
  }

  private async isWake(text: string): Promise<boolean> {
    return (await this.voice!.wake.detect(text)).detected;
  }

  private async routeSpoken(text: string): Promise<{ done: Promise<void> } | undefined> {
    const { assistant, settings, users } = this.opts;
    // Whisper may understand a "cancela" that Vosk did not. Sentences heard after it are still good
    const stop = interruptionKind(text);
    if (stop === "polite" && this.isSpeaking()) return void this.silence();
    if (stop && stop !== "polite" && (this.isSpeaking() || this.turns.isBusy())) return { done: this.halt(stop === "cancel") };

    const wake = await this.isWake(text);
    const activeUser = assistant.getActiveUserId();
    const inWindow = !this.paused && Date.now() < this.followUpUntil;
    // Naming a profile is not enough: "no soy Alex" and "llama a Sam" must not open it
    const said = stripWakeWord(text);
    const mayIntroduce = !activeUser && (wake || inWindow || (!this.paused && /^(?:(?:hola|hey|oye)\s+)?(?:soy|me\s+llamo)\s/i.test(text)));
    const nameOnly = mayIntroduce ? users.matchName(commandBody(said)) : null;
    const change = mayIntroduce ? readIntroduction(said, users) : null;
    // "Soy Sam Pérez" opens nothing by itself, but as an answer to "¿Eres Alex o Sam?" it gets the question again
    const introduces = nameOnly !== null || (change !== null && (change.certainty !== "doubtful" || inWindow));
    const continues = !this.paused && CONNECTOR.test(text) && Date.now() - this.lastAcceptedAt < CONTINUATION_MS;
    const media = !this.paused && settings.mediaWithoutWakeWord && isMediaShortcut(text);
    const resumes = this.paused && isResumeWake(text);
    const accepted = wake || resumes || introduces || (activeUser !== null && (inWindow || continues || media));
    if (!accepted) {
      // Someone else's conversation: it is not shown nor stored
      this.opts.logger.debug("Speech ignored", { length: text.length, paused: this.paused });
      return undefined;
    }

    this.lastAcceptedAt = Date.now();
    this.emitHeard(text);
    const now = (work: Promise<void>) => ({ done: work });

    if (this.paused) {
      if (!this.hasRequest(text)) return now(this.resumeAndGreet());
      this.setPaused(false);
    }
    if (wake && isCloseCommand(text)) return now(this.close());
    if (isPauseCommand(text)) return now(this.pauseAndSay(text));
    if (isStatusQuery(text) && this.answerStatus(text)) return now(Promise.resolve());
    if (this.isSpeaking()) await this.speech?.output.stop();

    if (nameOnly) {
      const name = assistant.getProfile(nameOnly)?.displayName ?? nameOnly;
      return now(this.runTurn((turn, onDelta) => assistant.handleText(`soy ${name}`, { signal: turn.signal, onDelta })));
    }
    if (!wake) {
      const request = text.replace(CONNECTOR, "");
      return now(this.runTurn((turn, onDelta) => assistant.handleText(request, { signal: turn.signal, onDelta })));
    }
    return now(
      this.runTurn(async (turn, onDelta) => {
        const res = await this.voice!.pipeline.handleVoiceText(text, { skipTts: true, signal: turn.signal, onDelta });
        return res && { text: res.displayText, spokenText: res.spokenText, userId: res.userId, usedTool: res.usedTool };
      }),
    );
  }

  /** False for "oye EV" or "despierta" alone. */
  private hasRequest(text: string): boolean {
    const rest = stripWakeWord(text);
    return /[\p{L}\p{N}]/u.test(rest) && !isResumeWake(rest) && !/^(?:despierta|despiertate)$/.test(fold(rest).trim());
  }

  // ── Turns ──────────────────────────────────────────────────────────────

  private async runTurn(work: (turn: Turn, onDelta: (text: string) => void) => Promise<Speakable | null>): Promise<void> {
    let turnId: string | undefined;
    const queued = this.turns.run(async (turn) => {
      turnId = turn.id;
      this.acting = false;
      this.refreshStatus();
      const deltas = this.deltaSender(turn);
      const waiting = setTimeout(() => {
        if (!turn.signal.aborted) this.say({ text: `${this.withName("Un momento")}, sigo en ello.` });
      }, this.opts.settings.acknowledgeAfterMs);
      try {
        return await work(turn, deltas.push);
      } finally {
        clearTimeout(waiting);
        deltas.flush();
      }
    });
    this.refreshStatus();
    try {
      const res = await queued;
      if (res?.text) this.deliver(res, turnId);
    } catch (e) {
      this.deliverFailure(e, turnId);
    } finally {
      this.acting = false;
      // The status goes first: when the profile changed, the window drops the card of the previous person
      this.refreshStatus();
      this.syncConfirmation();
      this.noticeUserChange();
    }
  }

  private deliverFailure(e: unknown, turnId: string | undefined): void {
    if (e instanceof TurnAbortedError) {
      if (e.reason === "timeout") this.deliver({ text: "Eso tardó demasiado y lo detuve. ¿Lo intento de nuevo?" }, turnId);
      return;
    }
    this.opts.logger.error("Turn failed", { error: (e as Error).message });
    this.deliver({ text: "Lo siento, algo falló y no pude terminar eso." }, turnId);
  }

  /** Groups the model's tokens so the window gets a few packets per second, not hundreds. */
  private deltaSender(turn: Turn): { push: (text: string) => void; flush: () => void } {
    let buffer = "";
    let timer: NodeJS.Timeout | null = null;
    const flush = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (buffer && !turn.signal.aborted) this.opts.emit({ type: "delta", id: turn.id, text: buffer });
      buffer = "";
    };
    return {
      push: (text) => {
        buffer += text;
        timer ??= setTimeout(flush, DELTA_INTERVAL_MS);
      },
      flush,
    };
  }

  private noticeUserChange(): void {
    const userId = this.opts.assistant.getActiveUserId();
    if (userId === this.lastUserId) return;
    this.lastUserId = userId;
    this.opts.onUserChanged?.();
  }

  // ── Output ─────────────────────────────────────────────────────────────

  /** `turnId` tells the window which streamed answer this one replaces. */
  private deliver(res: Speakable, turnId?: string): void {
    const userId = res.userId === undefined ? this.opts.assistant.getActiveUserId() : res.userId;
    this.opts.print?.(`[EV${userId ? ` · ${userId}` : ""}] ${res.text}`);
    this.opts.emit({ type: "response", ...(turnId ? { id: turnId } : {}), text: res.text, userId, ...(res.usedTool ? { usedTool: res.usedTool } : {}) });
    this.say({ ...res, userId });
  }

  /** Answers without going through the assistant. */
  private async reply(text: string): Promise<void> {
    this.deliver({ text });
  }

  private say(message: Speakable): void {
    if (this.speech) void this.speech.output.speak({ text: message.spokenText ?? message.text, display: message.text, userId: message.userId ?? null });
    else this.openFollowUp();
  }

  private silence(): void {
    this.lastStopAt = Date.now();
    this.speech?.output.stop().catch((e: Error) => this.opts.logger.warn("TTS stop failed", { error: e.message }));
  }

  private isSpeaking(): boolean {
    return this.speech?.output.isSpeaking() ?? false;
  }

  private emitHeard(text: string): void {
    this.opts.emit({ type: "heard", text, userId: this.opts.assistant.getActiveUserId() });
  }

  private withName(base: string): string {
    const name = this.opts.assistant.getActiveProfile()?.displayName;
    return name ? `${base}, ${name}` : base;
  }

  // ── Pause, greeting and status questions ───────────────────────────────

  private async pauseAndSay(text: string): Promise<void> {
    this.setPaused(true);
    const resting = /descans|dorm|duerm/.test(fold(text));
    return this.reply(resting ? "Entendido, descansando. Di Oye EV o despierta cuando me necesites." : "Entendido, en pausa. Di Oye EV cuando quieras volver.");
  }

  private async resumeAndGreet(): Promise<void> {
    this.setPaused(false);
    return this.reply(`¡${this.withName("Hola de nuevo")}! ¿En qué te ayudo?`);
  }

  /** False when the question is better answered by the assistant. */
  private answerStatus(text: string): boolean {
    if (this.turns.isBusy()) {
      this.deliver({ text: `${this.withName("Sigo aquí")}. Todavía estoy con tu pedido.` });
      return true;
    }
    if (!/ahi|escuchas|oyes/.test(fold(text))) return false;
    this.deliver({ text: `${this.withName("Aquí estoy")}. ¿Qué necesitas?` });
    return true;
  }

  // ── State for the window ───────────────────────────────────────────────

  private pending(): PendingQuestion | null {
    const user = this.opts.assistant.getActiveUserId();
    return user ? this.opts.assistant.getPendingConfirmation(user) : null;
  }

  private syncConfirmation(force = false): void {
    const pending = this.pending();
    const id = pending?.id ?? null;
    if (!force && id === this.lastConfirmation) return;
    const closed = this.lastConfirmation !== null && id === null;
    this.lastConfirmation = id;
    if (this.confirmationTimer) clearTimeout(this.confirmationTimer);
    this.confirmationTimer = null;
    this.opts.emit({ type: "confirmation", userId: this.opts.assistant.getActiveUserId(), pending: pending && { id: pending.id, message: pending.message, expiresAt: pending.expiresAt } });
    if (pending) {
      this.confirmationTimer = setTimeout(() => this.syncConfirmation(), Math.max(0, pending.expiresAt - Date.now()) + 50);
      this.confirmationTimer.unref();
    }
    if (closed) this.opts.onQuestionClosed?.();
  }

  /** After EV speaks, the user can answer for a while without the wake word. */
  private openFollowUp(): void {
    if (!this.voice || this.paused || this.closing) return;
    this.followUpUntil = Date.now() + this.opts.settings.followUpMs;
    if (this.followUpTimer) clearTimeout(this.followUpTimer);
    this.followUpTimer = setTimeout(() => this.refreshStatus(), this.opts.settings.followUpMs + 10);
    this.followUpTimer.unref();
  }

  private currentState(): string {
    if (this.isSpeaking()) return "speaking";
    if (this.turns.isBusy()) return this.acting ? "executing" : "processing";
    if (this.paused) return "paused";
    return this.listening && Date.now() < this.followUpUntil ? "listening" : "idle";
  }

  private refreshStatus(): void {
    if (this.closing) return;
    const state = this.currentState();
    const status = {
      state,
      isListening: this.listening && !this.paused,
      activeUserId: this.opts.assistant.getActiveUserId(),
      isSpeaking: state === "speaking",
      spokenText: state === "speaking" ? this.spokenNow : "",
    };
    const key = JSON.stringify(status);
    if (key === this.lastStatus) return;
    this.lastStatus = key;
    this.opts.emit({ type: "status", status });
  }
}

/** The part of a sentence that calls EV: "…tres opciones oye EV para" → "oye EV para". */
function lastCall(text: string): string | null {
  // Over EV's voice Vosk may write everyday words for the name ("oye vi para"), and nobody else would be told to stop
  const order = /(?:^|\s)(?:(?:oye|hola|hey|ey)\s+(?:vi|di|beat|david|gaby)|(?:y|ay|ai)\s+vi)\s+(.+)$/i.exec(text)?.[1];
  const stop = order ? interruptionKind(order) : null;
  if (stop && stop !== "polite") return `oye EV ${order}`;
  const re = /(?:^|\s)((?:(?:oye|hola|hey|ey)\s+(?:ev|ivi|ivy|ibi|eve|heidi|heydi|y\s+ve|y\s+vi)|ev|ivi|ivy|ibi)(?![\wáéíóúñ]).*)$/i;
  let found: string | null = null;
  for (let rest = text, m = re.exec(rest); m; m = re.exec(rest)) {
    found = m[1]!;
    rest = found.replace(/^(?:(?:oye|hola|hey|ey)\s+)?\S+/i, "");
  }
  return found;
}
