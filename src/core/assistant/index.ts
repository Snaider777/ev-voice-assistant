import { resolveTimeZone, type AppConfig } from "../../config/index.js";
import type { Logger } from "../../logging/index.js";
import type { MessagingStore } from "../../tools/messaging/store.js";
import { describeWhen, extractWhen, relativeTime, withoutRepetition } from "../../tools/productivity/when.js";
import type { SystemTray } from "../../tools/system/tray.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { BrowserAutomationService } from "../../tools/browser/types.js";
import { createWebResearchTool } from "../../tools/web/index.js";
import { detectBrowserIntent, type BrowserIntent } from "../intents/browser.js";
import { detectToolIntent } from "../intents/detect.js";
import { parseMusicIntent } from "../intents/music.js";
import { detectSystemIntent, detectTrayIntent, type SystemIntent } from "../intents/system.js";
import type { ToolIntent } from "../intents/types.js";
import { onlyOnce } from "../intents/everyday.js";
import type { BaseMemoryStore } from "../memory/base.js";
import type { MemoryEntry } from "../memory/types.js";
import type { PromptDraftSession } from "../prompt-draft/session.js";
import { commandBody, phraseOf } from "../text.js";
import type { PronunciationDictionary } from "../users/pronunciation.js";
import type { UserRegistry } from "../users/registry.js";
import type { SessionManager } from "../users/session.js";
import type { UserProfile } from "../users/types.js";
import { BrowserActions } from "./browserActions.js";
import { copyToClipboard } from "./clipboard.js";
import { isBareOrder, isNo, isOwnOrder, isYes, PendingConfirmations, type PendingAction } from "./confirmations.js";
import { CANCELLED, isAbort } from "./errors.js";
import { FoundFiles, openOptions, type FoundFile } from "./foundFiles.js";
import { ActionGate, type Action } from "./gate.js";
import { ConversationHistory } from "./history.js";
import { greeting, Identity } from "./identity.js";
import { LLMTurn } from "./llmTurn.js";
import { MemoryCommands } from "./memoryCommands.js";
import { MusicController } from "./music.js";
import { asksTwoThings, splitOrders } from "./orders.js";
import { buildSystemPrompt } from "./prompt.js";
import { PromptDrafting, type WebAI } from "./promptDrafting.js";
import { joined, LEFT_OUT } from "./replies.js";
import { Tasks } from "./tasks.js";
import { ToolRunner } from "./toolRunner.js";
import type { AssistantEvent, AssistantOptions, AssistantResponse, HandleOptions, PendingConfirmation, Reply, Turn } from "./types.js";

export type { AssistantEvent, AssistantOptions, AssistantResponse, HandleOptions, PendingConfirmation } from "./types.js";
export { friendlyBrowserMessage as friendlyBrowserError } from "../../tools/browser/errors.js";

/** "Cancela" stops what is running. Stopping the voice belongs to the conversation (src/voice). */
const CANCEL = /^(?:cancela(?:r|lo|la)?(?: (?:la |esa |esta )?(?:tarea|busqueda|investigacion))?|detente|para(?: ya)?|olvidalo|dejalo|stop|cancel(?: (?:the )?task)?)$/;
/** Actions that prepare something to send: from then on, "envíalo" is about that. */
const PREPARES = new Set(["prepare_message", "fill_form", "upload_file_to_ai"]);
/** Characters of memories in every request to the model. */
const MEMORY_CHARS = 1200;
const SHARED_CHARS = 600;
const REMINDER_ANSWER_MS = 2 * 60_000;
/** Stands in the conversation for external text that EV read; the text itself is in the marked data of the tool. */
const READ_ALOUD = "Eso es lo que encontré.";
/** Rules without free text, safe to run as one half of a sentence. */
const EXACT_ORDERS = new Set([
  "set_volume", "launch_application", "open_user_folder", "get_time", "get_weather", "system_status", "create_reminder", "list_reminders", "create_note", "list_notes",
  "navigate_to_url", "open_tab", "close_tab", "open_browser", "open_chatgpt", "open_gemini", "open_spotify",
]);

/**
 * Receives what a user says and answers. Precise rules go first because they are instant and work offline;
 * everything else goes to the model, which can ask for tools. Every action passes through ActionGate.
 */
export class Assistant {
  private readonly config: AppConfig;
  private readonly logger: Logger;
  private readonly users: UserRegistry;
  private readonly sessions: SessionManager;
  private readonly memory: BaseMemoryStore;
  private readonly tools: ToolRegistry;
  private readonly pronunciation: PronunciationDictionary;
  private readonly browser?: BrowserAutomationService;
  private readonly systemTray?: SystemTray;
  private readonly messages?: MessagingStore;
  private onEvent?: (event: AssistantEvent) => void;

  private readonly pendingConfirmations = new PendingConfirmations((userId, pending) => this.emit({ type: "confirmation", pending, userId }));
  private readonly history: ConversationHistory;
  private readonly foundFiles = new FoundFiles();
  /** "Recuérdame comprar pan" without a time: waiting for "mañana a las 9". */
  private readonly openReminders = new Map<string, { text: string; at: number }>();
  /** Requests in progress of each user, by the signal of their turn. */
  private readonly running = new Map<string, Map<AbortSignal, AbortController>>();

  private readonly identity: Identity;
  private readonly gate: ActionGate;
  private readonly runner: ToolRunner;
  private readonly memoryCommands: MemoryCommands;
  private readonly drafting: PromptDrafting;
  private readonly music: MusicController;
  private readonly browserActions?: BrowserActions;
  private readonly tasks?: Tasks;
  private readonly llmTurn: LLMTurn;

  constructor(opts: AssistantOptions) {
    const { config, llm, users, sessions, memory, tools, permissions, browser, webResearch } = opts;
    const logger = opts.logger.child("assistant");
    const emit = (event: AssistantEvent) => this.emit(event);
    const pending = this.pendingConfirmations;
    this.config = config;
    this.logger = logger;
    this.users = users;
    this.sessions = sessions;
    this.memory = memory;
    this.tools = tools;
    this.pronunciation = opts.pronunciation;
    this.browser = browser;
    this.systemTray = opts.systemTray;
    this.messages = opts.messagingStore;
    this.onEvent = opts.onEvent;
    if (webResearch && !tools.has("web_research")) tools.register(createWebResearchTool(webResearch));

    this.history = new ConversationHistory(opts.context);
    this.identity = new Identity(users, sessions);
    this.gate = new ActionGate({ permissions, pending, logger });
    this.runner = new ToolRunner({ tools, gate: this.gate, history: this.history, foundFiles: this.foundFiles, logger, emit, dateFormat: () => this.dateFormat() });
    const isCommand = (text: string) => this.isCommand(text);
    this.memoryCommands = new MemoryCommands({ memory, users, enabled: config.memory.enabled, pending, history: this.history, isCommand });
    this.drafting = new PromptDrafting({ browser, llm, gate: this.gate, logger, copyText: opts.copyText ?? copyToClipboard, isCommand });
    this.music = new MusicController({ browser, config: config.music, logger, emit });
    if (browser) this.browserActions = new BrowserActions({ browser, music: this.music, drafting: this.drafting, foundFiles: this.foundFiles, logger, emit });
    if (opts.planner && opts.agent) this.tasks = new Tasks({ planner: opts.planner, agent: opts.agent, llm, pending, emit });
    this.llmTurn = new LLMTurn({ llm, tools, runner: this.runner, history: this.history, logger, context: (turn, offered) => this.contextFor(turn, offered) });
  }

  // ── State for the window and the voice ──

  /** Connects the window after the assistant is built. */
  setEventListener(listener: ((event: AssistantEvent) => void) | undefined): void {
    this.onEvent = listener;
  }

  getPending(userId: string): PendingAction | undefined {
    return this.pendingConfirmations.current(userId);
  }

  clearPending(userId: string): void {
    this.pendingConfirmations.delete(userId);
  }

  /** The question that user has to answer, if any. */
  getPendingConfirmation(userId: string): PendingConfirmation | null {
    return this.pendingConfirmations.view(userId);
  }

  getActiveUserId(): string | null {
    return this.sessions.getActiveUserId();
  }

  /** Id of the registered user named in the text (display name, spoken name or alias), or null. */
  matchUserInText(text: string): string | null {
    return this.users.matchInText(text);
  }

  getProfile(userId: string): UserProfile | undefined {
    return this.users.get(userId);
  }

  /** "¿Eres Alex o Sam?" with the configured profiles. */
  whoAreYouQuestion(): string {
    return this.users.whoAreYouQuestion();
  }

  getActiveProfile(): UserProfile | undefined {
    return this.identity.active();
  }

  getPromptSession(userId: string): PromptDraftSession {
    return this.drafting.session(userId);
  }

  getActiveAI(userId: string): WebAI {
    return this.drafting.getActiveAI(userId);
  }

  setActiveAI(userId: string, ai: WebAI): void {
    this.drafting.setActiveAI(userId, ai);
  }

  getLastFoundFiles(userId: string): FoundFile[] {
    return this.foundFiles.list(userId);
  }

  // ── Requests ──

  async handleText(input: string, options: HandleOptions = {}): Promise<AssistantResponse> {
    const text = input.trim();
    if (!text) return this.respond({ text: "¿Sí? Te escucho." }, this.getActiveUserId());

    const active = this.getActiveUserId();
    const dictating = active !== null && this.drafting.isDrafting(active);
    const switchTo = this.identity.switchRequest(text, dictating);
    if (switchTo) return this.switchUser(switchTo.userId, switchTo.rest, options);
    const about = this.identity.answer(text) ?? (dictating ? null : this.identity.doubt(text));
    if (about) {
      // "Sí" to "¿Eres Alex o Sam?" must not answer the question that was open before
      if (active && about.asksName) this.pendingConfirmations.delete(active);
      return this.respond(about, active);
    }

    const profile = this.getActiveProfile();
    if (!profile) return this.respond({ text: this.identity.notIdentified() }, null);
    return this.runTurn(text, profile, options, (turn) => this.answer(turn));
  }

  /**
   * Answers a question from the window. With only the id, the question belongs to whoever has it.
   * Null (or a sentence, in the short form) when that question is no longer open.
   */
  resolveConfirmation(userId: string, id: string, accept: boolean, options?: HandleOptions): Promise<AssistantResponse | null>;
  resolveConfirmation(id: string, accept: boolean, options?: HandleOptions): Promise<AssistantResponse>;
  async resolveConfirmation(first: string, second: string | boolean, third?: boolean | HandleOptions, fourth?: HandleOptions): Promise<AssistantResponse | null> {
    const short = typeof second === "boolean";
    const id = short ? first : second;
    const accept = short ? second : third === true;
    const options = (short ? (third as HandleOptions | undefined) : fourth) ?? {};
    const userId = short ? this.pendingConfirmations.ownerOf(id) : first;
    const pending = userId ? this.pendingConfirmations.current(userId) : undefined;
    const profile = userId ? this.users.get(userId) : undefined;
    // A question of another profile cannot be answered from this session (§12)
    if (!pending || !profile || pending.id !== id || userId !== this.getActiveUserId()) {
      return short ? this.respond({ text: "Esa pregunta ya no está activa. Pídemelo de nuevo." }, this.getActiveUserId()) : null;
    }
    return this.runTurn(accept ? "sí" : "no", profile, options, (turn) => this.settle(turn, pending, accept));
  }

  detectBrowserIntentPublic(input: string): BrowserIntent | null {
    return this.detectBrowserIntent(input);
  }

  // ── Turn ──

  /** Runs a request with its own cancellation, and keeps it in the user's conversation. */
  private async runTurn(input: string, profile: UserProfile, options: HandleOptions, handler: (turn: Turn) => Promise<Reply>): Promise<AssistantResponse> {
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const turn: Turn = { input, userId: profile.id, profile, signal, tools: [], ...(options.onDelta ? { onDelta: options.onDelta } : {}) };
    const mine = this.running.get(profile.id) ?? new Map<AbortSignal, AbortController>();
    this.running.set(profile.id, mine.set(signal, controller));
    this.sessions.touch();
    try {
      const reply = await handler(turn);
      if (turn.tools.some((t) => PREPARES.has(t.name))) this.drafting.displace(profile.id);
      if (!reply.forget) this.history.record(profile.id, { user: input, assistant: reply.external ? READ_ALOUD : (reply.spoken ?? reply.text), tools: turn.tools });
      if (this.getActiveUserId() !== profile.id) {
        // Someone else is in front now: the answer is private (§12)
        return this.respond({ text: `Cambiamos de perfil, así que no digo aquí la respuesta para ${profile.displayName}.` }, this.getActiveUserId());
      }
      // Opened only now, with the text that has the question. One asked during the turn goes first
      if (reply.offer && !this.pendingConfirmations.current(profile.id)) this.pendingConfirmations.ask(profile.id, reply.offer);
      return this.respond(reply, profile.id);
    } catch (e) {
      if (isAbort(e, signal)) return this.respond({ text: CANCELLED }, profile.id);
      this.logger.error("Request failed", { userId: profile.id, error: (e as Error).message?.slice(0, 200) });
      return this.respond({ text: "Tuve un problema y no pude completar eso." }, profile.id);
    } finally {
      mine.delete(signal);
    }
  }

  private async answer(turn: Turn): Promise<Reply> {
    const { userId, input } = turn;
    return (
      (await this.answerPending(turn)) ??
      (await this.answerReminder(turn)) ??
      (this.drafting.isDrafting(userId) ? unrecorded(await this.drafting.handle(turn)) : null) ??
      unrecorded(await this.memoryCommands.handle(turn)) ??
      (await this.followFoundFile(turn)) ??
      this.cancel(turn) ??
      unrecorded(await this.drafting.handle(turn)) ??
      (await this.sendPrepared(turn)) ??
      (await this.runPlan(turn)) ??
      (await this.runOrders(turn)) ??
      (await this.runAction(turn)) ??
      (await this.runTool(turn)) ??
      this.controlListening(input) ??
      (await this.llmTurn.run(turn))
    );
  }

  /** "Sí" or "no" to EV's last question. Any other sentence is a new request and drops the question. */
  private async answerPending(turn: Turn): Promise<Reply | null> {
    const pending = this.pendingConfirmations.current(turn.userId);
    const accept = isYes(turn.input, pending);
    if (!pending) {
      if (this.pendingConfirmations.takeExpired(turn.userId) && accept) return { text: "Esa pregunta ya venció, así que no hice nada. Pídemelo de nuevo." };
      const lone = /^(?:si|no|yes)$/.test(phraseOf(turn.input));
      return lone && !this.openReminders.has(turn.userId) && !this.memoryCommands.isWaiting(turn.userId) && !this.drafting.isOpen(turn.userId) && !this.history.endedInQuestion(turn.userId)
        ? { text: "No hay ninguna pregunta pendiente. ¿Qué necesitas?", forget: true }
        : null;
    }
    if (accept || isNo(turn.input, pending)) return this.settle(turn, pending, accept);
    this.pendingConfirmations.delete(turn.userId);
    // "Guárdalo" to "¿Lo borro?" is neither a yes nor a request that can be understood alone
    const understood = this.drafting.isDrafting(turn.userId) || this.foundFiles.followUp(turn.userId, turn.input) !== null;
    return isBareOrder(turn.input) && !understood ? { text: "No hice nada. ¿Qué quieres que haga?" } : null;
  }

  private async settle(turn: Turn, pending: PendingAction, accept: boolean): Promise<Reply> {
    this.pendingConfirmations.delete(turn.userId);
    this.logger.info("Confirmation answered", { action: pending.toolName, userId: turn.userId, accept });
    if (accept) return pending.run ? pending.run(turn) : (await this.runner.execute(pending.toolName, pending.args, turn)).reply;
    if (pending.toolName === "agent") this.tasks?.cancelAll(turn.userId);
    return { text: pending.declined ?? (/^(?:send|submit)_/.test(pending.toolName) ? "Cancelado. No envié nada." : "Cancelado. No hice nada.") };
  }

  /** "¿Para cuándo te lo recuerdo?" → "mañana a las 9". */
  private async answerReminder(turn: Turn): Promise<Reply | null> {
    const open = this.openReminders.get(turn.userId);
    if (!open) return null;
    this.openReminders.delete(turn.userId);
    if (Date.now() - open.at > REMINDER_ANSWER_MS) return null;
    if (isNo(turn.input)) return { text: "Cancelado. No creé el recordatorio." };
    const once = withoutRepetition(commandBody(turn.input));
    const said = once ?? commandBody(turn.input);
    const now = { now: new Date(), timeZone: resolveTimeZone(this.config) };
    const found = extractWhen(said, now);
    if (once !== null && !found) return this.askWhen(turn, open.text, onlyOnce(open.text));
    // Extra words mean that it is another request: "mañana pon la alarma a las 9"
    if (!found || phraseOf(found.rest).split(" ").length > 2) return null;
    const when = once ?? relativeTime(said) ?? describeWhen(found.at, now);
    return this.runner.perform("create_reminder", { text: open.text, when }, turn, once !== null ? { mustAsk: true, question: onlyOnce(open.text, when) } : {});
  }

  private askWhen(turn: Turn, text: string, question = "¿Para cuándo te lo recuerdo?"): Reply {
    this.openReminders.set(turn.userId, { text, at: Date.now() });
    return { text: question };
  }

  /** "Envía el mensaje": the last one prepared, asked again with its recipient and its text (§27). */
  private async sendPrepared(turn: Turn): Promise<Reply | null> {
    // "Envía" alone says nothing about a message, and "envíalo a Juan" is about this one only if it is for Juan
    const [, order = "", to] = /^(.+?(?:l[oa]| mensaje)(?: ya| ahora)?)(?: (?:a|para) (.+))?$/.exec(phraseOf(turn.input)) ?? [];
    if (!isOwnOrder(order, { toolName: "send_message", args: {} }) || !this.messages || !this.runner.has("send_message")) return null;
    const draft = this.messages.latestDraft(turn.userId);
    if (to && ![draft?.to, draft?.chat].some((name) => name && phraseOf(name) === to)) return null;
    if (draft) return this.runner.perform("send_message", { draftId: draft.id }, turn);
    return order.includes("mensaje") ? { text: "No tengo ningún mensaje preparado. Dime para quién es y qué le digo." } : null;
  }

  /** "Ábrelo", "muéstralo en el Explorador" or "súbelo a Gemini", after finding a file. */
  private async followFoundFile(turn: Turn): Promise<Reply | null> {
    const next = this.foundFiles.followUp(turn.userId, turn.input);
    if (!next) return null;
    const path = next.file.fullPath;
    if (next.kind === "open") return this.runner.perform("open_file", { path }, turn);
    if (next.kind === "reveal") return this.runner.perform("reveal_in_explorer", { path }, turn);
    if (next.kind === "upload") return this.upload(path, next.target!, turn);
    const message = openOptions(next.file);
    this.pendingConfirmations.ask(turn.userId, { toolName: "open_file", args: { path }, message });
    return { text: message };
  }

  private cancel(turn: Turn): Reply | null {
    if (!CANCEL.test(phraseOf(turn.input))) return null;
    const tasks = this.tasks?.cancelAll(turn.userId) ?? 0;
    const others = [...(this.running.get(turn.userId) ?? [])].filter(([signal]) => signal !== turn.signal);
    if (tasks === 0 && others.length === 0 && this.drafting.isOpen(turn.userId)) return null;
    for (const [, controller] of others) controller.abort();
    return { text: others.length > 0 || tasks > 0 ? "Listo, lo cancelé." : "No hay nada en marcha para cancelar.", forget: true };
  }

  private async runPlan(turn: Turn): Promise<Reply | null> {
    const plan = this.tasks?.plan(turn.input);
    if (!plan || !this.runner.has("web_research")) return null;
    this.logger.info("Multi-step request", { userId: turn.userId, steps: plan.steps.length });
    return this.tasks!.start(plan, turn);
  }

  /** "Pon el volumen al 20 y abre Word": when every part is exact, the model is not needed. */
  private async runOrders(turn: Turn): Promise<Reply | null> {
    const parts = splitOrders(turn.input);
    if (parts.length < 2) return null;
    const orders: Array<{ asks: boolean; run: () => Promise<Reply | null> }> = [];
    let notes = false;
    let anyText = false;
    for (const input of parts) {
      const part = { ...turn, input };
      const music = this.browserActions ? parseMusicIntent(input) : null;
      const browser = music || !this.browserActions ? null : this.detectBrowserIntent(input);
      const tool = music || browser ? null : this.toolIntent(input);
      const name = browser?.action ?? tool?.name ?? "";
      if (music) orders.push({ asks: this.gate.decide(this.music.toAction(music).risk, turn) === "ask", run: () => this.runAction(part) });
      else if (browser && EXACT_ORDERS.has(name)) orders.push({ asks: this.gate.decide(browser.risk, turn) === "ask", run: () => this.runAction(part) });
      else if (tool && EXACT_ORDERS.has(name) && (this.canRun(tool) || this.lacksTime(tool))) {
        const asks = tool.question !== undefined || this.lacksTime(tool) || this.runner.needsPermission(name, tool.args, turn);
        orders.push({ asks, run: () => this.runTool(part) });
      } else return null;
      if (name === "create_note") notes = true;
      if (music?.kind === "play_query" && music.platform === "default") anyText = true;
    }
    // "Anota comprar pan y pon la mesa": a free search for music is more likely the rest of the note
    if (notes && anyText) return null;
    const replies: Reply[] = [];
    // Only one question can be open, so it goes last
    const sorted = orders.sort((a, b) => Number(a.asks) - Number(b.asks));
    for (const [i, order] of sorted.entries()) {
      if (order.asks && i < sorted.length - 1) replies.push(LEFT_OUT);
      const reply = await order.run();
      if (reply) replies.push(reply);
      if (order.asks) break;
    }
    return joined(replies);
  }

  private toolIntent(input: string): ToolIntent | null {
    const system = this.detectSystemIntent(input);
    return this.detectToolIntent(input) ?? (system && { name: system.action, args: system.args });
  }

  /** Music and browser. */
  private async runAction(turn: Turn): Promise<Reply | null> {
    const { browserActions } = this;
    if (!browserActions) return null;
    const chosen = browserActions.chosenConversation(turn.userId, turn.input);
    const music = chosen ? null : parseMusicIntent(turn.input);
    if (music) return this.perform(this.music.toAction(music), turn);
    const intent = chosen ?? this.detectBrowserIntent(turn.input);
    if (!intent) return null;
    if (intent.action === "inject_file_to_ai") return this.uploadByName(intent, turn);
    return this.perform(browserActions.toAction(intent), turn);
  }

  private async perform(action: Action, turn: Turn): Promise<Reply> {
    return this.gate.perform(action, turn);
  }

  /** The user says a name; the upload needs the exact file, so that the question names it. */
  private async uploadByName(intent: BrowserIntent, turn: Turn): Promise<Reply> {
    const name = intent.url ?? "";
    const target = intent.query === "gemini" ? "gemini" : "chatgpt";
    if (/^[a-z]:[\\/]/i.test(name)) return this.upload(name, target, turn, intent.instruction);
    const { result, reply } = await this.runner.execute("search_files_fuzzy", { query: name }, turn);
    if (!result.success) return reply;
    const files = this.foundFiles.list(turn.userId);
    const file = files.find((f) => phraseOf(f.name) === phraseOf(name)) ?? (files.length === 1 ? files[0] : undefined);
    if (file) return this.upload(file.fullPath, target, turn, intent.instruction);
    return files.length === 0 ? { text: `No encontré "${name}", así que no subí nada.` } : { ...reply, text: `No encontré uno que se llame exactamente "${name}". ${reply.text}` };
  }

  private async upload(path: string, target: WebAI, turn: Turn, instruction?: string): Promise<Reply> {
    if (!this.runner.has("upload_file_to_ai")) return { text: "No puedo subir archivos: el navegador no está disponible." };
    this.drafting.setActiveAI(turn.userId, target);
    return this.runner.perform("upload_file_to_ai", { path, target, ...(instruction ? { instruction } : {}) }, turn);
  }

  /** Tools chosen by a precise rule. */
  private async runTool(turn: Turn): Promise<Reply | null> {
    const intent = this.toolIntent(turn.input);
    if (!intent) return null;
    if (this.lacksTime(intent) && !asksTwoThings(turn.input)) return this.askWhen(turn, (intent.args as { text: string }).text, intent.question);
    if (!this.canRun(intent)) return null;
    // "Busca vuelos y anota el más barato": the rule only knows how to search
    if (intent.name === "web_research" && asksTwoThings(turn.input)) return null;
    if (intent.explain) return this.llmTurn.run(turn, intent);
    const outcome = await this.runner.perform(intent.name, intent.args, turn, intent.question ? { mustAsk: true, question: intent.question } : {});
    const { fallback } = intent;
    const missing = outcome.result?.success === false && outcome.result.error.code === "ARCHIVO_NO_EXISTE";
    if (!fallback || !missing || !this.canRun(fallback)) return outcome;
    const { appName } = fallback.args as { appName?: string };
    return this.runner.perform(fallback.name, fallback.args, turn, { question: `No encontré un archivo llamado "${appName}". ¿Abro la aplicación con ese nombre?` });
  }

  /** "Recuérdame comprar pan": only the time is missing. */
  private lacksTime(intent: ToolIntent): boolean {
    const { text, when } = intent.args as { text?: string; when?: string };
    return intent.name === "create_reminder" && this.tools.has(intent.name) && Boolean(text) && !when;
  }

  private canRun(call: { name: string; args: unknown }): boolean {
    return this.tools.get(call.name)?.inputSchema.safeParse(call.args).success === true;
  }

  private controlListening(input: string): Reply | null {
    const intent = this.systemTray ? this.detectTrayIntent(input) : null;
    if (!intent) return null;
    this.systemTray!.setListening(intent === "resume_listening");
    return { text: intent === "pause_listening" ? "Pausé la escucha. Reanúdala desde la ventana o la bandeja de EV." : "Reanudé la escucha.", forget: true };
  }

  // ── Users ──

  private async switchUser(userId: string, rest: string, options: HandleOptions): Promise<AssistantResponse> {
    const profile = this.users.get(userId)!;
    const previous = this.getActiveUserId();
    this.pendingConfirmations.delete(userId);
    if (previous && previous !== userId) this.leave(previous);
    const session = this.sessions.switchUser(userId);
    this.logger.info("User switched", { userId, contextId: session.contextId });
    if (!rest) return this.respond({ text: greeting(profile, new Date(), resolveTimeZone(this.config)) }, userId);
    const answer = await this.handleText(rest, options);
    const hello = this.respond({ text: `Hola, ${profile.displayName}.` }, userId);
    return { ...answer, text: `${hello.text} ${answer.text}`, spokenText: `${hello.spokenText} ${answer.spokenText}` };
  }

  /** Nothing of a user goes on, or can be confirmed, once another one is in front. */
  private leave(userId: string): void {
    this.pendingConfirmations.delete(userId);
    this.openReminders.delete(userId);
    this.memoryCommands.stopWaiting(userId);
    this.drafting.leave(userId);
    this.tasks?.cancelAll(userId);
    for (const controller of this.running.get(userId)?.values() ?? []) controller.abort();
  }

  // ── Detection. Methods so that the order and the tests have one place ──

  private isCommand(input: string): boolean {
    const music = this.browser ? parseMusicIntent(input) : null;
    // "pon música en el fondo" is likely text; "pausa" or "pon X en Spotify" is not
    const musicOrder = music && (music.kind !== "play_query" || music.platform !== "default");
    return Boolean(musicOrder || this.detectToolIntent(input) || this.detectBrowserIntent(input) || this.detectSystemIntent(input) || this.detectTrayIntent(input));
  }

  private detectToolIntent(input: string): ToolIntent | null {
    return detectToolIntent(input, { timeZone: resolveTimeZone(this.config), preferences: this.getActiveProfile()?.preferences });
  }

  private detectBrowserIntent(input: string): BrowserIntent | null {
    return detectBrowserIntent(input);
  }

  private detectSystemIntent(input: string): SystemIntent | null {
    return detectSystemIntent(input);
  }

  private detectTrayIntent(input: string): ReturnType<typeof detectTrayIntent> {
    return detectTrayIntent(input);
  }

  // ── Helpers ──

  private async contextFor(turn: Turn, tools: readonly string[]): Promise<{ system: string; shared: string[] }> {
    const { own, shared } = await this.memoriesFor(turn);
    const system = buildSystemPrompt({
      profile: turn.profile,
      now: new Date(),
      ...this.dateFormat(),
      sharedContext: this.config.assistant?.sharedContext,
      memories: own,
      tools,
    });
    return { system, shared };
  }

  /**
   * What the user asked EV to remember, the related memories first and then the newest, up to a size (§30).
   * What another member shared goes apart, and only when it is about the request.
   */
  private async memoriesFor(turn: Turn): Promise<{ own: string[]; shared: string[] }> {
    if (!this.config.memory.enabled) return { own: [], shared: [] };
    const isOwn = (m: MemoryEntry) => m.ownerId === turn.userId;
    const all = this.memory.recallForUser(turn.userId);
    const newest = all.filter(isOwn).reverse();
    const fits = newest.length === all.length && newest.reduce((sum, m) => sum + m.content.length, 0) <= MEMORY_CHARS;
    const related = fits ? [] : await this.memory.search(turn.userId, turn.input, { limit: all.length, signal: turn.signal });
    return {
      own: upTo(MEMORY_CHARS, [...related.filter(isOwn), ...newest]),
      shared: upTo(SHARED_CHARS, related.filter((m) => !isOwn(m))),
    };
  }

  private dateFormat(): { locale: string; timeZone: string } {
    return { locale: this.config.locale ?? "es", timeZone: resolveTimeZone(this.config) };
  }

  private respond(reply: Reply, userId: string | null): AssistantResponse {
    return {
      text: reply.text,
      spokenText: this.pronunciation.applyToText(reply.spoken ?? reply.text),
      userId,
      ...(reply.usedTool ? { usedTool: reply.usedTool } : {}),
    };
  }

  private emit(event: AssistantEvent): void {
    try {
      this.onEvent?.(event);
    } catch (e) {
      // The window must never break the assistant
      this.logger.warn("Event listener failed", { type: event.type, error: (e as Error).message });
    }
  }
}

/** The first memories that fit, without repeating any. At least one, however long it is. */
function upTo(maxChars: number, memories: readonly MemoryEntry[]): string[] {
  const chosen: string[] = [];
  let left = maxChars;
  for (const { content } of new Set(memories)) {
    if (chosen.length > 0 && content.length > left) continue;
    chosen.push(content);
    left -= content.length;
  }
  return chosen;
}

function unrecorded(reply: Reply | null): Reply | null {
  return reply && { ...reply, forget: true };
}
