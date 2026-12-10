import { resolveTimeZone, type AppConfig } from "../../config/index.js";
import type { Logger } from "../../logging/index.js";
import type { LLMProvider } from "../../providers/llm/types.js";
import { UserRegistry } from "../users/registry.js";
import { SessionManager, detectUserSwitchIntent } from "../users/session.js";
import { PronunciationDictionary } from "../users/pronunciation.js";
import type { MemoryStore } from "../memory/store.js";
import type { SQLiteMemoryStore } from "../memory/sqlite.js";
import { ToolRegistry } from "../../tools/registry.js";
import { PermissionManager } from "../permissions/manager.js";
import type { UserProfile } from "../users/types.js";
import type { WebResearchService } from "../../tools/web/research.js";
import type { BrowserAutomationService } from "../../tools/browser/types.js";
import type { MessagingStore } from "../../tools/messaging/store.js";
import type { Allowlist } from "../../security/allowlist.js";
import type { SystemState } from "../../tools/system/tools.js";
import type { SystemTray } from "../../tools/system/tray.js";
import type { Planner } from "../planner/planner.js";
import type { Agent } from "../agent/agent.js";
import type { SpeakerIdentificationService } from "../../voice/speaker/types.js";
import { PromptDraftSession } from "../prompt-draft/session.js";
import { parseMusicIntent, type MusicIntent } from "../intents/music.js";
import type { SpotifyNowPlaying } from "../../tools/browser/spotify.js";
import path from "node:path";
import { spawn } from "node:child_process";

/** Eventos que el asistente publica para la interfaz de escritorio (estado de música, actividad). */
export type AssistantEvent =
  | { type: "activity"; text: string; userId: string | null }
  | { type: "nowPlaying"; platform: "spotify" | "youtube"; title: string; artist?: string; isPlaying: boolean; shuffle?: "on" | "off" | null; userId: string | null };

const MUSIC_TOOL_NAMES: Record<MusicIntent["kind"], string> = {
  play_playlist: "play_playlist",
  play_query: "play_music",
  pause: "pause_music",
  resume: "resume_music",
  next: "next_track",
  previous: "previous_track",
  shuffle: "set_shuffle",
  now_playing: "now_playing",
  youtube_option: "play_youtube_option",
};

/** Los resultados de búsqueda de archivos solo valen para "ábrelo"/"el segundo" durante 3 minutos. */
const LAST_FOUND_FILES_TTL_MS = 3 * 60_000;

/** Tiempo máximo para responder "sí" a una confirmación pendiente (§34). */
const PENDING_CONFIRMATION_TTL_MS = 60_000;

/** Traduce errores técnicos del navegador a mensajes naturales (§51). */
export function friendlyBrowserError(e: unknown): string | null {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes("BRAVE_NOT_IN_EV_MODE")) {
    return "Brave está abierto sin el modo de control de EV. Di «reinicia Brave» y lo reabro con tus pestañas, o ciérralo y vuelve a pedírmelo.";
  }
  if (msg.includes("BRAVE_NOT_INSTALLED")) return "No encontré Brave instalado en este equipo.";
  if (msg.includes("SPOTIFY_NOT_LOGGED_IN")) return "Spotify no tiene la sesión iniciada en Brave. Inicia sesión una vez en open.spotify.com y vuelve a pedírmelo.";
  if (msg.includes("SPOTIFY_UI_CHANGED")) return "La página de Spotify cambió y no encontré el botón de reproducir. Puede que necesite recalibrarse.";
  if (msg.includes("PLAYWRIGHT_NOT_INSTALLED")) return "Falta el componente de automatización del navegador (Playwright). Ejecuta npm install.";
  if (msg.includes("UI_CALIBRATION_REQUIRED")) return "La interfaz de la página cambió y necesito recalibrarme para usarla.";
  return null;
}

/** Copia texto al portapapeles de Windows sin pasar por un shell (evita inyección de comandos). */
function copyToClipboard(text: string): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve();
    const ps = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())"],
      { shell: false, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] },
    );
    ps.on("error", () => resolve());
    ps.on("close", () => resolve());
    ps.stdin?.end(text, "utf-8");
  });
}

export interface AssistantOptions {
  config: AppConfig;
  logger: Logger;
  llm: LLMProvider;
  users: UserRegistry;
  sessions: SessionManager;
  memory: MemoryStore | SQLiteMemoryStore;
  tools: ToolRegistry;
  permissions: PermissionManager;
  pronunciation: PronunciationDictionary;
  webResearch?: WebResearchService;
  browser?: BrowserAutomationService;
  messagingStore?: MessagingStore;
  allowlist?: Allowlist;
  systemState?: SystemState;
  systemTray?: SystemTray;
  planner?: Planner;
  agent?: Agent;
  speakerService?: SpeakerIdentificationService;
  /** Recibe eventos para la UI (estado de música, actividad). */
  onEvent?: (event: AssistantEvent) => void;
}

export interface AssistantResponse {
  text: string; // display text (displayName)
  spokenText: string; // tts text (spokenName applied)
  userId: string | null;
  usedTool?: string;
}

export class Assistant {
  private config: AppConfig;
  private logger: Logger;
  private llm: LLMProvider;
  private users: UserRegistry;
  private sessions: SessionManager;
  private memory: MemoryStore | SQLiteMemoryStore;
  private tools: ToolRegistry;
  private permissions: PermissionManager;
  private pronunciation: PronunciationDictionary;
  private webResearch?: WebResearchService;
  private browser?: BrowserAutomationService;
  private messagingStore?: MessagingStore;
  private allowlist?: Allowlist;
  private systemState?: SystemState;
  private systemTray?: SystemTray;
  private planner?: Planner;
  private agent?: Agent;
  private speakerService?: SpeakerIdentificationService;
  private onEvent?: (event: AssistantEvent) => void;
  // pending confirmations per user (for HIGH/CRITICAL tools) §27 §33 — caducan a los 60 s
  private pendingConfirmations = new Map<string, { id: string; toolName: string; args: unknown; message: string; createdAt?: number }>();
  private lastMusicPlatform = new Map<string, "spotify" | "youtube">();
  private lastFoundFilesAt = new Map<string, number>();

  // per-session conversation history (short-term) §31
  private histories = new Map<string, Array<{ role: "user" | "assistant"; content: string }>>();
  private lastYouTubeRecommendations = new Map<string, Array<{ title: string; href: string; isMix?: boolean }>>();
  private promptSessions = new Map<string, PromptDraftSession>();
  private activeAIProvider = new Map<string, "chatgpt" | "gemini">();
  private lastFoundFiles = new Map<string, Array<{ name: string; fullPath: string; folder: string; ext: string }>>();

  constructor(opts: AssistantOptions) {
    this.config = opts.config;
    this.logger = opts.logger.child("assistant");
    this.llm = opts.llm;
    this.users = opts.users;
    this.sessions = opts.sessions;
    this.memory = opts.memory;
    this.tools = opts.tools;
    this.permissions = opts.permissions;
    this.pronunciation = opts.pronunciation;
    this.webResearch = opts.webResearch;
    this.browser = opts.browser;
    this.messagingStore = opts.messagingStore;
    this.allowlist = opts.allowlist;
    this.systemState = opts.systemState;
    this.systemTray = opts.systemTray;
    this.planner = opts.planner;
    this.agent = opts.agent;
    this.speakerService = opts.speakerService;
    this.onEvent = opts.onEvent;
  }

  /** Permite conectar la UI después de construir el asistente. */
  setEventListener(listener: ((event: AssistantEvent) => void) | undefined): void {
    this.onEvent = listener;
  }

  private emit(event: AssistantEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // la UI nunca debe romper al asistente
    }
  }

  /** Expose pending for tests */
  getPending(userId: string): { id: string; toolName: string; args: unknown; message: string } | undefined {
    return this.pendingConfirmations.get(userId);
  }
  clearPending(userId: string): void {
    this.pendingConfirmations.delete(userId);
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

  private notIdentifiedMessage(): string {
    return `No pude identificarte con suficiente confianza. ${this.users.whoAreYouQuestion()}`;
  }

  /** Locale and time zone for dates (config.locale / config.timeZone; defaults: "es" and the system zone). */
  private dateFormat(): { locale: string; timeZone: string } {
    return { locale: this.config.locale ?? "es", timeZone: resolveTimeZone(this.config) };
  }

  getActiveProfile(): UserProfile | undefined {
    const id = this.sessions.getActiveUserId();
    return id ? this.users.get(id) : undefined;
  }

  getPromptSession(userId: string): PromptDraftSession {
    if (!this.promptSessions.has(userId)) {
      this.promptSessions.set(userId, new PromptDraftSession());
    }
    return this.promptSessions.get(userId)!;
  }

  getActiveAI(userId: string): "chatgpt" | "gemini" {
    return this.activeAIProvider.get(userId) || "chatgpt";
  }

  setActiveAI(userId: string, ai: "chatgpt" | "gemini"): void {
    this.activeAIProvider.set(userId, ai);
  }

  getLastFoundFiles(userId: string) {
    return this.lastFoundFiles.get(userId) || [];
  }

  private getHistory(userId: string): Array<{ role: "user" | "assistant"; content: string }> {
    if (!this.histories.has(userId)) this.histories.set(userId, []);
    return this.histories.get(userId)!;
  }

  private pushHistory(userId: string, role: "user" | "assistant", content: string): void {
    const h = this.getHistory(userId);
    h.push({ role, content });
    // cap at 20 turns
    if (h.length > 20) h.splice(0, h.length - 20);
  }

  private personalizeGreeting(profile: UserProfile): string {
    // §10 — natural, no en cada turno (usado por pipeline)
    return `Dime, ${profile.displayName} ¿qué necesitas?`;
  }
  private shouldIncludeName(userId: string): boolean {
    const h = this.getHistory(userId);
    // 1 de cada 3-4 turnos
    return h.length % 4 === 0;
  }

  async handleText(input: string): Promise<AssistantResponse> {
    const trimmed = input.trim();
    if (!trimmed) {
      return { text: "¿Sí? Te escucho.", spokenText: "¿Sí? Te escucho.", userId: this.sessions.getActiveUserId() };
    }

    // 1. Check for user switch intent §11
    const switchTo = detectUserSwitchIntent(trimmed, this.users);
    if (switchTo) {
      if (!this.users.has(switchTo)) {
        const msg = `No encontré el perfil "${switchTo}". Perfiles disponibles: ${this.users.ids().join(", ")}.`;
        return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: this.sessions.getActiveUserId() };
      }
      const previousUser = this.sessions.getActiveUserId();
      if (previousUser) this.pendingConfirmations.delete(previousUser);
      this.pendingConfirmations.delete(switchTo);
      const session = this.sessions.switchUser(switchTo);
      const profile = this.users.get(switchTo)!;
      this.logger.info("User switched", { userId: switchTo, contextId: session.contextId });

      const now = new Date();
      const localHour = parseInt(
        now.toLocaleTimeString("en-US", { timeZone: resolveTimeZone(this.config), hour12: false, hour: "numeric" }),
        10
      ) % 24;

      let saludo = "¡Buenas tardes";
      if (localHour >= 5 && localHour < 12) {
        saludo = "¡Buenos días";
      } else if (localHour >= 19 || localHour < 5) {
        saludo = "¡Buenas noches";
      }

      const extra = profile.greetingFollowUp?.trim() || "¿Qué tal ha estado tu día?";

      const display = `${saludo}, ${profile.displayName}! ${extra}`;
      const spoken = this.pronunciation.applyToText(display);
      // reset history for that user is isolated already via map key; no cross-contamination
      return { text: display, spokenText: spoken, userId: switchTo };
    }

    // 2. Handle explicit memory commands §29
    const memResult = await this.tryHandleMemoryCommand(trimmed);
    if (memResult) return memResult;

    // 3. Handle info/profile commands
    const infoResult = this.tryHandleInfoCommand(trimmed);
    if (infoResult) return infoResult;

    // 3b. Handle speaker enrollment/identification §9 (optional)
    const speakerResult = await this.tryHandleSpeakerCommand(trimmed);
    if (speakerResult) return speakerResult;

    // 4. Ensure active user
    let activeUserId = this.sessions.getActiveUserId();
    if (!activeUserId) {
      // No active user — ask clarification §6
      const msg = this.notIdentifiedMessage();
      return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: null };
    }

    const profile = this.users.get(activeUserId);
    if (!profile) {
      const msg = this.notIdentifiedMessage();
      return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: null };
    }

    // 4b. Pending confirmation handling (§27 §33) — "sí" confirms HIGH/CRITICAL
    let pending = this.pendingConfirmations.get(activeUserId);
    if (pending && Date.now() - (pending.createdAt ?? Date.now()) > PENDING_CONFIRMATION_TTL_MS) {
      this.pendingConfirmations.delete(activeUserId);
      pending = undefined;
    }
    if (pending && this.isStrictConfirmation(trimmed)) {
      this.pendingConfirmations.delete(activeUserId);
      if (pending.toolName === "send_prompt") {
        const target = (pending.args as any)?.target || "gemini";
        const promptSession = this.getPromptSession(activeUserId);
        if (target === "chatgpt") {
          await this.browser?.getChatGPTAdapter?.()?.sendPrompt(activeUserId);
        } else if (target === "gemini") {
          await this.browser?.getGeminiAdapter?.()?.sendPrompt(activeUserId);
        }
        promptSession.clear();
        promptSession.setMode("COMMAND");
        const text = `Confirmado, ${profile.displayName}. He enviado el prompt a ${target === "gemini" ? "Gemini" : "ChatGPT"}.`;
        return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId, usedTool: "send_prompt" };
      }
      const tool = this.tools.get(pending.toolName);
      if (!tool) {
        const msg = `No encontré la herramienta pendiente ${pending.toolName}.`;
        return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId };
      }
      const result = await this.tools.execute(pending.toolName, pending.args);
      this.logger.info("Pending tool executed after confirmation", { tool: pending.toolName, success: result.success });
      if (result.success) {
        const text = `Confirmado, ${profile.displayName}. ${this.formatToolSuccess(pending.toolName, result.data)}`;
        return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId, usedTool: pending.toolName };
      } else {
        const text = `No pude ejecutar ${pending.toolName}: ${result.error.message}`;
        return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
      }
    }
    if (pending && this.isRejection(trimmed)) {
      this.pendingConfirmations.delete(activeUserId);
      const msg = `Cancelado. No envié el mensaje.`;
      return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId };
    }

    // 4b.2 Abrir archivo recientemente encontrado en memoria ("ábrelo", "abre ese", "ábrelo por favor", "sí ábrelo", "abre el primero", "abre el segundo", etc. o "sí" si acabamos de encontrarlo)
    if (Date.now() - (this.lastFoundFilesAt.get(activeUserId) ?? 0) > LAST_FOUND_FILES_TTL_MS) {
      this.lastFoundFiles.delete(activeUserId);
    }
    const storedFiles = this.lastFoundFiles.get(activeUserId);
    const isOpenLastFile =
      /^(?:ev,?\s*)?(?:[aá]brelo(?:\s+por\s+favor)?|[aá]brela|abrirlo|[aá]brelo\s+con\s+la\s+aplicaci[oó]n\s+por\s+defecto|[aá]brelo\s+por\s+defecto|abre\s+ese|abre\s+el\s+(?:archivo\s+)?(primero|segundo|tercero|1|2|3)|el\s+(?:primero|segundo|tercero|1|2|3))$/i.test(trimmed) ||
      (!pending && this.isShortYes(trimmed) && (storedFiles?.length ?? 0) > 0);

    if (isOpenLastFile && storedFiles && storedFiles.length > 0) {
      let targetIdx = 0;
      const ordinalMatch = trimmed.match(/(?:primero|segundo|tercero|1|2|3)/i);
      if (ordinalMatch) {
        const ord = ordinalMatch[0].toLowerCase();
        const ordMap: Record<string, number> = { primero: 0, "1": 0, segundo: 1, "2": 1, tercero: 2, "3": 2 };
        targetIdx = ordMap[ord] ?? 0;
      }
      const fileToOpen = storedFiles[targetIdx] || storedFiles[0]!;
      const openTool = this.tools.get("open_file");
      if (openTool) {
        await this.tools.execute("open_file", { path: fileToOpen.fullPath });
      }
      const msg = `Listo, te abrí "${fileToOpen.name}" con la aplicación por defecto.`;
      return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId, usedTool: "open_file" };
    }

    // 4b.2b Mostrar en el Explorador el archivo encontrado ("muéstralo en el explorador", "abre la carpeta donde está")
    if (storedFiles && storedFiles.length > 0 &&
        /(?:mu[eé]stra(?:lo|la|me)?|ens[eé][ñn]a(?:lo|la|me)?|abre|ve\s+a)\s+(?:(?:en\s+)?(?:el\s+)?explorador|(?:la\s+)?carpeta\s+(?:donde\s+est[aá]|de\s+ese\s+archivo|del\s+archivo))|d[oó]nde\s+est[aá]\s+(?:ese\s+archivo|guardado)/i.test(trimmed)) {
      const ord = trimmed.match(/(primero|segundo|tercero|1|2|3)/i)?.[1]?.toLowerCase();
      const idx = ord ? ({ primero: 0, "1": 0, segundo: 1, "2": 1, tercero: 2, "3": 2 } as Record<string, number>)[ord] ?? 0 : 0;
      const file = storedFiles[idx] ?? storedFiles[0]!;
      const res = await this.tools.execute("reveal_in_explorer", { path: file.fullPath });
      const msg = res.success
        ? `Listo, te mostré "${file.name}" en el Explorador, dentro de la carpeta ${file.folder}.`
        : `No pude mostrar el archivo en el Explorador: ${res.error.message}`;
      return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId, usedTool: "reveal_in_explorer" };
    }

    // 4b.3 Explicar opciones para abrir el archivo encontrado
    if (/(?:qu[eé]\s+opciones\s+hay\s+para\s+abrirlo|con\s+qu[eé]\s+puedo\s+abrirlo|c[oó]mo\s+puedo\s+abrirlo|qu[eé]\s+aplicaciones\s+(?:hay|puedo\s+usar)|qu[eé]\s+programas\s+(?:hay|puedo\s+usar))/i.test(trimmed)) {
      if (storedFiles && storedFiles.length > 0) {
        const top = storedFiles[0]!;
        const ext = top.ext.toLowerCase();
        let optionsDesc = "con la aplicación predeterminada del sistema";
        if (ext === ".pdf") {
          optionsDesc = "con tu visor de PDF predeterminado de Windows, o con tu navegador Brave";
        } else if (ext === ".docx" || ext === ".doc") {
          optionsDesc = "con Microsoft Word o con tu procesador de textos predeterminado";
        } else if (ext === ".xlsx" || ext === ".xls" || ext === ".csv") {
          optionsDesc = "con Microsoft Excel o con tu visor de hojas de cálculo";
        } else if (ext === ".pptx" || ext === ".ppt") {
          optionsDesc = "con Microsoft PowerPoint o tu visor de presentaciones";
        } else if ([".txt", ".md", ".json", ".ts", ".js", ".py"].includes(ext)) {
          optionsDesc = "con el Bloc de notas o con Visual Studio Code";
        } else if ([".png", ".jpg", ".jpeg", ".webp"].includes(ext)) {
          optionsDesc = "con el Visor de fotos de Windows o con tu navegador";
        }
        const msg = `Para el archivo "${top.name}", puedes abrirlo ${optionsDesc}. ¿Deseas que lo abra con la aplicación por defecto?`;
        return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId };
      }
    }

    // 4c. Task cancellation (§36) — "EV, cancela" / "EV, detente"
    if (this.agent && this.isCancelIntent(trimmed)) {
      const running = this.agent.listTasks(activeUserId).filter((t) => t.status === "running" || t.status === "pending");
      if (running.length === 0) {
        // Also check last task if any
        const all = this.agent.listTasks(activeUserId);
        if (all.length === 0) {
          const msg = `No hay tareas activas para cancelar, ${profile.displayName}.`;
          return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId };
        }
        // Try to cancel the most recent (even if completed, inform)
        const last = all[all.length - 1]!;
        if (last.status === "completed") {
          const msg = `La última tarea ya está completada.`;
          return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId };
        }
      }
      const toCancel = running[0];
      if (toCancel) {
        this.agent.cancel(toCancel.taskId, activeUserId);
        const msg = `Cancelé la tarea "${toCancel.plan.goal.slice(0, 40)}" para ti, ${profile.displayName}.`;
        return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId };
      }
    }

    // 4d. Prompt Drafting & Composition Mode (§10)
    const promptSession = this.getPromptSession(activeUserId);
    const draftResponse = await this.tryHandlePromptDrafting(trimmed, activeUserId, profile, promptSession);
    if (draftResponse) return draftResponse;

    // 4e. Música (Spotify por defecto / YouTube). Va antes de las herramientas para que
    //     "busca la canción X en Spotify" no se confunda con búsqueda web o de archivos.
    const musicIntent = this.browser ? parseMusicIntent(trimmed) : null;
    if (musicIntent) {
      const decision = this.permissions.canExecute("LOW", profile.permissions);
      if (decision === "deny") {
        const msg = `No tengo permiso para controlar la música en modo ${profile.permissions.mode}.`;
        return { text: msg, spokenText: msg, userId: activeUserId };
      }
      const text = await this.handleMusicIntent(musicIntent, activeUserId, profile);
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId, usedTool: MUSIC_TOOL_NAMES[musicIntent.kind] };
    }

    // 5. Check for tool-like intents (FASE 1-3, now with confirmation gate for HIGH/CRITICAL)
    const toolIntent = this.detectToolIntent(trimmed);
    if (toolIntent) {
      const tool = this.tools.get(toolIntent.name);
      if (tool) {
        const decision = this.permissions.canExecute(tool.riskLevel, profile.permissions);
        if (decision === "deny") {
          const msg = `No tengo permiso para ejecutar "${tool.name}" en modo ${profile.permissions.mode}.`;
          return { text: msg, spokenText: msg, userId: activeUserId };
        }
        if (decision === "ask") {
          this.logger.info("Tool requires confirmation", { tool: tool.name, userId: activeUserId, risk: tool.riskLevel });
          const pendingId = `${activeUserId}:${tool.name}:${Date.now()}`;
          const confirmMsg = this.buildConfirmationMessage(tool.name, toolIntent.args as Record<string, unknown>);
          this.pendingConfirmations.set(activeUserId, { id: pendingId, toolName: tool.name, args: toolIntent.args, message: confirmMsg, createdAt: Date.now() });
          // Also store in MessagingStore if available
          if (this.messagingStore && tool.name === "send_message") {
            this.messagingStore.createPending({ userId: activeUserId, action: tool.name, payload: toolIntent.args, message: confirmMsg });
          }
          return { text: confirmMsg, spokenText: confirmMsg, userId: activeUserId, usedTool: tool.name };
        }
        const result = await this.tools.execute(tool.name, toolIntent.args);
        this.logger.info("Tool executed", { tool: tool.name, success: result.success });
        if (result.success) {
          if (tool.name === "web_research" || tool.name === "web_search") {
            const data = result.data as { summary: string; sources: Array<{ title: string; url: string }> };
            const sourcesText = data.sources.length > 0 ? `\n\nFuentes:\n${data.sources.map((s, i) => `${i + 1}. ${s.title} — ${s.url}`).join("\n")}` : "";
            const text = `${data.summary}${sourcesText}`;
            return { text, spokenText: this.pronunciation.applyToText(data.summary), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "read_webpage") {
            const data = result.data as { title: string; excerpt: string };
            const text = `${data.title}\n${data.excerpt}`;
            return { text, spokenText: this.pronunciation.applyToText(text.slice(0, 400)), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "prepare_message") {
            const data = result.data as { draftId: string; preview: string };
            const msg = `Tengo preparado el mensaje ${data.preview}. ¿Quieres que lo envíe?`;
            return { text: `${msg} (draftId: ${data.draftId})`, spokenText: msg, userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "send_message") {
            const data = result.data as { sent: boolean; draftId: string };
            const msg = `Mensaje enviado para ${profile.displayName}.`;
            return { text: msg, spokenText: msg, userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "get_time") {
            const now = new Date();
            const { locale, timeZone } = this.dateFormat();
            const timeStr = now.toLocaleTimeString(locale, { timeZone, hour: "numeric", minute: "2-digit", hour12: true });
            const dateStr = now.toLocaleDateString(locale, { timeZone, weekday: "long", day: "numeric", month: "long", year: "numeric" });
            const monthStr = now.toLocaleDateString(locale, { timeZone, month: "long" });
            const yearStr = now.toLocaleDateString(locale, { timeZone, year: "numeric" });
            const dayStr = now.toLocaleDateString(locale, { timeZone, weekday: "long" });

            let msg = `Son las ${timeStr} del ${dateStr}.`;
            if (/qu[eé]\s+mes|en\s+qu[eé]\s+mes/i.test(trimmed)) {
              msg = `Estamos en el mes de ${monthStr} de ${yearStr}.`;
            } else if (/qu[eé]\s+a[ñn]o/i.test(trimmed)) {
              msg = `Estamos en el año ${yearStr}.`;
            } else if (/qu[eé]\s+d[ií]a/i.test(trimmed)) {
              msg = `Hoy es ${dayStr}, ${now.toLocaleDateString(locale, { timeZone, day: "numeric", month: "long" })}.`;
            } else if (/hora/i.test(trimmed) && !/fecha|d[ií]a|mes|a[ñn]o/i.test(trimmed)) {
              msg = `Son las ${timeStr}.`;
            }

            msg = msg.replace(/\.\.$/, "."); // "p. m.." → "p. m."
            return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "get_user_info") {
            const d = result.data as { activeUserId: string | null };
            const msg = d.activeUserId ? `Perfil activo: ${d.activeUserId}` : "No hay perfil activo";
            return { text: msg, spokenText: msg, userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "search_files_fuzzy") {
            const d = result.data as { query: string; results: Array<{ name: string; fullPath: string; score: number }> };
            if (d.results.length === 0) {
              const terms = (d as { parsed?: { terms?: string[] } }).parsed?.terms?.join(" ") || d.query;
              const msg = `No encontré ningún archivo que coincida con "${terms}". ¿Quieres que busque en otra carpeta o con otro nombre?`;
              return { text: msg, spokenText: msg, userId: activeUserId, usedTool: tool.name };
            }
            const mapped = d.results.map((r) => {
              const folder = path.basename(path.dirname(r.fullPath));
              const ext = path.extname(r.name).toLowerCase();
              return { name: r.name, fullPath: r.fullPath, folder, ext };
            });
            this.lastFoundFiles.set(activeUserId, mapped);
            this.lastFoundFilesAt.set(activeUserId, Date.now());

            if (mapped.length === 1) {
              const top = mapped[0]!;
              const msg = `Encontré el archivo "${top.name}" en tu carpeta de ${top.folder}. ¿Deseas que lo abra con la aplicación por defecto o qué te gustaría hacer?`;
              return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId, usedTool: tool.name };
            }

            const top = mapped.slice(0, 3).map((r, i) => `${i + 1}. "${r.name}" en ${r.folder}`).join(", ");
            const msg = `Encontré ${mapped.length} archivo(s) coincidentes: ${top}. ¿Cuál de ellos deseas abrir o qué te gustaría hacer?`;
            return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "list_directory_guided") {
            const d = result.data as { speechSummary: string };
            return { text: d.speechSummary, spokenText: this.pronunciation.applyToText(d.speechSummary), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "copy_file") {
            const d = result.data as { from: string; to: string };
            const msg = `Listo, copié el archivo a ${d.to}.`;
            return { text: msg, spokenText: msg, userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "delete_file") {
            const d = result.data as { path: string };
            const msg = `He eliminado permanentemente el archivo ${d.path}.`;
            return { text: msg, spokenText: msg, userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "list_git_repos") {
            const d = result.data as { summary: string };
            return { text: d.summary, spokenText: this.pronunciation.applyToText(d.summary), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "git_status") {
            const d = result.data as { summary: string };
            return { text: d.summary, spokenText: this.pronunciation.applyToText(d.summary), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "git_branches") {
            const d = result.data as { current: string; branches: string[] };
            const msg = `Ramas disponibles: ${d.branches.join(", ")}. La rama actual es '${d.current}'.`;
            return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "git_checkout") {
            const d = result.data as { branch: string };
            const msg = `Cambiado con éxito a la rama '${d.branch}'.`;
            return { text: msg, spokenText: msg, userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "git_pull") {
            const d = result.data as { output: string };
            const msg = `Repositorio actualizado: ${d.output || "Al día"}.`;
            return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "git_suggest_commit") {
            const d = result.data as { suggestion: string };
            const msg = `Te sugiero este mensaje para el commit: "${d.suggestion}". ¿Deseas que lo use o prefieres dictarme otro?`;
            return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "git_commit") {
            const d = result.data as { message: string; pushed: boolean };
            const msg = `Commit realizado con el mensaje: "${d.message}".${d.pushed ? " Y cambios subidos a remoto." : ""}`;
            return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "open_file") {
            const d = result.data as { path: string; exists: boolean; opened?: boolean };
            const fileName = path.basename(d.path);
            const msg = `Listo, ya te abrí "${fileName}".`;
            return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "open_in_vscode") {
            const msg = `Listo, abrí el proyecto en Visual Studio Code.`;
            return { text: msg, spokenText: msg, userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "open_antigravity_project") {
            const d = result.data as { projectPath: string; projectName?: string; isNew: boolean; alreadyRunning?: boolean; speechSummary?: string };
            const msg = d.speechSummary || (d.alreadyRunning
              ? `Antigravity ya está en ejecución en tu equipo. Enfocando la sesión.`
              : `Listo, abrí ${d.isNew ? "el nuevo proyecto" : "el proyecto"} en Google Antigravity IDE.`);
            return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "switch_antigravity_project" || tool.name === "switch_antigravity_conversation") {
            const d = result.data as { speechSummary: string };
            return { text: d.speechSummary, spokenText: this.pronunciation.applyToText(d.speechSummary), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "new_antigravity_conversation") {
            promptSession.setTargetAI("antigravity");
            promptSession.setMode("DRAFT");
            promptSession.clear();
            const msg = "Listo, nueva conversación iniciada en Antigravity. Dime lo que deseas dictarle o preguntarle.";
            return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "list_antigravity_projects") {
            const d = result.data as { summary: string };
            return { text: d.summary, spokenText: this.pronunciation.applyToText(d.summary), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "list_antigravity_sessions") {
            const d = result.data as { summary: string };
            return { text: d.summary, spokenText: this.pronunciation.applyToText(d.summary), userId: activeUserId, usedTool: tool.name };
          }
          if (tool.name === "read_antigravity_response") {
            const d = result.data as { summaryForVoice: string };
            return { text: d.summaryForVoice, spokenText: this.pronunciation.applyToText(d.summaryForVoice), userId: activeUserId, usedTool: tool.name };
          }
          const text = `Listo, ${profile.displayName}. Operación completada.`;
          return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId, usedTool: tool.name };
        } else {
          const text = `No pude ejecutar la acción solicitada: ${result.error.message}`;
          return { text, spokenText: text, userId: activeUserId };
        }
      }
    }

    // 5b. Browser intent (§24) — isolated per user
    if (this.browser) {
      const browserIntent = this.detectBrowserIntent(trimmed);
      if (browserIntent) {
        // Check permission for browser actions (LOW for open/search, MEDIUM for click/fill)
        const risk: "READ_ONLY" | "LOW" | "MEDIUM" = browserIntent.risk;
        const decision = this.permissions.canExecute(risk as unknown as import("../permissions/types.js").RiskLevel, profile.permissions);
        if (decision === "deny") {
          const msg = `No tengo permiso para "${browserIntent.action}" en modo ${profile.permissions.mode}.`;
          return { text: msg, spokenText: msg, userId: activeUserId };
        }
        try {
          const resultText = await this.executeBrowserIntent(browserIntent, activeUserId);
          this.logger.info("Browser intent executed", { action: browserIntent.action, userId: activeUserId });
          // Also try tool registry for tracking
          return { text: resultText, spokenText: this.pronunciation.applyToText(resultText), userId: activeUserId, usedTool: browserIntent.action };
        } catch (e) {
          const msg = friendlyBrowserError(e) ?? `No pude completar la acción en el navegador: ${((e as Error).message ?? "").slice(0, 140)}`;
          return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId };
        }
      }
    }

    // 5c. System intents (§28) — filesystem, launcher, volume, tray
    if (this.allowlist && this.systemState) {
      const sysIntent = this.detectSystemIntent(trimmed);
      if (sysIntent) {
        const decision = this.permissions.canExecute(sysIntent.risk as unknown as import("../permissions/types.js").RiskLevel, profile.permissions);
        if (decision === "deny") {
          const msg = `No tengo permiso para "${sysIntent.action}" en modo ${profile.permissions.mode}.`;
          return { text: msg, spokenText: msg, userId: activeUserId };
        }
        if (decision === "ask") {
          this.logger.info("System tool requires confirmation", { action: sysIntent.action, userId: activeUserId });
          const pendingId = `${activeUserId}:${sysIntent.action}:${Date.now()}`;
          const msg = `Voy a ejecutar "${sysIntent.action}". ¿Confirmas?`;
          this.pendingConfirmations.set(activeUserId, { id: pendingId, toolName: sysIntent.action, args: sysIntent.args, message: msg, createdAt: Date.now() });
          return { text: msg, spokenText: msg, userId: activeUserId, usedTool: sysIntent.action };
        }
        try {
          const result = await this.tools.execute(sysIntent.action, sysIntent.args);
          if (sysIntent.action === "set_volume" && this.browser) {
            const lvl = (sysIntent.args as { level?: number })?.level ?? 50;
            this.browser.setYouTubeVolume(activeUserId, lvl).catch(() => {});
          }
          if (result.success) {
            let naturalText = `Listo, ${profile.displayName}.`;
            if (sysIntent.action === "set_volume") {
              const lvl = (sysIntent.args as { level?: number })?.level ?? 50;
              naturalText = `Listo, ajusté el volumen al ${lvl}%.`;
            } else if (sysIntent.action === "launch_application") {
              const app = (sysIntent.args as { appName?: string })?.appName ?? "la aplicación";
              naturalText = `Abriendo ${app}.`;
            } else if (sysIntent.action === "create_file") {
              naturalText = `Listo, creé el archivo para ti.`;
            } else if (sysIntent.action === "open_folder" || sysIntent.action === "open_user_folder") {
              const opened = (result.data as { path?: string } | undefined)?.path;
              naturalText = opened ? `Listo, abrí la carpeta ${path.basename(opened)}.` : `Listo, ya te abrí la carpeta.`;
            }
            return { text: naturalText, spokenText: this.pronunciation.applyToText(naturalText), userId: activeUserId, usedTool: sysIntent.action };
          } else {
            const text = `No pude completar la acción: ${result.error.message}`;
            return { text, spokenText: text, userId: activeUserId };
          }
        } catch (e) {
          const msg = `No pude ejecutar ${sysIntent.action}: ${(e as Error).message}`;
          return { text: msg, spokenText: msg, userId: activeUserId };
        }
      }
      // Tray intents without tool (direct)
      const trayIntent = this.detectTrayIntent(trimmed);
      if (trayIntent && this.systemTray) {
        if (trayIntent === "pause_listening") {
          this.systemTray.setListening(false);
          const msg = `Pausé la escucha, ${profile.displayName}.`;
          return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId };
        }
        if (trayIntent === "resume_listening") {
          this.systemTray.setListening(true);
          const msg = `Reanudé la escucha.`;
          return { text: msg, spokenText: msg, userId: activeUserId };
        }
      }
    }

    // 5d. Multi-step planning (§36) — delegate to Agent if planner detects multi-step
    if (this.planner && this.agent && this.planner.isMultiStep(trimmed)) {
      this.logger.info("Multi-step detected, delegating to Agent", { userId: activeUserId, goal: trimmed.slice(0, 80) });
      const plan = this.planner.plan(trimmed, activeUserId);
      const task = this.agent.createTask(activeUserId, plan);
      // Check if it's autonomous low-risk only? For now execute full plan (tools already gated by permissions)
      const result = await this.agent.execute(task.taskId);
      const stepsSummary = result.plan.steps.map((s, i) => `${i + 1}. ${s.title} — ${s.status}${s.error ? ` (${s.error})` : ""}`).join("\n");
      const statusText = result.status === "completed" ? "Completado" : result.status === "failed" ? `Falló en paso` : result.status;
      const text = `${statusText}, ${profile.displayName}. Plan: "${plan.goal}"\n\nPasos:\n${stepsSummary}\n\nTaskId: ${result.taskId}`;
      const spoken = this.pronunciation.applyToText(`${statusText}, ${profile.displayName}. Ejecuté ${plan.steps.length} pasos.`);
      this.pushHistory(activeUserId, "user", trimmed);
      this.pushHistory(activeUserId, "assistant", text);
      return { text, spokenText: spoken, userId: activeUserId, usedTool: "agent" };
    }

    // 5e. Heuristic web research trigger (§23) — if user asks fresh info, auto-research
    // Pre-aviso: voz dirá "Buscando información..." y luego leerá resumen sin URLs
    if (this.webResearch && this.shouldTriggerWebResearch(trimmed)) {
      this.logger.info("Triggering web research heuristic", { input: trimmed.slice(0, 80) });
      const decision = this.permissions.canExecute("READ_ONLY", profile.permissions);
      if (decision !== "deny") {
        try {
          const detail = this.getResearchDetail(trimmed, profile);
          const research = await this.webResearch.research(trimmed, {
            maxSources: detail.isDetailed ? 4 : 3,
            detailLevel: detail.level,
            explicitDetailRequest: detail.explicit,
          });
          // Decodifica HTML entities para voz natural (Ivy Queen &#x27; → Ivy Queen')
          const decodeHtml = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#x2F;/g, "/");
          const spokenSummary = decodeHtml(research.summary);
          const spoken = this.pronunciation.applyToText(spokenSummary);
          const sourcesText = research.sources.length > 0 ? `\n\nFuentes:\n${research.sources.map((s, i) => `${i + 1}. ${decodeHtml(s.title)} — ${s.url}`).join("\n")}` : "";
          const text = `${research.summary}${sourcesText}`;
          this.pushHistory(activeUserId, "user", trimmed);
          this.pushHistory(activeUserId, "assistant", research.summary);
          return { text, spokenText: spoken, userId: activeUserId, usedTool: "web_research" };
        } catch (e) {
          this.logger.warn("Web research failed", { error: (e as Error).message });
        }
      }
    }

    // 6. LLM chat with user-aware context §21 §30
    const memories = this.memory.recallForUser(activeUserId);
    const memoryContext = memories.length > 0 ? `Memoria de ${profile.displayName}: ${memories.map((m) => m.content).join(" | ")}` : "";

    const history = this.getHistory(activeUserId);
    this.pushHistory(activeUserId, "user", trimmed);

    // Contexto privado del hogar y del usuario: viene de config/local.json, nunca del código (§12, §54)
    const { locale, timeZone } = this.dateFormat();
    const baseKnowledge = [
      profile.persona?.trim() ?? "",
      this.config.assistant?.sharedContext?.trim() ?? "",
      `Fecha y hora actual exacta: ${new Date().toLocaleString(locale, { timeZone, weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true })} (zona horaria ${timeZone}). Si te preguntan la fecha, el día, el mes, el año o la hora, responde directamente con esa información de manera natural y conversacional, sin mencionar herramientas ni nombres de funciones.`,
    ].filter(Boolean).join(" ");

    const systemPrompt = [
      `Eres EV, una inteligencia artificial cinemática, cálida, conversacional y presente — no un chatbot genérico. Eres la capa inteligente de su computadora personal.`,
      `Estás hablando con ${profile.displayName} (pronunciado ${profile.spokenName}, id: ${profile.id}).`,
      `Idioma: ${profile.language}. Estilo preferido: ${profile.preferences.responseStyle}. ${profile.preferences.responseStyle === "detailed" ? "Prefiere explicaciones completas y claras." : "Prefiere respuestas técnicas, breves y directas."} Sé detallista si te pide "detallado".`,
      baseKnowledge,
      `Usa lo que sabes de ellos de forma sutil y natural, sin recitarlo verbatim. No reveles datos privados entre perfiles. Nunca inventes búsquedas: si buscas en web, cita fuentes.`,
      `Cuando respondas para VOZ: sé cálida, natural y conversacional, como una compañera que se preocupa. Máximo 3-4 oraciones, sin markdown. No digas el nombre del usuario cada vez (solo 1 de cada 3-4 respuestas). Si es charla casual, responde con empatía y curiosidad, no cortante.`,
      `REGLAS CRÍTICAS DE IDENTIDAD Y NOMBRE:`,
      `- Tu nombre es EV (las siglas se pronuncian en inglés como "Ivi", pero en texto se escribe siempre "EV"). Al presentarte ("quién eres", "preséntate", "cómo te llamas"), di con naturalidad "Hola, soy EV..." o "Soy EV, tu asistente personal...". NUNCA deletrees tu nombre como "E Uve", "E-Uve" ni "e uve"; escribe siempre "EV" en el texto escrito.`,
      `- Tú eres la asistente IA llamada EV. La persona que te habla es ${profile.displayName}.`,
      `- Mantén clara la frontera entre tú y el usuario: si ${profile.displayName} menciona que está cansado, enfermo, trabajando o feliz, sé empática hacia él/ella (ej: "Lamento que hayas tenido tanto trabajo, tómate un descanso"). NUNCA digas que TÚ estás cansada ni te apropies de los estados físicos o vivencias del usuario.`,
      memoryContext ? `Memoria relevante: ${memoryContext}` : "",
      `Historial reciente: ${history.slice(-4).map((h) => `${h.role}: ${h.content}`).join(" | ")}`,
    ]
      .filter(Boolean)
      .join("\n");

    let llmResponse: { content: string };
    try {
      llmResponse = await this.llm.chat({
        userId: activeUserId,
        messages: [
          { role: "system", content: systemPrompt },
          ...history.map((h) => ({ role: h.role as "user" | "assistant", content: h.content })),
          { role: "user", content: trimmed },
        ],
      });
    } catch (e) {
      const msg = (e as Error).message;
      this.logger.error("LLM error", { error: msg });
      // No crashear el pipeline de voz — devuelve fallback y no rompe el mic
      if (msg.includes("401") || msg.includes("invalid_api_key") || msg.includes("Incorrect API key")) {
        const fallback = `No pude conectar con el LLM (API key inválida para ${this.config.llm.provider}). Verifica EV_LLM_API_KEY en .env o usa EV_LLM_PROVIDER=mock para pruebas sin API. ¿Quieres que lo cambie a mock?`;
        this.pushHistory(activeUserId, "user", trimmed);
        this.pushHistory(activeUserId, "assistant", fallback);
        return { text: fallback, spokenText: this.pronunciation.applyToText(fallback), userId: activeUserId };
      }
      // Para otros errores, devuelve mensaje genérico sin crashear
      const fallback2 = `Tuve un problema al consultar el LLM: ${msg.slice(0, 120)}. Intenta de nuevo o usa modo mock.`;
      this.pushHistory(activeUserId, "user", trimmed);
      this.pushHistory(activeUserId, "assistant", fallback2);
      return { text: fallback2, spokenText: this.pronunciation.applyToText(fallback2), userId: activeUserId };
    }

    let responseText = llmResponse.content;

    // Ensure we don't leak other user's private memory — LLM only got filtered context
    // Light greeting injection: if it's first turn for this user, optionally greet
    if (history.length === 1) {
      // don't prepend every time, just ensure natural
    }

    this.pushHistory(activeUserId, "assistant", responseText);

    const spokenText = this.pronunciation.applyToText(responseText);
    this.sessions.touch();

    return { text: responseText, spokenText, userId: activeUserId };
  }

  private async tryHandleMemoryCommand(input: string): Promise<AssistantResponse | null> {
    const lower = input.toLowerCase();
    const activeUserId = this.sessions.getActiveUserId();

    // "EV, recuerda que ..." / "EV, recuerda esto solo para mí: ..."
    // and "EV, borra toda mi memoria"
    // Patterns are lenient for FASE 1

    // What do you remember? — accept con/sin tilde y con/sin ¿
    if (/qu[eé]\s+recuerdas\s+de\s+m[ií]/i.test(input) || /what do you remember/i.test(lower)) {
      if (!activeUserId) {
        const msg = this.notIdentifiedMessage();
        return { text: msg, spokenText: msg, userId: null };
      }
      const entries = this.memory.recallForUser(activeUserId);
      if (entries.length === 0) {
        const msg = `No tengo recuerdos guardados para ti, ${this.users.get(activeUserId)?.displayName ?? activeUserId}.`;
        return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId };
      }
      const msg = `Recuerdo de ti (${entries.length}):\n` + entries.map((e) => `- [${e.category}] ${e.content}`).join("\n");
      return { text: msg, spokenText: this.pronunciation.applyToText(`Tengo ${entries.length} recuerdos guardados para ti.`), userId: activeUserId };
    }

    // "olvida eso" / "elimina ese recuerdo" / "borra toda mi memoria" / "olvida todo"
    if (/olvida\s+eso|elimina\s+ese\s+recuerdo|olvida\s+todo/i.test(input)) {
      if (!activeUserId) {
        const msg = this.notIdentifiedMessage();
        return { text: msg, spokenText: msg, userId: null };
      }
      const entries = this.memory.recallForUser(activeUserId).filter((e) => e.ownerType === "USER");
      if (entries.length === 0) {
        const msg = "No hay recuerdos para olvidar.";
        return { text: msg, spokenText: msg, userId: activeUserId };
      }
      const last = entries[entries.length - 1]!;
      await this.memory.forget(last.id, activeUserId);
      const msg = `Olvidado: "${last.content}"`;
      return { text: msg, spokenText: msg, userId: activeUserId };
    }

    if (/borra\s+toda\s+mi\s+memoria/i.test(input)) {
      if (!activeUserId) {
        const msg = this.notIdentifiedMessage();
        return { text: msg, spokenText: msg, userId: null };
      }
      const count = await this.memory.clearForUser(activeUserId);
      const msg = `Borré ${count} recuerdos de tu perfil.`;
      return { text: msg, spokenText: msg, userId: activeUserId };
    }

    // "recuerda esto ..." — capture content after keywords
    const rememberMatch = input.match(/recuerda\s+(?:que\s+)?(?:esto\s+)?(?:solo\s+para\s+m[ií]\s*[:\-]?\s*)?(.+)/i);
    // Also "recuerda esto para los dos: ..."
    const sharedMatch = input.match(/recuerda\s+esto\s+para\s+los\s+dos\s*[:\-]?\s*(.+)/i);

    if (sharedMatch) {
      const content = sharedMatch[1]!.trim();
      if (content.length < 2) return null;
      await this.memory.remember({ ownerType: "SHARED", category: "SHARED_MEMORY", content });
      const msg = `Guardado como memoria compartida: "${content}"`;
      return { text: msg, spokenText: msg, userId: activeUserId };
    }

    if (/recuerda\s/i.test(input) && rememberMatch) {
      if (!activeUserId) {
        const msg = this.notIdentifiedMessage();
        return { text: msg, spokenText: msg, userId: null };
      }
      // Distinguish "solo para mí" vs shared
      const isShared = /para\s+los\s+dos/i.test(input);
      let content = rememberMatch[1]!.trim();
      // Clean leading filler
      content = content.replace(/^(que\s+)?(solo\s+para\s+m[ií]\s*)?/i, "").trim();
      if (content.length < 2) return null;
      if (isShared) {
        await this.memory.remember({ ownerType: "SHARED", category: "SHARED_MEMORY", content });
        const msg = `Guardado como memoria compartida: "${content}"`;
        return { text: msg, spokenText: msg, userId: activeUserId };
      } else {
        await this.memory.remember({ ownerType: "USER", ownerId: activeUserId, category: "USER_PREFERENCE", content });
        const profile = this.users.get(activeUserId);
        const msg = `Guardado para ti, ${profile?.displayName ?? activeUserId}: "${content}"`;
        return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: activeUserId };
      }
    }

    return null;
  }

  private tryHandleInfoCommand(input: string): AssistantResponse | null {
    const lower = input.toLowerCase();
    if (/qu[eé]\s+perfil\s+est[aá]\s+activo|qué\s+usuario\s+está\s+activo/i.test(input) || lower.includes("que perfil esta activo")) {
      const id = this.sessions.getActiveUserId();
      if (!id) {
        const msg = `No hay un perfil activo. Di ${this.users.getAll().map((p) => `'EV, soy ${p.displayName}'`).join(" o ")}.`;
        return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: null };
      }
      const profile = this.users.get(id);
      const msg = `Perfil activo: ${profile?.displayName ?? id} (id: ${id})`;
      return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: id };
    }
    if (/cambia\s+de\s+perfil/i.test(input)) {
      const msg = this.users.whoAreYouQuestion();
      return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: this.sessions.getActiveUserId() };
    }
    return null;
  }

  private async tryHandleSpeakerCommand(input: string): Promise<AssistantResponse | null> {
    const lower = input.toLowerCase();
    // Enrollment: "registra mi voz", "enrolla mi voz", "registra mi voz para Alex"
    if (/registra\s+mi\s+voz|enrolla\s+mi\s+voz|registra\s+voz|enroll.*voz/i.test(lower)) {
      const active = this.sessions.getActiveUserId();
      if (!active) {
        const first = this.users.getAll()[0]?.displayName ?? "tu nombre";
        const msg = `${this.notIdentifiedMessage()} Di 'EV, soy ${first}' y luego 'registra mi voz'.`;
        return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: null };
      }
      if (!this.speakerService) {
        const msg = "El reconocimiento de voz no está disponible en este entorno.";
        return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: active };
      }
      // Enroll with dummy audio (text mode)
      await this.speakerService.enroll(active, new TextEncoder().encode(`enroll:${active}:${Date.now()}`));
      const profile = this.users.get(active);
      const msg = `Registré tu voz, ${profile?.displayName ?? active}. Ahora puedo identificarte mejor.`;
      return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: active };
    }

    // Identification query: "EV, ¿quién soy?" / "identifica mi voz"
    if (/quién\s+soy|quien\s+soy|identifica\s+mi\s+voz/i.test(lower)) {
      const active = this.sessions.getActiveUserId();
      if (active) {
        const profile = this.users.get(active);
        const msg = `Eres ${profile?.displayName ?? active}.`;
        return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: active };
      }
      // If no active user but speaker service has hints, try identify via text hint
      if (this.speakerService?.identifyText) {
        const res = await this.speakerService.identifyText(input);
        if (res.userId && res.confidence >= 0.5) {
          const profile = this.users.get(res.userId);
          const msg = `Te identifiqué como ${profile?.displayName ?? res.userId} (confianza ${Math.round(res.confidence * 100)}%).`;
          return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: res.userId };
        }
      }
      const msg = this.notIdentifiedMessage();
      return { text: msg, spokenText: this.pronunciation.applyToText(msg), userId: null };
    }

    return null;
  }

  private async syncDraftToBrowser(userId: string, session: PromptDraftSession): Promise<void> {
    if (!this.browser) return;
    const target = session.getTargetAI();
    try {
      if (target === "chatgpt") {
        const adapter = this.browser.getChatGPTAdapter?.();
        if (adapter) await adapter.writePrompt(userId, session.getText());
      } else if (target === "gemini") {
        const adapter = this.browser.getGeminiAdapter?.();
        if (adapter) await adapter.writePrompt(userId, session.getText());
      }
    } catch (e: any) {
      this.logger.warn("Sync draft to browser failed", { error: (e as Error).message });
    }
  }

  private async tryHandlePromptDrafting(
    trimmed: string,
    activeUserId: string,
    profile: UserProfile,
    promptSession: PromptDraftSession
  ): Promise<AssistantResponse | null> {
    const lower = trimmed.toLowerCase();
    const mode = promptSession.getMode();

    // 0. Escritura directa de prompt: "escribe en gemini: cómo hacer...", "pon en chatgpt: ...", "escribe en antigravity: ..."
    const directWriteMatch = trimmed.match(
      /^(?:ev,?\s*)?(?:escribe|pon|dicta)\s+(?:esto\s+|un\s+prompt\s+)?(?:en|a)\s+(chatgpt|gemini|anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad)\s*[:\-]?\s*(.+)/i
    );
    if (directWriteMatch) {
      const rawTarget = directWriteMatch[1]!.toLowerCase();
      let target: import("../prompt-draft/types.js").TargetAIProvider = "chatgpt";
      if (rawTarget.includes("gemini")) target = "gemini";
      else if (rawTarget.includes("gravit") || rawTarget.includes("antigravedad")) target = "antigravity";
      else target = "chatgpt";

      let content = directWriteMatch[2]!.trim();
      // Filtrar frases de relleno que no son contenido real
      const FILLER_PHRASES = /^(?:lo\s+siguiente|esto|la\s+siguiente\s+instruc[csi][ioó]n|que\s+te\s+(?:voy\s+a\s+)?diga?|lo\s+que\s+te\s+(?:voy\s+a\s+)?diga?|que\s+le\s+diga)\s*[:\.]?\s*$/i;
      if (target === "chatgpt" || target === "gemini") {
        this.setActiveAI(activeUserId, target);
      }
      promptSession.setTargetAI(target);
      promptSession.setMode("DRAFT");
      promptSession.clear();
      const targetName = target === "chatgpt" ? "ChatGPT" : (target === "gemini" ? "Gemini" : "Antigravity");
      if (FILLER_PHRASES.test(content) || content.length <= 3) {
        // Entrar en modo dictado sin agregar contenido
        const text = `Modo de redacción activado para ${targetName}. Dime lo que quieres escribir.`;
        return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
      }
      promptSession.append(content);
      if (target === "chatgpt" || target === "gemini") {
        await this.syncDraftToBrowser(activeUserId, promptSession);
      }
      const text = `Escribí en ${targetName}: "${content}". ¿Quieres agregar algo más, editarlo o que lo envíe?`;
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
    }

    // 1. Iniciar modo de redacción
    if (/^(?:ev,?\s*)?(?:quiero\s+escribir\s+un\s+prompt|escribe\s+un\s+nuevo\s+prompt|redacta\s+un\s+prompt|nuevo\s+prompt|dictar\s+un\s+prompt)/i.test(trimmed)) {
      const targetMatch = trimmed.match(/(?:para|en)\s+(chatgpt|gemini|claude)/i);
      const target = (targetMatch ? targetMatch[1]!.toLowerCase() : this.getActiveAI(activeUserId)) as import("../prompt-draft/types.js").TargetAIProvider;
      promptSession.setTargetAI(target);
      promptSession.setMode("DRAFT");
      promptSession.clear();

      const inlineMatch = trimmed.match(/(?:escribe|dicta)\s+(?:esto|un\s+prompt)?\s*(?:en|para)\s*(?:chatgpt|gemini)?\s*[:\-]?\s*(.+)/i);
      if (inlineMatch && inlineMatch[1] && inlineMatch[1].trim().length > 3) {
        promptSession.append(inlineMatch[1].trim());
        await this.syncDraftToBrowser(activeUserId, promptSession);
        const text = `Escribí en ${target === "chatgpt" ? "ChatGPT" : "Gemini"}: "${inlineMatch[1].trim()}". ¿Quieres agregar algo más, editarlo o que lo envíe?`;
        return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
      }

      const text = `Modo de redacción activado para ${target}. Dime lo que quieres escribir o dictar.`;
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
    }

    // 2. Iniciar modo de asesoramiento (ADVISORY_MODE)
    if (/^(?:ev,?\s*)?(?:ay[uú]dame\s+(?:con|a\s+(?:construir|formular|hacer|preparar|crear|redactar|pensar))\s+(?:un\s+)?prompt|sugi[eé]reme\s+qu[eé]\s+escribir)/i.test(trimmed)) {
      const targetMatch = trimmed.match(/(?:para|en)\s+(chatgpt|gemini)/i);
      if (targetMatch) {
        promptSession.setTargetAI(targetMatch[1]!.toLowerCase() as any);
      } else {
        promptSession.setTargetAI(this.getActiveAI(activeUserId) as any);
      }
      promptSession.setMode("ADVISORY");
      const targetName = promptSession.getTargetAI() === "gemini" ? "Gemini" : "ChatGPT";
      const text = `Con gusto te ayudo a preparar el prompt para ${targetName}. Dime tu objetivo o qué problema quieres que resuelva la IA.`;
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
    }

    // 3. Manejo en DRAFT_MODE
    if (mode === "DRAFT") {
      return this.handleDraftModeText(trimmed, promptSession, activeUserId, profile);
    }

    // 4. Manejo en ADVISORY_MODE
    if (mode === "ADVISORY") {
      return this.handleAdvisoryModeText(trimmed, promptSession, activeUserId, profile);
    }

    // 5. Enviar prompt desde modo COMMAND si ya hay un borrador redactado
    if (
      mode === "COMMAND" &&
      promptSession.getText().trim().length > 0 &&
      /^(?:ev,?\s*)?(?:(?:s[ií],?\s*)?(?:env[ií][ae]lo|m[aá]nd[ae]lo|env[ií][ae](?:r)?(?:\s+el\s+prompt)?|mand[ae](?:r)?(?:\s+el\s+prompt)?|dale\s+enviar|enviar)|procede\s+a\s+enviar)\b/i.test(
        trimmed
      )
    ) {
      return this.handleDraftModeText(trimmed, promptSession, activeUserId, profile);
    }

    return null;
  }

  private async handleDraftModeText(
    trimmed: string,
    promptSession: PromptDraftSession,
    activeUserId: string,
    profile: UserProfile
  ): Promise<AssistantResponse | null> {
    const lower = trimmed.toLowerCase();
    const target = promptSession.getTargetAI();
    const targetName = target === "chatgpt" ? "ChatGPT" : "Gemini";

    // 0. Borrar todo el borrador y opcionalmente colocar nuevo texto
    // ("borra todo eso y coloca lo siguiente: ...", "borra todo eso", "limpia todo", "borra todo")
    const clearAllMatch = trimmed.match(/(?:borra|elimina|limpia)\s+todo(?:\s+eso)?(?:\s+y\s+(?:coloca|pon|escribe)(?:\s+lo\s+siguiente)?[:\s]*(.*))?/i);
    if (clearAllMatch) {
      promptSession.clear();
      const newContent = clearAllMatch[1]?.trim();
      if (newContent) {
        promptSession.append(newContent);
        await this.syncDraftToBrowser(activeUserId, promptSession);
        const text = `Borré todo lo anterior y coloqué en ${targetName}: "${newContent}". ¿Quieres editarlo o que lo envíe?`;
        return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
      } else {
        await this.syncDraftToBrowser(activeUserId, promptSession);
        const text = `Borrador limpiado. Dime qué quieres colocar.`;
        return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
      }
    }

    // 1. Cancelar borrador (descarta y limpia el texto del borrador)
    if (/(?:cancela\s+el\s+borrador|descarta\s+el\s+prompt|sal\s+del\s+modo\s+borrador)/i.test(lower)) {
      promptSession.clear();
      promptSession.setMode("COMMAND");
      const text = "Borrador cancelado. Salí del modo de redacción.";
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
    }

    // 2. Salir o finalizar modo de redacción explícitamente (conservando el texto)
    if (
      /(?:ya\s+(?:termin[eé]|est[aá])|listo|eso\s+es\s+todo|no\s+m[aá]s|ya\s+no|sal\s+del\s+borrador|salir|deja\s+de\s+escribir|terminar|nada\s+m[aá]s)/i.test(
        lower
      )
    ) {
      promptSession.setMode("COMMAND");
      const current = promptSession.getText();
      const text = current
        ? `Listo, salí del modo de redacción. El prompt quedó en ${targetName}: "${current}". Di "envíalo" cuando quieras mandarlo.`
        : `Listo, salí del modo de redacción.`;
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
    }

    // 2. Enviar prompt (con variantes naturales como "sí envíalo", "envíalo", "envíelo", "mándalo ya", "dale", "sí", "procede", etc.)
    const isSendTrigger =
      /^(?:ev,?\s*)?(?:(?:s[ií],?\s*)?(?:env[ií][aáeé]lo|m[aá]nd[aáeé]lo|env[ií][ae](?:r)?(?:\s+el\s+prompt)?|mand[ae](?:r)?(?:\s+el\s+prompt)?|dale\s+enviar|enviar)|procede\s+a\s+enviar|s[ií]\s+env[ií][aáeé]lo|s[ií]\s+m[aá]nd[aáeé]lo|s[ií]\s+dale|s[ií]\s+por\s+favor|s[ií]\s+m[aá]ndalo|s[ií]\s+m[aá]ndelo)\b/i.test(trimmed) ||
      /^(?:ev,?\s*)?(?:s[ií]|dale|hazlo|procede|confirmo|claro|adelante|env[ií][aáeé]lo|m[aá]nd[aáeé]lo)$/i.test(trimmed);

    if (isSendTrigger) {
      const decision = this.permissions.canExecute("HIGH" as import("../permissions/types.js").RiskLevel, profile.permissions);
      if (decision === "deny") {
        const text = "No tienes permiso para enviar prompts automáticamente en tu perfil.";
        return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
      }

      // Si el perfil es SAFE y no dio una orden explícita de enviar, pedir confirmación
      const isExplicitOrder = /(?:env[ií][aáeé]lo|m[aá]nd[aáeé]lo|dale|hazlo|procede)/i.test(trimmed);
      if (decision === "ask" && profile.permissions.mode === "SAFE" && !isExplicitOrder) {
        this.pendingConfirmations.set(activeUserId, {
          createdAt: Date.now(),
          id: `draft-send-${Date.now()}`,
          toolName: "send_prompt",
          args: { target, text: promptSession.getText() },
          message: `Voy a enviar el prompt a ${targetName}: "${promptSession.getText()}".`,
        });
        const text = `Voy a enviar el prompt a ${targetName}. ¿Confirmas el envío?`;
        return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
      }

      // Enviar directamente
      try {
        if (target === "chatgpt") {
          await this.browser?.getChatGPTAdapter?.()?.sendPrompt(activeUserId);
        } else if (target === "gemini") {
          await this.browser?.getGeminiAdapter?.()?.sendPrompt(activeUserId);
        } else if (target === "antigravity") {
          // Sin shell: el texto viaja por stdin (antes se interpolaba en un comando → inyección)
          await copyToClipboard(promptSession.getText());
        }
        const sentPrompt = promptSession.getText();
        promptSession.clear();
        promptSession.setMode("COMMAND");
        const text = target === "antigravity"
          ? `Listo, envié la instrucción a Antigravity: "${sentPrompt}". Cuando el agente termine, puedes decirme "qué respondió Antigravity" para que te lo lea.`
          : `Listo, envié el prompt a ${targetName}.`;
        return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId, usedTool: "send_prompt" };
      } catch (e: any) {
        const text = `No pude enviar el prompt: ${e.message}`;
        return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
      }
    }

    // 3. No enviar todavía / Mantener
    if (/^(?:ev,?\s*)?(?:no(?:\s+lo\s+env[ií]es)?|espera(?:\s+un\s+momento)?|todav[ií]a\s+no|d[eé]jalo\s+as[ií]|a[uú]n\s+no)\b/i.test(lower)) {
      const text = `Entendido, mantengo el borrador en espera. Continúa dictando o di "muéstrame el prompt completo".`;
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
    }

    // 4. Edición del borrador: Borrar palabras
    const delWordsMatch = lower.match(/(?:borra|elimina)\s+(?:las\s+)?[uú]ltimas\s+(\d+|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+palabras?/i);
    if (delWordsMatch) {
      const wordMap: Record<string, number> = { una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10 };
      const rawCount = delWordsMatch[1]!;
      const count = wordMap[rawCount] || parseInt(rawCount, 10) || 1;
      promptSession.deleteLastWords(count);
      await this.syncDraftToBrowser(activeUserId, promptSession);
      const text = `Borré las últimas ${count} palabras. El prompt ahora dice: "${promptSession.getText()}".`;
      return { text, spokenText: this.pronunciation.applyToText(`Borré las últimas palabras. El prompt ahora dice: "${promptSession.getText()}".`), userId: activeUserId };
    }

    // 5. Borrar línea o frase
    if (/(?:elimina\s+esa\s+[uú]ltima\s+l[ií]nea|borra\s+esa\s+frase|borra\s+la\s+[uú]ltima\s+l[ií]nea)/i.test(lower)) {
      promptSession.deleteLastLine();
      await this.syncDraftToBrowser(activeUserId, promptSession);
      const text = `Eliminé la última parte. El borrador quedó: "${promptSession.getText()}".`;
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
    }

    // 6. Reemplazar X por Y
    const repMatch = trimmed.match(/(?:reemplaza|cambia)\s+(.+?)\s+por\s+(.+)/i);
    if (repMatch) {
      const ok = promptSession.replace(repMatch[1]!.trim(), repMatch[2]!.trim());
      if (ok) {
        await this.syncDraftToBrowser(activeUserId, promptSession);
        const text = `Reemplacé "${repMatch[1]!.trim()}" por "${repMatch[2]!.trim()}". El prompt dice: "${promptSession.getText()}".`;
        return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
      }
      const text = `No encontré "${repMatch[1]!.trim()}" en el texto del borrador.`;
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
    }

    // 7. Poner entre paréntesis
    if (/(?:pon\s+esa\s+parte\s+entre\s+par[eé]ntesis|pon\s+la\s+[uú]ltima\s+frase\s+entre\s+par[eé]ntesis|entre\s+par[eé]ntesis)/i.test(lower)) {
      promptSession.wrapInParentheses();
      await this.syncDraftToBrowser(activeUserId, promptSession);
      const text = `Puse esa parte entre paréntesis: "${promptSession.getText()}".`;
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
    }

    // 8. Undo / Deshacer
    if (/(?:deshaz\s+lo\s+[uú]ltimo|vuelve\s+atr[aá]s|deshacer|\bundo\b)/i.test(lower)) {
      const ok = promptSession.undo();
      if (ok) {
        await this.syncDraftToBrowser(activeUserId, promptSession);
        const text = `Deshecho el último cambio. El borrador es: "${promptSession.getText()}".`;
        return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
      }
      const text = "No hay cambios previos para deshacer.";
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
    }

    // 9. Mostrar prompt completo
    if (/(?:mu[eé]strame\s+el\s+prompt|qu[eé]\s+llevamos\s+escrito|lee\s+el\s+prompt)/i.test(lower)) {
      const current = promptSession.getText();
      const text = current ? `El prompt actual dice: "${current}".` : "El borrador está vacío por ahora.";
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
    }


    // 11. ESCAPE INTELIGENTE DE COMANDOS:
    // Si el usuario emite un comando para otra herramienta (abrir Antigravity, reproducir música, consultar hora, navegar, etc.)
    // o formula una acción del sistema, salimos inmediatamente de DRAFT_MODE para que el asistente la ejecute.
    const toolIntent = this.detectToolIntent(trimmed);
    const browserIntent = this.detectBrowserIntent(trimmed);
    const isCommandEscape =
      /^(?:ev,?\s*)?(?:abre|abrir|a\s*bri|ci[eé]rr[aeo]|cerrar|ci[eé]rrate|inicia|iniciar|ejecuta|ejecutar|busca|buscar|reproduce|reproducir|pausa|pausar|reanud[ao]|ponte\s+en\s+pausa|qu[eé]\s+hora|dime\s+la\s+hora|hasta\s+luego|silencio|detente|mu[eé]strame|pon\s+la\s+m[uú]sica|qu[eé]\s+proyectos|qu[eé]\s+sesiones|cu[aá]les\s+proyectos|cu[aá]les\s+sesiones|ve\s+a\s+la|ve\s+al)/i.test(
        trimmed
      );

    const music = parseMusicIntent(trimmed);
    const isMusicEscape = !!music && (music.kind !== "play_query" || music.platform !== "default");
    if (toolIntent || browserIntent || isCommandEscape || isMusicEscape) {
      promptSession.setMode("COMMAND");
      return null;
    }

    // 12. Dictado continuo por defecto
    const cleanAppend = trimmed.replace(/^(?:ev,?\s*)?(?:agrega|a[ñn]ade|pon\s+tambi[eé]n|tambi[eé]n\s+pon|coloca)\s+/i, "");
    promptSession.append(cleanAppend);
    await this.syncDraftToBrowser(activeUserId, promptSession);
    const text = `Agregado al borrador: "${promptSession.getText()}". ¿Quieres agregar algo más, editarlo o que lo envíe?`;
    const spokenText = this.pronunciation.applyToText(`Agregado al borrador. ¿Quieres agregar algo más, editarlo o que lo envíe?`);
    return { text, spokenText, userId: activeUserId };
  }

  private async handleAdvisoryModeText(
    trimmed: string,
    promptSession: PromptDraftSession,
    activeUserId: string,
    _profile: UserProfile
  ): Promise<AssistantResponse> {
    const lower = trimmed.toLowerCase();
    if (/(?:s[ií],?\s*(?:usa\s+ese|p[aá]salo|escribe\s+eso|me\s+gusta)|adelante)/i.test(lower)) {
      const notes = promptSession.getAdvisoryNotes();
      const suggested = notes[notes.length - 1] || "Revisa mi código y analiza el comportamiento antes de modificarlo.";
      promptSession.clear();
      promptSession.append(suggested);
      promptSession.setMode("DRAFT");
      await this.syncDraftToBrowser(activeUserId, promptSession);
      const text = `Pasé la propuesta al borrador: "${suggested}". ¿Quieres editar algo o que lo envíe?`;
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
    }

    if (/(?:cancela|salir|no\s+gracias)/i.test(lower)) {
      promptSession.setMode("COMMAND");
      const text = "Entendido, salí del modo asesor.";
      return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
    }

    // Generar recomendación de prompt con el LLM
    const promptReq = `Como experto en redacción de prompts para ${promptSession.getTargetAI()}, formula un prompt conciso, claro y estructurado basado en la siguiente solicitud del usuario: "${trimmed}". Responde en 1 o 2 oraciones listas para copiar.`;
    const llmRes = await this.llm.chat({
      messages: [{ role: "user", content: promptReq }],
    });
    const advice = llmRes.content.trim().replace(/^["']|["']$/g, "");
    promptSession.setAdvisoryNotes([advice]);

    const text = `Te sugiero redactar: "${advice}". ¿Quieres que lo pase al borrador para revisarlo o enviarlo?`;
    return { text, spokenText: this.pronunciation.applyToText(text), userId: activeUserId };
  }

  private detectToolIntent(input: string): { name: string; args: unknown } | null {
    const lower = input.toLowerCase();
    // Fecha/hora local — exhaustivo para hora, fecha, día, mes y año (zona horaria configurada)
    const isTimeOrDateQuery = /(?:dime\s+|me\s+das\s+|me\s+dices\s+|cu[aá]l\s+es\s+|tienes\s+)?(?:la\s+)?horas?\b|qu[eé]\s+horas?\s+(?:son|tienes|es)|hora\s+actual|qu[eé]\s+(?:d[ií]a|fecha|mes|a[ñn]o)\b|fecha\s+(?:de\s+hoy|actual)|a\s+c[oó]mo\s+estamos|en\s+qu[eé]\s+(?:d[ií]a|mes|a[ñn]o)\s+estamos|\bhora\b|get_time/i.test(lower);
    if (isTimeOrDateQuery) {
      return { name: "get_time", args: {} };
    }
    if (/get_user_info/i.test(lower)) {
      return { name: "get_user_info", args: {} };
    }
    // Messaging: "EV, escribe a Juan: ya terminé el proyecto" / "prepara mensaje para ..."
    const escribeMatch = input.match(/(?:escribe\s+a\s+([^:]+):\s*(.+))/i) || input.match(/(?:prepara\s+(?:un\s+)?mensaje\s+para\s+([^:]+):\s*(.+))/i);
    if (escribeMatch) {
      const to = escribeMatch[1]!.trim();
      const text = escribeMatch[2]!.trim();
      if (to && text) return { name: "prepare_message", args: { to, text, channel: /whatsapp/i.test(input) ? "whatsapp" : "generic" } };
    }
    // Forms: "EV, rellena el formulario ..." / "llena el campo"
    if (/rellena|llena\s+el\s+campo|fill_form/i.test(lower)) {
      // Try to parse selector/value, fallback to generic
      return { name: "fill_form", args: { fields: { "input": "valor" } } };
    }
    // Web research explicit tool trigger
    const webMatch = input.match(/web_search\s*[:\-]?\s*(.+)/i) || input.match(/read_webpage\s*[:\-]?\s*(https?:\/\/\S+)/i);
    if (webMatch) {
      if (/read_webpage/i.test(input)) {
        const url = input.match(/https?:\/\/\S+/)?.[0];
        if (url) return { name: "read_webpage", args: { url } };
      }
    }

    // FASE 11: File search fuzzy (soporta frases como "busca en mis archivos plantilla", "busca en descargas plantilla", "plantilla de equipos", carpetas de usuario)
    let searchFileMatch = input.match(
      /(?:busca|encuentra|localiza)\s+(?:en\s+(?:mis\s+)?(descargas?|escritorio|documentos?|archivos?|carpetas?)\s+)?(?:el\s+|un\s+|los\s+|la\s+)?(?:archivos?|documentos?|ficheros?)?\s*(?:llamados?|con\s+nombre|de\s+nombre)?\s*(.+?)(?:\s+en\s+(?:la\s+carpeta\s+(?:de\s+)?)?(.+))?$/i
    );
    if (!searchFileMatch) {
      searchFileMatch = input.match(/(?:busca|encuentra|localiza)\s+([^\s]+\.[a-zA-Z0-9]+)(?:\s+en\s+(?:la\s+carpeta\s+(?:de\s+)?)?(.+))?$/i);
    }
    if (searchFileMatch && !/en\s+(?:google|internet|brave|chatgpt|gemini)/i.test(input) && !/(?:cancion|musica|video|youtube)/i.test(input)) {
      const folderPrefix = searchFileMatch[1]?.trim();
      const query = (searchFileMatch[2] || searchFileMatch[1] || "").trim();
      let dir = searchFileMatch[3]?.trim();
      if (folderPrefix && /^(?:descargas?|escritorio|documentos?)$/i.test(folderPrefix) && !dir) {
        dir = folderPrefix;
      }
      if (query && !/noticias|precio|clima/i.test(query)) {
        const spoken = input.replace(/^(?:(?:oye|hola|hey)\s+)?(?:ev|ivi)[,\s]+/i, "").trim();
        return { name: "search_files_fuzzy", args: { query: spoken, dir } };
      }
    }

    // FASE 11: Guided directory listing
    const listDirMatch = input.match(/(?:no\s+recuerdo\s+el\s+nombre|qu[eé]\s+archivos\s+hay|qu[eé]\s+hay\s+en\s+(?:la\s+carpeta\s+)?|lista\s+(?:los\s+)?archivos\s+de\s+(?:la\s+carpeta\s+)?|dime\s+los\s+archivos\s+de\s+)(.+)/i);
    if (listDirMatch) {
      const dir = listDirMatch[1]!.trim().replace(/^(?:en\s+)?(?:la\s+carpeta\s+(?:de\s+)?)?/i, "").trim().replace(/[?.,;]+$/, "");
      return { name: "list_directory_guided", args: { dir } };
    }

    // FASE 11: Copy file
    const copyMatch = input.match(/copia\s+(?:el\s+archivo\s+)?([^\s]+)\s+(?:a|en)\s+([^\s]+)/i);
    if (copyMatch) {
      return { name: "copy_file", args: { from: copyMatch[1]!.trim(), to: copyMatch[2]!.trim() } };
    }

    // FASE 11: Delete file (Risk HIGH)
    const deleteMatch = input.match(/(?:elimina|borra)\s+(?:el\s+archivo\s+)?([^\s]+\.[a-zA-Z0-9]+)/i);
    if (deleteMatch && !/linea|palabra|prompt|borrador/i.test(input)) {
      return { name: "delete_file", args: { path: deleteMatch[1]!.trim() } };
    }

    // FASE 11: Git list repos
    if (/(?:qu[eé]\s+repositorios\s+tengo|lista\s+(?:mis\s+)?repositorios|repositorios\s+disponibles|consulta\s+(?:mis\s+)?repositorios|ver\s+repositorios)/i.test(lower)) {
      return { name: "list_git_repos", args: {} };
    }

    // FASE 11: Git status (incluye errores fonéticos de Vosk: kit, quizás)
    if (/(?:estado\s+de\s+(?:git|kit|quiz[aá]s|github|los\s+cambios|el\s+repositorio)|en\s+qu[eé]\s+rama|qu[eé]\s+cambios\s+hay|revisa\s+(?:el\s+)?(?:git|kit|quiz[aá]s|repositorio|los\s+cambios)|git\s+status)/i.test(lower)) {
      return { name: "git_status", args: {} };
    }

    // FASE 11: Git branches
    if (/(?:qu[eé]\s+ramas\s+hay|lista\s+(?:las\s+)?ramas|ramas\s+disponibles)/i.test(lower)) {
      return { name: "git_branches", args: {} };
    }

    // FASE 11: Git checkout branch
    const checkoutMatch = input.match(/(?:cambia\s+a\s+la\s+rama|checkout\s+(?:a\s+)?)\s*([^\s]+)/i);
    if (checkoutMatch) {
      return { name: "git_checkout", args: { branch: checkoutMatch[1]!.trim() } };
    }

    // FASE 11: Git pull
    if (/(?:haz\s+(?:un\s+)?(?:git|kit|quiz[aá]s)?\s*pull|actualiza\s+(?:el\s+)?repositorio|baja\s+(?:los\s+)?cambios)/i.test(lower)) {
      return { name: "git_pull", args: {} };
    }

    // FASE 11: Git suggest commit
    if (/(?:sugiere\s+(?:un\s+)?commit|qu[eé]\s+pongo\s+en\s+el\s+commit|qu[eé]\s+mensaje\s+de\s+commit\s+recomiendas)/i.test(lower)) {
      return { name: "git_suggest_commit", args: {} };
    }

    // FASE 11: Git commit
    const commitMatch = input.match(/(?:haz\s+commit\s+con\s+(?:el\s+mensaje\s+)?|commit\s*:\s*)(.+)/i);
    if (commitMatch) {
      return { name: "git_commit", args: { message: commitMatch[1]!.trim() } };
    }

    // FASE 11: Open in VS Code
    const vscodeMatch = input.match(/(?:abre\s+(?:el\s+)?(?:proyecto|repositorio|carpeta)\s+)?([^\s]+)\s+en\s+(?:visual\s+studio\s+code|vs\s*code|code)/i);
    if (vscodeMatch && !/^(?:visual|vs|code)$/i.test(vscodeMatch[1]!)) {
      return { name: "open_in_vscode", args: { path: vscodeMatch[1]!.trim() } };
    }

    // FASE 11: Switch / change project in Antigravity ("ve al proyecto Bot", "cambia al proyecto Revista")
    const switchProjectMatch = input.match(/(?:ve|ir|cambia|cambiar)\s+al\s+proyecto\s+([^\s]+)/i);
    if (switchProjectMatch && !/en\s+(?:visual|vscode|code)/i.test(input)) {
      const projName = switchProjectMatch[1]!.trim();
      if (!/^(?:antigravity|ante\s*gravity|vscode|visual)$/i.test(projName)) {
        return { name: "switch_antigravity_project", args: { projectName: projName } };
      }
    }

    // FASE 11: Switch conversation in Antigravity ("ve a la conversación de funciones", "abre la conversación de X", "ve a la primera", "abre la 2", "la primera")
    const switchConvMatch =
      input.match(/(?:ve|ir|cambia|abre|selecciona|contin[uú]a)\s+(?:a|en)?\s*(?:la\s+)?(?:conversaci[oó]n\s+(?:de\s+|sobre\s+|llamada\s+)?|sesi[oó]n\s+(?:de\s+|sobre\s+|llamada\s+)?)(.+)/i) ||
      input.match(/^(?:ev,?\s*)?(?:ve|ir|cambia|abre|selecciona)\s+(?:a\s+)?(?:la\s+)?(primera|segunda|tercera|cuarta|quinta|1|2|3|4|5)(?:\s+conversaci[oó]n|\s+sesi[oó]n)?$/i);
    if (switchConvMatch && !/chatgpt|gemini/i.test(input)) {
      const query = switchConvMatch[1]!.trim();
      return { name: "switch_antigravity_conversation", args: { query } };
    }

    // FASE 11: Create new conversation in Antigravity ("crea una nueva conversación", "crea una nueva")
    if (/(?:crea(?:r)?\s+(?:una\s+)?nueva\s+conversaci[oó]n|crea(?:r)?\s+(?:un\s+)?nuevo\s+chat|crea\s+una\s+nueva|nueva\s+conversaci[oó]n|nuevo\s+chat)\b/i.test(lower)) {
      if (!/chatgpt|gemini/i.test(input)) {
        return { name: "new_antigravity_conversation", args: {} };
      }
    }

    // FASE 11: Antigravity projects listing ("qué proyectos tengo", "cuáles proyectos hay", "lista mis proyectos")
    if (/(?:qu[eé]\s+proyectos\s+(?:tengo|hay)(?:\s+en\s+(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad))?|lista\s+(?:mis\s+)?proyectos(?:\s+de\s+(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad))?|cu[aá]les\s+proyectos\s+(?:hay|tengo)|proyectos\s+disponibles)/i.test(lower)) {
      return { name: "list_antigravity_projects", args: {} };
    }

    // FASE 11: Open / detect Antigravity (variantes fonéticas de Vosk: anti gravity, ante gravity, a bri, antigravedad)
    const isAntigravityOpen = /(?:abre|abrir|a\s*bri|inicia|ejecuta|detecta|est[aá]\s+abierto|revisa\s+si)\s+(?:a\s+)?(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad)/i.test(lower) || /(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad)\s+(?:est[aá]\s+abierto|abierto)/i.test(lower);
    const antigravityMatch = input.match(/(?:abre|abrir|a\s*bri)\s+(?:el\s+)?(?:proyecto\s+)?([^\s]+)\s+en\s+(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad)|(?:abre|abrir|a\s*bri)\s+(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad)(?:\s+en\s+([^\s]+))?|crea\s+(?:un\s+)?(?:nuevo\s+)?proyecto\s+en\s+(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad)(?:\s+llamado\s+([^\s]+))?/i);
    if (isAntigravityOpen || antigravityMatch) {
      const proj = antigravityMatch ? (antigravityMatch[1] || antigravityMatch[2] || antigravityMatch[3] || ".") : ".";
      const isNew = /crea|nuevo/i.test(input);
      return { name: "open_antigravity_project", args: { projectPath: proj.trim(), isNew } };
    }

    // FASE 11: Antigravity sessions ("qué sesiones tengo", "cuáles sesiones hay", "lista sesiones")
    if (/(?:qu[eé]\s+sesiones\s+(?:hay|tengo)(?:\s+en\s+(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad))?|lista\s+sesiones\s+de\s+(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad)|revisa\s+(?:las\s+)?sesiones\s+de\s+(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad)|cu[aá]les\s+sesiones\s+(?:hay|tengo)\s+en\s+(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad))/i.test(lower)) {
      return { name: "list_antigravity_sessions", args: {} };
    }

    // FASE 11: Antigravity read response
    if (/(?:qu[eé]\s+dice\s+(?:la\s+respuesta\s+de\s+|el\s+chat\s+de\s+)?(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad)|l[eé]eme\s+(?:la\s+respuesta|el\s+chat)\s+de\s+(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad)|revisa\s+la\s+sesi[oó]n\s+(?:que\s+necesitaba\s+)?en\s+(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad)|revisa\s+la\s+sesi[oó]n\s+de\s+(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad)|qu[eé]\s+respondi[oó]\s+(?:anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad))/i.test(lower)) {
      return { name: "read_antigravity_response", args: {} };
    }

    // FASE 11: Open file (e.g. "abre la guía de trabajo docx", "abre la plantilla de equipos", "abre el archivo X", "abre segundo parcial quimica")
    const openFileMatch =
      input.match(/(?:abre|abrir|ejecuta|ejecutar|lanza|lanzar)\s+(?:el\s+archivo\s+|el\s+documento\s+|la\s+plantilla\s+|la\s+gu[ií]a\s+)?([^\s]+\.(?:xlsx?|docx?|pdf|pptx?|txt|csv|json|html|py|js|ts|png|jpg))\b/i) ||
      input.match(/(?:abre|abrir|ejecuta|ejecutar)\s+(?:el\s+archivo|el\s+documento)\s+(.+)/i) ||
      input.match(/(?:abre|abrir|ejecuta|ejecutar)\s+(?:la\s+plantilla|la\s+gu[ií]a)\s+(.+)/i) ||
      input.match(/^(?:ev,?\s*)?(?:abre|abrir|ejecuta|ejecutar)\s+(?:el\s+|la\s+)?([a-zA-Z0-9_\-\.\s]+)$/i);

    if (
      openFileMatch &&
      !/(?:en\s+(?:vscode|visual|code|antigravity|ante\s*gravity|edge|brave|chrome)|carpeta|repositorio|proyecto\s+en)/i.test(input) &&
      !/(?:youtube|spotify|brave|pestaña|chatgpt|gemini|antigravity|ante\s*gravity|antigravedad|explorador)/i.test(input) &&
      !/^(?:(?:oye\s+)?ev[,\s]+)?(?:abre|abrir)\s+(?:mis\s+|las\s+|el\s+|la\s+)?(?:descargas|documentos|escritorio|im[aá]genes|fotos|m[uú]sica|videos)$/i.test(input)
    ) {
      const target = (openFileMatch[1] || "").trim();
      const isSystemApp = /^(?:el\s+)?(?:edge|brave|chrome|navegador|el\s+navegador|pestaña|una\s+pestaña|otra\s+pestaña|youtube|gemini|chatgpt|antigravity|ante\s*gravity|antigravedad|vs\s*code|visual\s*studio(?:\s*code)?|code|notepad|bloc\s+de\s+notas|whatsapp|proyecto|repositorio|git|carpeta|mi\s+carpeta.*)$/i.test(target);
      if (target && !isSystemApp) {
        return { name: "open_file", args: { path: target } };
      }
    }

    // Explicit "busca ...", "investiga ..." (solo si no es búsqueda local de archivos o repositorios)
    if (/^(?:ev[,\s]*)?(busca|buscar|investiga)\b/i.test(input)) {
      if (!/(?:archivo|documento|plantilla|gu[ií]a|carpeta|descarga|escritorio|repositorio|git|kit|quiz[aá]s)/i.test(input)) {
        const query = input.replace(/^(?:ev[,\s]*)?(busca|buscar|investiga)\s*/i, "").trim();
        if (query.length >= 2) return { name: "web_research", args: { query } };
      }
    }
    // URL direct read
    const urlMatch = input.match(/https?:\/\/\S+/);
    if (urlMatch && /(lee|abre|read)\b/i.test(input)) {
      return { name: "read_webpage", args: { url: urlMatch[0] } };
    }
    return null;
  }

  private shouldTriggerWebResearch(input: string): boolean {
    if (/recuerda|olvida|qué recuerdas|qué perfil|get_time|get_user_info/i.test(input)) return false;
    const lowerConv = input.toLowerCase();
    // Evitar que charla casual o pedidos de música/volumen disparen web research
    const isSmallTalk = /^(ev[,\s]*)?(hola|qué tal|cómo te va|bien|mal|gracias|estoy cansado|estoy bien|buenas noches|buenos días)\b/i.test(input) && !/(clima|tiempo|temperatura|pronóstico|pronostico|buscar|investiga|precio|noticias)/i.test(lowerConv);
    if (isSmallTalk) return false;
    if (/(?:reproduce|pon|m[uú]sica|canci[oó]n|volumen|pausa|silencio)/i.test(lowerConv)) return false;
    if (/^puedes\s+ayudarme\s+a\s+buscar/i.test(lowerConv) && /(clima|tiempo)/i.test(lowerConv)) return true;
    
    if (/abre\s+(edge|navegador|youtube|github|google|pestaña|brave|chrome)/i.test(input)) return false;
    if (/entra\s+a\s+https?:\/\//i.test(input)) return false;
    if (/(?:repositorio|git|kit|quiz[aá]s|rama|antigravity|archivo|carpeta|documento|plantilla|gu[ií]a|borra|elimina|copia|commit|pull|vscode|vs\s*code)/i.test(lowerConv)) return false;
    
    const lower = input.toLowerCase();
    if (/(busca|buscar|investiga|busca en internet|busca información|search|lookup)\b/i.test(lower)) return true;
    if (/(precio|cuánto cuesta|noticias|news|horario|schedule|clima|temperatura|pronóstico|pronostico)\b/i.test(lower)) return true;
    if (/(qué es|quién es|quien es|what is|who is|diferencia entre|how to|cómo hacer)\b/i.test(lower) && lower.length > 20) return true;
    return false;
  }

  private getResearchDetail(input: string, profile: import("../users/types.js").UserProfile): { level: "concise" | "detailed" | "auto"; isDetailed: boolean; explicit: boolean } {
    const lower = input.toLowerCase();
    const explicitDetailed = /(detallado|detallada|detallista|explicado|explícame\s+más|a\s+fondo|completo|extenso|largo)/i.test(lower);
    const explicitConcise = /(resumen\s+corto|corto|breve|conciso|resumido|en\s+pocas\s+palabras)/i.test(lower);
    if (explicitDetailed) return { level: "detailed", isDetailed: true, explicit: true };
    if (explicitConcise) return { level: "concise", isDetailed: false, explicit: true };
    // Use user preference
    if (profile.preferences.responseStyle === "detailed") return { level: "detailed", isDetailed: true, explicit: false };
    if (profile.preferences.responseStyle === "concise") return { level: "concise", isDetailed: false, explicit: false };
    return { level: "auto", isDetailed: false, explicit: false };
  }

  private detectBrowserIntent(input: string): { action: string; risk: "READ_ONLY" | "LOW" | "MEDIUM"; url?: string; query?: string } | null {
    const lower = input.toLowerCase();
    // La música (reproducir, pausar, siguiente, aleatorio, recomendados) la resuelve parseMusicIntent (src/core/intents/music.ts).

    // "reinicia Brave" / "conecta Brave": reabre Brave con el modo de control de EV (cierre ordenado, restaura pestañas)
    if (/(?:reinicia|reabre|reconecta|conecta|activa\s+el\s+modo\s+ev\s+en)\s+(?:el\s+)?(?:navegador\s+)?brave\b/i.test(lower)) {
      return { action: "restart_browser", risk: "MEDIUM" };
    }

    // "abre Spotify" → abre la playlist del usuario (sin reproducir)
    if (/^(?:ev[,\s]*)?(?:abre|abrir|entra\s+a|ve\s+a)\s+(?:el\s+)?spotify\b/i.test(input.trim())) {
      return { action: "open_spotify", risk: "LOW" };
    }

    // Ir al inicio de YouTube / Recomendaciones
    if (/(?:ve|ir|volver|regresa(?:r)?)\s+al\s+inicio(?:\s+de\s+youtube)?|recomendaciones|qu[eé]\s+(?:me\s+)?recomiendas/i.test(lower)) {
      return { action: "youtube_home", risk: "LOW" };
    }

    // Normaliza cortesía: "puedes ayudarme a abrir...", "quiero que abras...", "intenta abrir"
    const hasOpenVerb = /(abre|abrir|abrieras|abrieres)\b/i.test(lower) && /(navegador|brave)/i.test(lower);
    const politeOpen = /puedes\s+(ayudarme\s+a\s+)?(abrir|intentar\s+abrir)\s+(?:el\s+)?(?:navegador|brave)/i.test(lower) || /quiero\s+que\s+(abrir|abras)\s+(?:el\s+)?(?:navegador|brave)/i.test(lower);

    // "abre el navegador" / "abre Brave" (Edge y Chrome se abren como aplicaciones normales, sin control de EV)
    if (/abre\s+(el\s+navegador|navegador|brave)/i.test(input) || hasOpenVerb || politeOpen) {
      const searchAfter = input.match(/abre\s+(?:el\s+)?(?:navegador\s+)?(?:brave\s+)?(?:y\s+)?busca\s+(.+)/i) || input.match(/abrir\s+.*y\s+busca\s+(.+)/i);
      if (searchAfter) {
        return { action: "browser_search_and_open", risk: "LOW", query: searchAfter[1]!.trim() };
      }
      return { action: "open_browser", risk: "LOW", url: "brave" };
    }

    // "abre una pestaña" / "abre otra pestaña" / "nueva pestaña"
    if (/abre\s+(una\s+)?pestaña|nueva\s+pestaña|otra\s+pestaña/i.test(input)) {
      const urlMatch = input.match(/https?:\/\/\S+/);
      return { action: "open_tab", risk: "LOW", url: urlMatch?.[0] };
    }

    // "abre youtube" / "muéstrame youtube" / "revisa youtube" -> inspect_youtube (detecta si hay video activo o lee recomendados)
    if (/(?:abre|ir\s+a|entra\s+a|mu[eé]strame|revisa)\s+(?:el\s+)?youtube(?:\.com)?$/i.test(input.trim())) {
      return { action: "inspect_youtube", risk: "LOW" };
    }

    // Gemini con cuentas y variantes fonéticas ("gémini", "géminis", "emmy", "emi", "yemini", "llémini", "jemini")
    const isGeminiQuery = /(?:g[eé]mini[s]?|emmy|emi|y[eé]mini|ll[eé]mini|jemini)\b/i.test(lower);
    if (isGeminiQuery) {
      if (/(?:nuevo\s+chat|crea(?:r)?\s+(?:un\s+)?(?:chat\s+nuevo|nuevo\s+chat))/i.test(lower)) {
        return { action: "gemini_new_chat", risk: "LOW" };
      }
      const searchMatch = lower.match(/(?:busca|encuentra|localiza)\s+(?:la\s+conversaci[oó]n|el\s+chat)?\s*(?:donde\s+hablamos\s+de|sobre)?\s*(.+)/i);
      if (searchMatch && !/(?:abre|ir\s+a|entra\s+a)/i.test(lower)) {
        return { action: "gemini_search", risk: "LOW", query: searchMatch[1]!.trim() };
      }
      const modelMatch = lower.match(/(?:cambia(?:r)?\s+(?:el\s+)?modelo|usa\s+el\s+modelo|activa\s+(?:pensar|thinking|razonamiento))\s*(?:a\s+)?(.+)?/i);
      if (modelMatch) {
        return { action: "gemini_model", risk: "LOW", query: (modelMatch[1] || "flash").trim() };
      }
      if (/(?:abre|ir\s+a|entra\s+a|mu[eé]strame)/i.test(lower)) {
        const isSecondAccount = /(?:segunda\s+cuenta|cuenta\s+2|dos|segunda|\b2\b)/i.test(lower);
        return { action: "open_gemini", risk: "LOW", query: isSecondAccount ? "segunda" : "primera" };
      }
    }

    // ChatGPT con variantes fonéticas ("chatgpt", "cha gpt", "chat g p t", "chay gpt", "chet gpt")
    const isChatGPTQuery = /(?:chat\s*gpt|cha\s*gpt|chat\s*g\s*p\s*t|chay\s*gpt|chet\s*gpt)\b/i.test(lower);
    if (isChatGPTQuery) {
      if (/(?:nuevo\s+chat|crea(?:r)?\s+(?:un\s+)?(?:chat\s+nuevo|nuevo\s+chat))/i.test(lower) || /y\s+crea\s+(?:un\s+)?chat\s+nuevo/i.test(lower)) {
        return { action: "chatgpt_new_chat", risk: "LOW" };
      }
      const searchMatch = input.match(/(?:busca|abre|encuentra)\s+(?:mi\s+|la\s+)?(?:conversaci[oó]n|chat)\s+(?:donde\s+hablamos\s+de|sobre|que\s+hablamos\s+sobre)\s+(.+?)(?:\s+en\s+chat\s*gpt)?$/i);
      if (searchMatch) {
        return { action: "chatgpt_search", risk: "LOW", query: searchMatch[1]!.trim() };
      }
      if (/(?:abre|ir\s+a|entra\s+a|mu[eé]strame)/i.test(lower)) {
        return { action: "open_chatgpt", risk: "LOW" };
      }
    }

    // Thinking / Razonamiento
    if (/(?:desactiva\s+(?:pensar|thinking)|no\s+uses\s+thinking)/i.test(lower)) {
      return { action: "chatgpt_thinking", risk: "LOW", query: "false" };
    }
    if (/(?:\bactiva\s+(?:pensar|thinking)|usa\s+thinking)/i.test(lower)) {
      return { action: "chatgpt_thinking", risk: "LOW", query: "true" };
    }

    // Lectura de conversaciones activas (ChatGPT o Gemini)
    if (/(?:qu[eé]\s+dice\s+esta\s+conversaci[oó]n|de\s+qu[eé]\s+trata\s+esta\s+conversaci[oó]n|dime\s+qu[eé]\s+hemos\s+hablado|res[uú]meme\s+esta\s+conversaci[oó]n)/i.test(lower)) {
      return { action: "read_ai_conversation", risk: "LOW", query: "summary" };
    }
    if (/(?:l[eé]eme\s+el\s+[uú]ltimo\s+mensaje|qu[eé]\s+me\s+dijo|qu[eé]\s+me\s+respondi[oó]|qu[eé]\s+me\s+recomend[oó])/i.test(lower)) {
      return { action: "read_ai_conversation", risk: "LOW", query: "latest" };
    }
    if (/(?:l[eé]emela\s+completa|lee\s+toda\s+la\s+conversaci[oó]n)/i.test(lower)) {
      return { action: "read_ai_conversation", risk: "LOW", query: "full" };
    }

    // Inyección de archivos a ChatGPT / Gemini
    const injectMatch = input.match(/(?:pega|sube|adjunta)\s+(?:el\s+archivo\s+)?([^\s]+\.[a-zA-Z0-9]+)\s+(?:en|a)\s+(chatgpt|gemini)(?:\s+(?:y\s+dile\s+que|con\s+la\s+instrucci[oó]n|pidi[eé]ndole\s+que|para\s+que)\s*(.+))?/i);
    if (injectMatch) {
      const filePath = injectMatch[1]!;
      const targetAI = injectMatch[2]!.toLowerCase();
      const instruction = injectMatch[3]?.trim();
      const isPaste = /pega/i.test(input);
      return {
        action: "inject_file_to_ai",
        risk: "MEDIUM",
        url: filePath,
        query: targetAI,
        mode: isPaste ? "paste" : "attachment",
        instruction,
      } as any;
    }

    // WhatsApp
    if (/(?:abre|ir\s+a|entra\s+a)\s+(?:el\s+)?(?:whatsapp|guatsap|guasap|wasap)\b/i.test(lower)) {
      return { action: "navigate_to_url", risk: "LOW", url: "https://web.whatsapp.com" };
    }

    const siteMatch = input.match(/(?:abre|navega|ir\s+a)\s+(github|google)(?:\.com)?$/i);
    if (siteMatch) {
      const site = siteMatch[1]!.toLowerCase();
      const urls: Record<string, string> = {
        github: "https://github.com",
        google: "https://www.google.com",
      };
      return { action: "navigate_to_url", risk: "LOW", url: urls[site] };
    }

    if (/youtube/i.test(lower) && /(para\s+ver|pon|busca|reproduce)/i.test(lower)) {
      const ytQuery = input.match(/youtube\s*(?:para\s+ver\s*)?(.+)?/i)?.[1]?.trim() || input.replace(/.*(?:pon|busca|reproduce)\s+/i, "").replace(/\s*en\s+youtube.*/i, "").trim();
      if (ytQuery && ytQuery.length > 2 && !/para ver/i.test(ytQuery)) {
        return { action: "play_music", risk: "LOW", query: ytQuery };
      }
      return { action: "navigate_to_url", risk: "LOW", url: "https://www.youtube.com" };
    }

    // "entra a https://..."
    const entraUrl = input.match(/entra\s+a\s+(https?:\/\/\S+)/i);
    if (entraUrl) return { action: "navigate_to_url", risk: "LOW", url: entraUrl[1] };

    // "busca X en Google" via browser (distinct from web_search tool)
    const buscaGoogle = input.match(/busca\s+(.+)\s+en\s+(?:google|brave)/i);
    if (buscaGoogle) return { action: "browser_search", risk: "LOW", query: buscaGoogle[1]!.trim() };

    // "abre https://..."
    const openUrl = input.match(/abre\s+(https?:\/\/\S+)/i);
    if (openUrl) return { action: "navigate_to_url", risk: "LOW", url: openUrl[1] };

    // Generic "navega a URL"
    const navega = input.match(/navega\s+a\s+(https?:\/\/\S+)/i);
    if (navega) return { action: "navigate_to_url", risk: "LOW", url: navega[1] };

    // Cerrar navegador / pestañas de IA (e.g. "cierra gemini", "cierre gemini", "cierra el navegador", "cierra edge")
    if (/(?:cierra|ci[eé]rrate|cerrar|cierre)\s+(?:el\s+navegador|edge|brave|chatgpt|gemini|la\s+pestaña)/i.test(lower) || /^(?:ev,?\s*)?(?:cierra|cierre)\s+(?:a\s+)?(gemini|chatgpt|edge|brave)\b/i.test(lower)) {
      return { action: "close_browser", risk: "LOW", query: lower.includes("gemini") ? "gemini" : lower.includes("chatgpt") ? "chatgpt" : "all" };
    }

    return null;
  }

  private async executeBrowserIntent(intent: { action: string; url?: string; query?: string }, userId: string): Promise<string> {
    if (!this.browser) throw new Error("Browser no disponible");
    const browserName = this.browser.getBrowserName?.() || "Brave";
    const cleanQuery = (intent.query ?? "").replace(/site:youtube\.com/gi, "").trim();

    switch (intent.action) {
      case "open_browser": {
        await this.browser.openEdge(userId);
        return `Listo, ya te abrí ${browserName}.`;
      }
      case "restart_browser": {
        if (!this.browser.restartBrowserInEVMode) return "Esta versión del navegador no admite reinicio automático.";
        this.emit({ type: "activity", text: "Reiniciando Brave en modo EV…", userId });
        await this.browser.restartBrowserInEVMode(userId);
        return "Listo, reabrí Brave en modo EV con tus pestañas. Ya puedo controlar la música, Gemini y ChatGPT.";
      }
      case "open_spotify": {
        const url = this.getPlaylistUrl(userId) ?? "https://open.spotify.com";
        await this.browser.openTab(userId, url);
        return this.getPlaylistUrl(userId) ? "Listo, abrí tu playlist en Spotify. Di «pon mi playlist» para reproducirla." : "Listo, abrí Spotify.";
      }
      case "inspect_youtube": {
        if (!this.browser.isOpen(userId)) await this.browser.openEdge(userId);
        const info = await this.browser.inspectYouTube(userId);
        if (info.state === "playing" || info.state === "paused") {
          const st = info.state === "playing" ? "reproduciéndose" : "en pausa";
          const videoName = info.currentVideoTitle && info.currentVideoTitle !== "Video de YouTube"
            ? `el video "${info.currentVideoTitle}"`
            : "un video";
          return `Tienes YouTube abierto con ${videoName}, y está ${st}. ¿Quieres pausarlo, reanudarlo, o prefieres que vaya al inicio para ver las recomendaciones?`;
        }
        if (info.recommendations && info.recommendations.length > 0) {
          this.lastYouTubeRecommendations.set(userId, info.recommendations);
          const list = info.recommendations
            .slice(0, 3)
            .map((r, i) => `${i + 1}. ${r.isMix ? "el mix " : ""}"${r.title}"`)
            .join(", ");
          return `Listo, te abrí YouTube. En tus recomendados tienes: ${list}. ¿Quieres que reproduzca alguno de estos o buscas otro tema?`;
        }
        return `Listo, ya te abrí YouTube. ¿Qué canción o video te gustaría poner?`;
      }
      case "play_youtube_option": {
        if (!this.browser.isOpen(userId)) await this.browser.openEdge(userId);
        const choice = intent.query ?? "1";
        let targetParam: number | string = choice;
        const stored = this.lastYouTubeRecommendations.get(userId) || [];
        if (choice === "mix") {
          const mixIdx = stored.findIndex((r) => r.isMix);
          targetParam = mixIdx >= 0 ? mixIdx + 1 : 1;
        }
        const info = await this.browser.playYouTubeOption(userId, targetParam);
        return `Reproduciendo "${info.title}" en YouTube.`;
      }
      case "youtube_home": {
        if (!this.browser.isOpen(userId)) await this.browser.openEdge(userId);
        await this.browser.navigate(userId, "https://www.youtube.com");
        const info = await this.browser.inspectYouTube(userId);
        if (info.recommendations && info.recommendations.length > 0) {
          this.lastYouTubeRecommendations.set(userId, info.recommendations);
          const list = info.recommendations
            .slice(0, 3)
            .map((r, i) => `${i + 1}. ${r.isMix ? "el mix " : ""}"${r.title}"`)
            .join(", ");
          return `Regresé al inicio de YouTube. En tus recomendados tienes: ${list}. ¿Quieres que reproduzca alguno de estos?`;
        }
        return `Regresé al inicio de YouTube. ¿Qué deseas ver?`;
      }
      case "play_music": {
        const info = await this.browser.playYouTube(userId, intent.query || "música");
        return `Reproduciendo "${info.title}" en YouTube.`;
      }
      case "pause_music": {
        await this.browser.togglePlayPauseYouTube(userId, false);
        return `Pausé la reproducción en YouTube.`;
      }
      case "resume_music": {
        await this.browser.togglePlayPauseYouTube(userId, true);
        return `Reanudando la reproducción en YouTube.`;
      }
      case "open_tab": {
        await this.browser.openTab(userId, intent.url);
        return intent.url ? `Listo, abrí una nueva pestaña.` : "Listo, pestaña nueva abierta.";
      }
      case "navigate_to_url": {
        if (!this.browser.isOpen(userId)) await this.browser.openEdge(userId);
        const info = await this.browser.navigate(userId, intent.url!);
        if (intent.url?.includes("chatgpt.com") || intent.url?.includes("openai.com")) return "Listo, ya te abrí ChatGPT.";
        if (intent.url?.includes("gemini.google.com")) return "Listo, ya te abrí Gemini.";
        if (intent.url?.includes("music.youtube.com")) return "Listo, abrí YouTube Music.";
        if (info.url.includes("youtube.com")) return "Listo, abrí YouTube.";
        return `Listo, abrí ${info.title || "la página"}.`;
      }
      case "browser_search": {
        if (!this.browser.isOpen(userId)) await this.browser.openEdge(userId);
        const isMusic = /youtube|ojitos lindos|bad bunny|música|musica|canción|cancion/i.test(intent.query || "");
        if (isMusic) {
          const info = await this.browser.playYouTube(userId, intent.query!);
          return `Reproduciendo "${info.title}" en YouTube.`;
        }
        await this.browser.search(userId, intent.query!);
        return `Buscando "${cleanQuery || intent.query}" en ${browserName}...`;
      }
      case "browser_search_and_open": {
        await this.browser.openEdge(userId);
        await this.browser.search(userId, intent.query!);
        return `Buscando "${cleanQuery || intent.query}" en ${browserName}...`;
      }
      case "open_chatgpt": {
        this.setActiveAI(userId, "chatgpt");
        try {
          const adapter = this.browser.getChatGPTAdapter?.();
          if (adapter) {
            await adapter.open(userId);
            const active = await adapter.isSessionActive(userId).catch(() => true);
            if (!active) return "Abrí ChatGPT en Brave, pero no tiene la sesión iniciada. Inicia sesión una vez y quedará guardada.";
          } else {
            await this.browser.navigate(userId, "https://chatgpt.com");
          }
          return "Listo, ya te abrí ChatGPT. ¿Qué quieres que le escriba?";
        } catch (e: any) {
          const friendly = friendlyBrowserError(e);
          if (friendly) return friendly;
          throw e;
        }
      }
      case "open_gemini": {
        this.setActiveAI(userId, "gemini");
        try {
          const adapter = this.browser.getGeminiAdapter?.();
          if (adapter) {
            if (intent.query === "segunda") adapter.setActiveAccount("segunda");
            await adapter.open(userId);
            const check = await adapter.verifyActiveAccount?.(userId).catch(() => ({ matched: true } as { matched: boolean; message?: string }));
            if (check && !check.matched && check.message) return `Abrí Gemini. ${check.message}`;
          } else {
            await this.browser.navigate(userId, "https://gemini.google.com/app");
          }
          return "Listo, ya te abrí Gemini. ¿Qué quieres que le escriba?";
        } catch (e: any) {
          const friendly = friendlyBrowserError(e);
          if (friendly) return friendly;
          throw e;
        }
      }
      case "chatgpt_new_chat": {
        this.setActiveAI(userId, "chatgpt");
        try {
          const adapter = this.browser.getChatGPTAdapter?.();
          if (adapter) await adapter.newChat(userId);
          else await this.browser.navigate(userId, "https://chatgpt.com");
          return "Listo, he creado un nuevo chat en ChatGPT. ¿Qué te gustaría consultar?";
        } catch (e: any) {
          return "He abierto un nuevo chat en ChatGPT.";
        }
      }
      case "gemini_new_chat": {
        this.setActiveAI(userId, "gemini");
        try {
          const adapter = this.browser.getGeminiAdapter?.();
          if (adapter) await adapter.newChat(userId);
          else await this.browser.navigate(userId, "https://gemini.google.com/app");
          return "Listo, he creado un nuevo chat en Gemini. ¿Qué te gustaría consultar?";
        } catch (e: any) {
          return "He abierto un nuevo chat en Gemini.";
        }
      }
      case "chatgpt_search": {
        this.setActiveAI(userId, "chatgpt");
        const query = intent.query || "";
        const adapter = this.browser.getChatGPTAdapter?.();
        if (!adapter) throw new Error("Adaptador de ChatGPT no disponible");
        const results = await adapter.searchConversations(userId, query);
        if (results.length === 0) {
          return `No encontré conversaciones en ChatGPT relacionadas con "${query}".`;
        }
        if (results.length === 1) {
          await adapter.selectConversation(userId, results[0]!.title);
          return `Abrí tu conversación sobre "${results[0]!.title}" en ChatGPT. ¿Quieres que te lea de qué trata o el último mensaje?`;
        }
        const list = results.slice(0, 3).map((r, i) => `${i + 1}. "${r.title}"`).join(", ");
        return `Encontré varias conversaciones sobre eso en ChatGPT: ${list}. ¿Cuál deseas que abra?`;
      }
      case "gemini_search": {
        this.setActiveAI(userId, "gemini");
        const query = intent.query || "";
        const adapter = this.browser.getGeminiAdapter?.();
        if (!adapter) throw new Error("Adaptador de Gemini no disponible");
        const results = await adapter.searchConversations(userId, query);
        if (results.length === 0) {
          return `No encontré conversaciones en Gemini relacionadas con "${query}".`;
        }
        if (results.length === 1) {
          await adapter.selectConversation(userId, results[0]!.title);
          return `Abrí tu conversación sobre "${results[0]!.title}" en Gemini. ¿Quieres que te lea de qué trata o el último mensaje?`;
        }
        const list = results.slice(0, 3).map((r, i) => `${i + 1}. "${r.title}"`).join(", ");
        return `Encontré varias conversaciones en Gemini: ${list}. ¿Cuál deseas que abra?`;
      }
      case "chatgpt_thinking": {
        const enable = intent.query === "true";
        const adapter = this.browser.getChatGPTAdapter?.();
        const ok = await adapter?.setOption?.(userId, "thinking", enable);
        return ok
          ? `Listo, ${enable ? "activé" : "desactivé"} el modo Thinking de razonamiento en ChatGPT.`
          : "El control de Thinking o razonamiento no parece estar disponible en este modelo de ChatGPT.";
      }
      case "gemini_model": {
        const modelName = intent.query || "flash";
        const adapter = this.browser.getGeminiAdapter?.();
        const ok = await adapter?.setOption?.(userId, "model", modelName);
        return ok
          ? `Listo, cambié la configuración del modelo de Gemini a "${modelName}".`
          : `No pude cambiar el modelo a "${modelName}" en la interfaz actual de Gemini.`;
      }
      case "read_ai_conversation": {
        const activeAI = this.getActiveAI(userId);
        try {
          const isChatGPT = activeAI === "chatgpt";
          const adapter = isChatGPT ? this.browser.getChatGPTAdapter?.() : this.browser.getGeminiAdapter?.();
          if (!adapter) throw new Error(`Adaptador de ${isChatGPT ? "ChatGPT" : "Gemini"} no disponible`);

          const res = await adapter.readConversation(userId, {
            maxMessages: intent.query === "latest" ? 1 : (intent.query === "full" ? 8 : 2),
            summaryOnly: intent.query === "summary",
          });

          if (res.summary) return res.summary;
          if (res.messages.length === 0) return "La conversación activa no tiene mensajes legibles.";

          const lastMsg = res.messages[res.messages.length - 1]!;
          const cleanText = lastMsg.text.replace(/<[^>]*>?/gm, "").slice(0, intent.query === "full" ? 500 : 220).trim();
          const author = lastMsg.role === "assistant" ? (isChatGPT ? "ChatGPT" : "Gemini") : "ti";
          return `El último mensaje de ${author} dice: "${cleanText}". ¿Quieres que te la lea completa o necesitas buscar algo específico?`;
        } catch (e: any) {
          if (e.message?.includes("UI_CALIBRATION_REQUIRED")) {
            return `Parece que la interfaz cambió y necesito una calibración para leer esa conversación.`;
          }
          throw e;
        }
      }
      case "inject_file_to_ai": {
        const targetAI = intent.query === "gemini" ? "gemini" : "chatgpt";
        this.setActiveAI(userId, targetAI);
        const adapter = targetAI === "chatgpt" ? this.browser.getChatGPTAdapter?.() : this.browser.getGeminiAdapter?.();
        if (!adapter || !adapter.injectFile) throw new Error(`Adaptador de ${targetAI} no soporta inyección de archivos`);
        const filePath = intent.url || "";
        const instruction = (intent as any).instruction;
        const mode = (intent as any).mode || "attachment";
        const res = await adapter.injectFile(userId, filePath, { mode, instruction });
        const modeText = res.modeUsed === "attachment" ? "adjunté" : "pegué";
        return `Listo, ${modeText} el archivo "${res.fileName}" en ${targetAI === "chatgpt" ? "ChatGPT" : "Gemini"}.`;
      }
      case "close_browser": {
        // En modo personal no se cierra tu Brave (podrías perder trabajo): EV solo se desconecta.
        await this.browser.closeEdge(userId).catch(() => {});
        return "Listo, me desconecté del navegador. Tus pestañas siguen abiertas.";
      }
      default:
        throw new Error(`Acción de navegador no soportada: ${intent.action}`);
    }
  }

  /** Confirmación explícita para acciones de riesgo (borrar, enviar): frase corta, afirmativa y sin dudas. */
  private isStrictConfirmation(text: string): boolean {
    const t = text.trim().toLowerCase().replace(/[.!¡¿?]+/g, "").replace(/^(?:oye\s+)?(?:ev|ivi)[,\s]+/, "").trim();
    if (!t || t.split(/\s+/).length > 5) return false;
    if (/\b(?:no|espera|pero|cancela|todav[ií]a|despu[eé]s)\b/.test(t)) return false;
    return /^(?:s[ií](?:[,\s]+(?:por\s+favor|claro|confirm[ao]|conf[ií]rmalo|hazlo|adelante|dale|procede|env[ií][aáeé]lo|m[aá]nd[aáeé]lo|elim[ií]nalo|b[oó]rralo))?|confirm[ao]|confirmado|conf[ií]rmalo|adelante|hazlo|procede|dale|claro(?:\s+que\s+s[ií])?|por\s+supuesto|env[ií][aáeé]lo|m[aá]nd[aáeé]lo|elim[ií]nalo|b[oó]rralo|ok(?:ay)?)$/i.test(t);
  }

  /** "Sí" corto para abrir el archivo recién encontrado (no confunde "dale play" ni frases largas). */
  private isShortYes(text: string): boolean {
    const t = text.trim().toLowerCase().replace(/[.!¡¿?,]+/g, "").replace(/^(?:oye\s+)?(?:ev|ivi)\s+/, "").trim();
    return /^(?:s[ií](?:\s+por\s+favor)?|dale|ok|claro|s[ií]\s+[aá]brelo|[aá]brelo(?:\s+por\s+favor)?|[aá]brela|adelante)$/.test(t);
  }

  private getPlaylistUrl(userId: string): string | null {
    const playlists = this.config.music?.playlists ?? {};
    return playlists[userId] ?? null;
  }

  private emitNowPlaying(userId: string, platform: "spotify" | "youtube", np: { title: string; artist?: string; isPlaying: boolean; shuffle?: SpotifyNowPlaying["shuffle"] }): void {
    this.lastMusicPlatform.set(userId, platform);
    const shuffle = np.shuffle === "smart" ? "on" : (np.shuffle ?? null);
    this.emit({ type: "nowPlaying", platform, title: np.title, artist: np.artist, isPlaying: np.isPlaying, shuffle, userId });
  }

  /** Plataforma que está sonando (o la última usada). Nunca abre pestañas. */
  private async activeMusicPlatform(userId: string): Promise<{ platform: "spotify" | "youtube" | null; spotify: SpotifyNowPlaying | null; youtube: { isPlaying: boolean; title: string } | null }> {
    const spotify = (await this.browser?.getSpotify?.().nowPlaying(userId).catch(() => null)) ?? null;
    const youtube = (await this.browser?.getYouTubeState?.(userId).catch(() => null)) ?? null;
    const last = this.lastMusicPlatform.get(userId) ?? null;
    let platform: "spotify" | "youtube" | null;
    if (spotify?.isPlaying) platform = "spotify";
    else if (youtube?.isPlaying) platform = "youtube";
    else if (last === "spotify" && spotify) platform = "spotify";
    else if (last === "youtube" && youtube) platform = "youtube";
    else platform = spotify ? "spotify" : youtube ? "youtube" : null;
    return { platform, spotify, youtube };
  }

  private describeTrack(np: { title: string; artist?: string }): string {
    if (!np.title) return "";
    return np.artist ? `"${np.title}" de ${np.artist}` : `"${np.title}"`;
  }

  private async playOnYouTube(userId: string, query: string, prefix = ""): Promise<string> {
    if (!this.browser) return "No tengo acceso al navegador.";
    this.emit({ type: "activity", text: `Buscando "${query}" en YouTube…`, userId });
    const info = await this.browser.playYouTube(userId, query);
    this.emitNowPlaying(userId, "youtube", { title: info.title, isPlaying: true });
    return `${prefix}Reproduciendo "${info.title}" en YouTube.`;
  }

  /** Ejecuta una intención de música (Spotify web + YouTube) y devuelve el texto de respuesta. */
  private async handleMusicIntent(intent: MusicIntent, userId: string, profile: UserProfile): Promise<string> {
    if (!this.browser) return "No tengo acceso al navegador para la música.";
    const spotify = this.browser.getSpotify?.();
    const defaultPlatform = this.config.music?.defaultPlatform ?? "spotify";
    try {
      switch (intent.kind) {
        case "play_playlist": {
          const url = this.getPlaylistUrl(userId);
          if (!url || !spotify) {
            return `${profile.displayName}, aún no tienes una playlist de Spotify configurada. Agrégala en config/default.json (music.playlists.${userId}).`;
          }
          const mode = intent.mode === "default" ? (this.config.music?.defaultPlaylistMode ?? "shuffle") : intent.mode;
          this.emit({ type: "activity", text: "Abriendo tu playlist en Spotify…", userId });
          const np = await spotify.playPlaylist(userId, url, mode);
          this.emitNowPlaying(userId, "spotify", np);
          const shuffleOn = np.shuffle === "on" || np.shuffle === "smart";
          const modeConfirmed = mode === "default" || (mode === "shuffle" ? shuffleOn : np.shuffle === "off");
          const modeText = !modeConfirmed ? "" : mode === "shuffle" ? " en aleatorio" : mode === "linear" ? " en orden" : "";
          const track = this.describeTrack(np);
          const warn = modeConfirmed ? "" : ` No pude confirmar el modo ${mode === "shuffle" ? "aleatorio" : "en orden"}; revisa el botón de aleatorio en Spotify.`;
          return `Listo, puse tu playlist${modeText}.${track ? ` Suena ${track}.` : ""}${warn}`;
        }
        case "play_query": {
          const platform = intent.platform === "default" ? defaultPlatform : intent.platform;
          if (platform === "spotify" && spotify) {
            this.emit({ type: "activity", text: `Buscando "${intent.query}" en Spotify…`, userId });
            const res = await spotify.playSearch(userId, intent.query);
            if (res) {
              this.emitNowPlaying(userId, "spotify", res);
              return `Reproduciendo ${this.describeTrack(res) || `"${res.matched}"`} en Spotify.`;
            }
            return this.playOnYouTube(userId, intent.query, "No la encontré en Spotify, así que la puse en YouTube. ");
          }
          return this.playOnYouTube(userId, intent.query);
        }
        case "youtube_option": {
          let target: number | string = intent.option;
          if (intent.option === "mix") {
            const stored = this.lastYouTubeRecommendations.get(userId) || [];
            const mixIdx = stored.findIndex((r) => r.isMix);
            target = mixIdx >= 0 ? mixIdx + 1 : 1;
          }
          const info = await this.browser.playYouTubeOption(userId, target);
          this.emitNowPlaying(userId, "youtube", { title: info.title, isPlaying: true });
          return `Reproduciendo "${info.title}" en YouTube.`;
        }
        case "pause":
        case "resume": {
          const play = intent.kind === "resume";
          const { platform } = await this.activeMusicPlatform(userId);
          if (platform === "spotify" && spotify) {
            const np = await spotify.togglePlay(userId, play);
            if (np) this.emitNowPlaying(userId, "spotify", np);
            return play ? "Reanudando la música en Spotify." : "Pausé la música en Spotify.";
          }
          if (platform === "youtube") {
            await this.browser.togglePlayPauseYouTube(userId, play);
            const yt = await this.browser.getYouTubeState?.(userId).catch(() => null);
            if (yt) this.emitNowPlaying(userId, "youtube", { title: yt.title, isPlaying: play });
            return play ? "Reanudando la reproducción en YouTube." : "Pausé la reproducción en YouTube.";
          }
          return play ? "No tengo nada pausado. Di «pon mi playlist» o pídeme una canción." : "No hay música sonando ahora.";
        }
        case "next":
        case "previous": {
          const { platform } = await this.activeMusicPlatform(userId);
          if (platform === "spotify" && spotify) {
            const np = await spotify.skip(userId, intent.kind);
            if (np) this.emitNowPlaying(userId, "spotify", np);
            const track = np ? this.describeTrack(np) : "";
            return intent.kind === "next" ? `Siguiente canción${track ? `: ${track}` : ""}.` : `Canción anterior${track ? `: ${track}` : ""}.`;
          }
          if (platform === "youtube" && this.browser.skipYouTube) {
            const info = await this.browser.skipYouTube(userId, intent.kind);
            if (info) {
              this.emitNowPlaying(userId, "youtube", { title: info.title, isPlaying: true });
              return `${intent.kind === "next" ? "Siguiente" : "Anterior"} en YouTube: "${info.title}".`;
            }
          }
          return "No hay música sonando ahora.";
        }
        case "shuffle": {
          if (!spotify) return "El aleatorio solo lo controlo en Spotify.";
          const np = await spotify.setShuffle(userId, intent.on);
          if (!np) return "No pude cambiar el aleatorio: abre tu playlist en Spotify o di «pon mi playlist en aleatorio».";
          this.emitNowPlaying(userId, "spotify", np);
          const isOn = np.shuffle === "on" || np.shuffle === "smart";
          if (np.shuffle === null || isOn !== intent.on) return "Intenté cambiar el aleatorio, pero no pude confirmarlo en Spotify.";
          return intent.on ? "Listo, activé el modo aleatorio." : "Listo, quité el aleatorio; sigue en orden.";
        }
        case "now_playing": {
          const { platform, spotify: sp, youtube: yt } = await this.activeMusicPlatform(userId);
          if (platform === "spotify" && sp?.title) return `${sp.isPlaying ? "Está sonando" : "Está en pausa"} ${this.describeTrack(sp)} en Spotify.`;
          if (platform === "youtube" && yt) return `En YouTube ${yt.isPlaying ? "suena" : "está en pausa"} "${yt.title}".`;
          return "No hay música sonando ahora.";
        }
      }
    } catch (e) {
      const friendly = friendlyBrowserError(e);
      this.logger.warn("Music intent failed", { kind: intent.kind, error: ((e as Error).message ?? "").slice(0, 160) });
      return friendly ?? "No pude controlar la música en este momento.";
    }
    return "No entendí qué hacer con la música.";
  }

  private isConfirmation(text: string): boolean {
    const t = text.trim().toLowerCase();
    return (
      t === "sí" ||
      t === "si" ||
      t.startsWith("sí ") ||
      t.startsWith("si ") ||
      t.startsWith("sí,") ||
      t.startsWith("si,") ||
      /^(?:ev,?\s*)?(?:confirmo|env[ií][aáeé]lo|m[aá]nd[aáeé]lo|adelante|ok|vale|procede|dale|claro|hazlo|[aá]brelo|[aá]brela|abrir|correcto|por\s+supuesto)\b/i.test(t)
    );
  }

  private isRejection(text: string): boolean {
    const t = text.trim().toLowerCase();
    return t === "no" || t.startsWith("no ") || t.startsWith("no,") || /^(cancela|cancelar|detente)\b/i.test(t);
  }

  private isCancelIntent(text: string): boolean {
    const t = text.trim().toLowerCase();
    return /^(ev,?\s*)?(cancela|cancel|detente|para|silencio).*tarea/i.test(t) || /^(ev,?\s*)?(cancela|cancel|detente|para)\b/i.test(t);
  }

  private buildConfirmationMessage(toolName: string, args: Record<string, unknown>): string {
    if (toolName === "delete_file") {
      const target = (args as { path?: string }).path ?? "este archivo";
      return `¿Estás seguro de que deseas eliminar permanentemente el archivo ${target}? Responde sí para confirmar o no para cancelar.`;
    }
    if (toolName === "send_message") {
      const draftId = (args as { draftId?: string }).draftId ?? "";
      return `Voy a enviar el mensaje (draft ${draftId}). ¿Lo envío?`;
    }
    if (toolName === "open_antigravity_project" || toolName === "switch_antigravity_project") {
      const p = (args as { projectPath?: string; projectName?: string }).projectName || (args as { projectPath?: string }).projectPath || "el proyecto";
      return `¿Deseas que abra el proyecto ${path.basename(p)} en Antigravity?`;
    }
    if (toolName === "fill_form" || toolName === "click") {
      return `Voy a ejecutar "${toolName}". ¿Confirmas?`;
    }
    return `¿Confirmas que deseas ejecutar "${toolName}"?`;
  }

  private formatToolSuccess(toolName: string, data: unknown): string {
    if (toolName === "send_prompt") {
      const d = data as { target?: string };
      const targetName = d?.target === "chatgpt" ? "ChatGPT" : "Gemini";
      return `Listo, he enviado el prompt a ${targetName}.`;
    }
    if (toolName === "open_file") {
      const p = (data as { path?: string })?.path ?? "el archivo";
      return `Listo, he abierto "${path.basename(p)}" con la aplicación por defecto.`;
    }
    if (toolName === "list_antigravity_projects") {
      const d = data as { summary?: string };
      return d?.summary || "Proyectos listados.";
    }
    if (toolName === "list_antigravity_sessions") {
      const d = data as { summary?: string };
      return d?.summary || "Sesiones listadas.";
    }
    if (toolName === "open_antigravity_project") {
      const d = data as { projectName?: string; speechSummary?: string };
      return d?.speechSummary || `He abierto el proyecto ${d?.projectName || "en Antigravity"}.`;
    }
    if (toolName === "switch_antigravity_project" || toolName === "switch_antigravity_conversation") {
      const d = data as { speechSummary?: string };
      return d?.speechSummary || `Operación completada en Antigravity.`;
    }
    if (toolName === "send_message") return `Mensaje enviado.`;
    if (toolName === "delete_file") {
      const p = (data as { path?: string })?.path ?? "el archivo";
      return `He eliminado permanentemente el archivo ${p}.`;
    }
    return `Operación "${toolName}" completada con éxito.`;
  }

  // For testing: expose browser intent detection
  detectBrowserIntentPublic(input: string) {
    return this.detectBrowserIntent(input);
  }

  private detectSystemIntent(input: string): { action: string; risk: "READ_ONLY" | "LOW" | "MEDIUM"; args: unknown } | null {
    // launch_application: "EV, abre Visual Studio Code" / "abre notepad"
    const launchMatch = input.match(/abre\s+(visual\s+studio\s+code|vs\s*code|code|notepad|bloc\s+de\s+notas|edge|chrome|explorer)/i);
    if (launchMatch) {
      const raw = launchMatch[1]!.toLowerCase().replace(/\s+/g, " ").trim();
      const map: Record<string, string> = {
        "visual studio code": "code",
        "vs code": "code",
        code: "code",
        notepad: "notepad",
        "bloc de notas": "notepad",
        edge: "msedge",
        chrome: "chrome",
        explorer: "explorer",
      };
      const appName = map[raw] ?? raw;
      return { action: "launch_application", risk: "MEDIUM", args: { appName } };
    }

    // set_volume: "baja el volumen al 30%" / "puede bajar el volumen a un treinta por ciento" / "sube el volumen al 80%"
    const SPANISH_NUMS: Record<string, number> = {
      cero: 0, diez: 10, quince: 15, veinte: 20, veinticinco: 25, treinta: 30,
      cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90, cien: 100,
    };
    const volMatch =
      input.match(/(?:(?:puedes?|podr[ií]as?)\s+)?(?:baja(?:r)?|sub(?:ir|e)|pon(?:er)?|ajusta(?:r)?|regular)\s*(?:el\s+)?volumen\s*(?:a(?:l)?\s+)?(?:un\s+)?(\d{1,3}|cero|diez|quince|veinte|veinticinco|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien)(?:\s*(?:por\s+ciento|%))?/i) ||
      input.match(/volumen\s*(?:a(?:l)?\s+)?(?:un\s+)?(\d{1,3}|cero|diez|quince|veinte|veinticinco|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien)(?:\s*(?:por\s+ciento|%))?/i);

    if (volMatch) {
      const raw = volMatch[1]!.toLowerCase();
      let level = SPANISH_NUMS[raw];
      if (level === undefined) {
        level = parseInt(raw, 10);
      }
      if (!isNaN(level)) {
        level = Math.max(0, Math.min(100, level));
        return { action: "set_volume", risk: "LOW", args: { level } };
      }
    }
    if (/silencia|mutea/i.test(input) && /volumen/i.test(input)) {
      return { action: "set_volume", risk: "LOW", args: { level: 0 } };
    }

    // create_file: "crea un archivo llamado notas.txt" / "crea archivo notas.txt"
    const createFileMatch = input.match(/crea\s+(?:un\s+)?archivo\s+(?:llamado\s+)?([^\s]+\.?\w*)/i);
    if (createFileMatch) {
      const name = createFileMatch[1]!.trim().replace(/[.,;]+$/, "");
      // Place under project data dir for safety (allowlist)
      return { action: "create_file", risk: "MEDIUM", args: { path: `./data/${name}`, content: "" } };
    }

    // open_folder: "abre mi carpeta de proyectos" / "abre la carpeta ..."
    if (/(?:abre|abrir|mu[eé]strame|ve\s+a)\s+(?:mi\s+|la\s+|las\s+|mis\s+)?carpeta/i.test(input) &&
        !/donde\s+est[aá]|de\s+ese\s+archivo|del\s+archivo/i.test(input)) {
      const folder = input
        .replace(/^.*?carpeta\s+(?:de\s+(?:mis\s+|la\s+|el\s+)?|del\s+)?/i, "")
        .replace(/[?.!]+$/, "")
        .trim();
      return { action: "open_user_folder", risk: "LOW", args: { folder: folder || "proyecto" } };
    }
    // "abre descargas" / "abre mis documentos" / "abre el escritorio"
    const quickFolder = input.match(/^(?:(?:oye\s+)?ev[,\s]+)?(?:abre|abrir|mu[eé]strame)\s+(?:mis\s+|las\s+|el\s+|la\s+)?(descargas|documentos|escritorio|im[aá]genes|fotos|m[uú]sica|videos)$/i);
    if (quickFolder) {
      return { action: "open_user_folder", risk: "LOW", args: { folder: quickFolder[1]! } };
    }

    // run_approved_script: "ejecuta el script hello"
    const scriptMatch = input.match(/ejecuta\s+(?:el\s+)?script\s+(\w[\w-]*)/i) || input.match(/corre\s+el\s+script\s+(\w[\w-]*)/i);
    if (scriptMatch) {
      return { action: "run_approved_script", risk: "MEDIUM", args: { scriptId: scriptMatch[1]! } };
    }

    // search_files / read_file via "lista archivos" / "lee el archivo"
    if (/lista\s+archivos|search_files/i.test(input)) {
      const dirMatch = input.match(/(?:en\s+)?([.\/\\][^\s]*)|\bdata\b/i);
      const dir = dirMatch ? (dirMatch[1] ?? "./data") : "./data";
      return { action: "search_files", risk: "READ_ONLY", args: { dir } };
    }

    return null;
  }

  private detectTrayIntent(input: string): "pause_listening" | "resume_listening" | null {
    if (/pausa\s+escucha|pausar\s+escucha|mutea\s+micro/i.test(input)) return "pause_listening";
    if (/reanuda\s+escucha|reanudar\s+escucha|activa\s+escucha/i.test(input)) return "resume_listening";
    return null;
  }
}
