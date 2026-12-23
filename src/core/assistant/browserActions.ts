import type { Logger } from "../../logging/index.js";
import type { ConversationItem } from "../../tools/browser/adapters/base.js";
import type { BrowserAutomationService, YouTubeStatusInfo } from "../../tools/browser/types.js";
import type { BrowserIntent } from "../intents/browser.js";
import { truncate } from "../text.js";
import { browserFailureMessage } from "./errors.js";
import { chosenIndex, type FoundFiles } from "./foundFiles.js";
import type { Action } from "./gate.js";
import type { MusicController } from "./music.js";
import type { PromptDrafting, WebAI } from "./promptDrafting.js";
import type { AssistantEvent, Reply, Turn } from "./types.js";
import { wrapUntrusted } from "./untrusted.js";

export interface BrowserActionsDeps {
  browser: BrowserAutomationService;
  music: MusicController;
  drafting: PromptDrafting;
  foundFiles: FoundFiles;
  logger: Logger;
  emit: (event: AssistantEvent) => void;
}

const CHOICES_TTL_MS = 3 * 60_000;
const label = (ai: WebAI): string => (ai === "gemini" ? "Gemini" : "ChatGPT");

/** Actions in the browser that have no tool of their own: the web AIs, YouTube and the tabs. */
export class BrowserActions {
  /** Conversations read to each user, for "abre la segunda". */
  private readonly choices = new Map<string, { ai: WebAI; titles: string[]; at: number }>();

  constructor(private readonly deps: BrowserActionsDeps) {}

  /** "La segunda", after EV listed several conversations. */
  chosenConversation(userId: string, input: string): BrowserIntent | null {
    const list = this.choices.get(userId);
    const index = chosenIndex(input);
    const title = list && Date.now() - list.at < CHOICES_TTL_MS && index !== null ? list.titles[index] : undefined;
    // Files found after that list are what the user means now
    if (!title || this.deps.foundFiles.list(userId).length > 0) return null;
    return { action: "open_ai_conversation", risk: "LOW", title, query: list!.ai };
  }

  toAction(intent: BrowserIntent): Action {
    return {
      name: intent.action,
      args: intent,
      risk: intent.risk,
      question: questionFor(intent, this.deps.browser.getBrowserName?.() || "Brave"),
      run: async (turn) => {
        try {
          return { ...(await this.run(intent, turn)), usedTool: intent.action };
        } catch (e) {
          this.deps.logger.warn("Browser action failed", { action: intent.action, userId: turn.userId, error: ((e as Error).message ?? "").slice(0, 160) });
          return { text: browserFailureMessage(e) };
        }
      },
    };
  }

  private async run(intent: BrowserIntent, turn: Turn): Promise<Reply> {
    const { browser, music, emit, drafting } = this.deps;
    const { userId } = turn;
    const name = browser.getBrowserName?.() || "Brave";
    const query = intent.query ?? "";

    switch (intent.action) {
      case "open_browser":
        await browser.openEdge(userId);
        return { text: `Listo, ya te abrí ${name}.` };
      case "restart_browser":
        if (!browser.restartBrowserInEVMode) return { text: "No puedo reiniciar este navegador. Ciérralo y vuelve a abrirlo." };
        emit({ type: "activity", text: "Reiniciando Brave en modo EV…", userId });
        await browser.restartBrowserInEVMode(userId);
        return { text: "Listo, reabrí Brave en modo EV con tus pestañas. Ya puedo controlar la música, Gemini y ChatGPT." };
      case "close_browser":
        // The user's own browser stays open: closing it could lose their work
        await browser.closeEdge(userId);
        return { text: "Listo, me desconecté del navegador. Tus pestañas siguen abiertas." };
      case "open_tab":
        if (query) {
          await browser.search(userId, query); // opens its own tab
          return { text: `Abrí una pestaña con la búsqueda de "${query}".` };
        }
        await browser.openTab(userId, intent.url);
        return { text: intent.url ? "Listo, abrí una nueva pestaña con esa página." : "Listo, pestaña nueva abierta." };
      case "close_tab":
        await browser.closeTab(userId);
        return { text: "Listo, cerré la pestaña." };
      case "go_back":
        await browser.goBack(userId);
        return { text: "Listo, volví a la página anterior." };
      case "reload":
        await browser.reload(userId);
        return { text: "Listo, recargué la página." };
      case "navigate_to_url": {
        const page = await browser.navigate(userId, intent.url!);
        return { text: `Listo, abrí ${intent.title ?? (page.title ? `"${truncate(page.title, 80)}"` : "la página")}.` };
      }
      case "browser_search":
      case "browser_search_and_open":
        await browser.search(userId, query);
        return { text: `Abrí la búsqueda de "${query}" en ${name}.` };
      case "open_spotify": {
        const playlist = music.playlistUrl(userId);
        await browser.openTab(userId, playlist ?? "https://open.spotify.com");
        return { text: playlist ? "Listo, abrí tu playlist en Spotify. Di «pon mi playlist» para reproducirla." : "Listo, abrí Spotify." };
      }
      case "youtube_home":
        await browser.navigate(userId, "https://www.youtube.com");
        return this.describeYouTube(await browser.inspectYouTube(userId), turn, "Estoy en el inicio de YouTube.");
      case "inspect_youtube":
        return this.describeYouTube(await browser.inspectYouTube(userId), turn, "Listo, te abrí YouTube.");
      case "play_music": {
        const video = await browser.playYouTube(userId, query);
        emit({ type: "nowPlaying", platform: "youtube", title: video.title, isPlaying: true, userId });
        return { text: `Reproduciendo "${video.title}" en YouTube.` };
      }

      case "open_chatgpt":
      case "open_gemini":
        return this.openAI(intent.action === "open_gemini" ? "gemini" : "chatgpt", query, userId);
      case "chatgpt_new_chat":
      case "gemini_new_chat": {
        const ai = intent.action === "gemini_new_chat" ? "gemini" : "chatgpt";
        await this.adapter(ai, userId).newChat(userId);
        return { text: `Listo, abrí un chat nuevo en ${label(ai)}. ¿Qué quieres que le escriba?` };
      }
      case "chatgpt_search":
      case "gemini_search":
        return this.findConversation(intent.action === "gemini_search" ? "gemini" : "chatgpt", query, turn);
      case "open_ai_conversation":
        return this.openConversation(query === "gemini" ? "gemini" : "chatgpt", intent.title ?? "", userId);
      case "chatgpt_thinking": {
        const on = query === "true";
        const changed = await this.adapter("chatgpt", userId).setOption?.(userId, "thinking", on);
        return { text: changed ? `Listo, ${on ? "activé" : "desactivé"} el modo de razonamiento en ChatGPT.` : "No encontré el control de razonamiento en el modelo de ChatGPT que tienes abierto." };
      }
      case "gemini_model": {
        const changed = await this.adapter("gemini", userId).setOption?.(userId, "model", query);
        return { text: changed ? `Listo, cambié el modelo de Gemini a "${query}".` : `No pude cambiar el modelo de Gemini a "${query}".` };
      }
      case "read_ai_conversation":
        return this.readConversation(intent.url === "gemini" || intent.url === "chatgpt" ? intent.url : drafting.getActiveAI(userId), query, turn);
      default:
        return { text: "Eso todavía no lo puedo hacer en el navegador." };
    }
  }

  private adapter(ai: WebAI, userId: string) {
    const adapter = ai === "gemini" ? this.deps.browser.getGeminiAdapter?.() : this.deps.browser.getChatGPTAdapter?.();
    if (!adapter) throw new Error("BROWSER_NOT_AVAILABLE: the browser has no adapter for this AI");
    this.deps.drafting.setActiveAI(userId, ai);
    return adapter;
  }

  private async openAI(ai: WebAI, account: string, userId: string): Promise<Reply> {
    const adapter = this.adapter(ai, userId);
    const gemini = ai === "gemini" ? this.deps.browser.getGeminiAdapter!() : null;
    if (gemini && account === "segunda") gemini.setActiveAccount("segunda");
    await adapter.open(userId);
    if (!(await adapter.isSessionActive(userId).catch(() => true))) {
      return { text: `Abrí ${label(ai)}, pero no tiene la sesión iniciada. Inicia sesión una vez y quedará guardada.` };
    }
    const check = await gemini?.verifyActiveAccount(userId).catch(() => null);
    if (check && !check.matched && check.message) return { text: `Abrí Gemini. ${check.message}` };
    return { text: `Listo, ya te abrí ${label(ai)}. ¿Qué quieres que le escriba?` };
  }

  private async findConversation(ai: WebAI, query: string, turn: Turn): Promise<Reply> {
    const found: ConversationItem[] = await this.adapter(ai, turn.userId).searchConversations(turn.userId, query);
    if (found.length === 0) return { text: `No encontré conversaciones en ${label(ai)} sobre "${query}".` };
    if (found.length === 1) return this.openConversation(ai, found[0]!.title, turn.userId);
    const titles = found.slice(0, 3).map((c) => c.title);
    this.choices.set(turn.userId, { ai, titles, at: Date.now() });
    this.deps.foundFiles.clear(turn.userId);
    const list = numbered(titles);
    this.trace(turn, "ai_conversations", list);
    return { text: `Encontré varias conversaciones sobre eso en ${label(ai)}: ${list}. ¿Cuál abro?` };
  }

  private async openConversation(ai: WebAI, title: string, userId: string): Promise<Reply> {
    const opened = await this.adapter(ai, userId).selectConversation(userId, title);
    return { text: opened ? `Abrí tu conversación "${title}" en ${label(ai)}. ¿Te leo el último mensaje?` : `Encontré la conversación "${title}" en ${label(ai)}, pero no pude abrirla.` };
  }

  private async readConversation(ai: WebAI, amount: string, turn: Turn): Promise<Reply> {
    const full = amount === "full";
    const read = await this.adapter(ai, turn.userId).readConversation(turn.userId, {
      maxMessages: amount === "latest" ? 1 : full ? 8 : 2,
      summaryOnly: amount === "summary",
    });
    const last = read.messages.at(-1);
    if (!read.summary && !last) return { text: `No veo mensajes en la conversación abierta de ${label(ai)}.` };
    const content = read.summary || truncate(last!.text.replace(/\s+/g, " ").trim(), full ? 1500 : 300);
    this.trace(turn, "ai_conversation", content);
    if (read.summary) return { text: read.summary, external: true };
    const author = last!.role === "assistant" ? label(ai) : "ti";
    return { text: `El último mensaje es de ${author} y dice: "${content}".${full ? "" : " ¿Te la leo completa?"}`, external: true };
  }

  private describeYouTube(status: YouTubeStatusInfo, turn: Turn, intro: string): Reply {
    if (status.state === "playing" || status.state === "paused") {
      const title = status.currentVideoTitle && status.currentVideoTitle !== "Video de YouTube" ? `el video "${status.currentVideoTitle}"` : "un video";
      return { text: `Tienes YouTube abierto con ${title}, ${status.state === "playing" ? "reproduciéndose" : "en pausa"}. ¿Quieres ${status.state === "playing" ? "pausarlo" : "reanudarlo"} o voy al inicio?` };
    }
    if (status.recommendations.length === 0) return { text: `${intro} ¿Qué canción o video te pongo?` };
    this.deps.music.rememberRecommendations(turn.userId, status.recommendations);
    this.deps.foundFiles.clear(turn.userId);
    this.choices.delete(turn.userId);
    const list = numbered(status.recommendations.slice(0, 3).map((r) => r.title));
    this.trace(turn, "youtube", list);
    return { text: `${intro} En tus recomendados tienes: ${list}. ¿Pongo alguno o buscas otra cosa?`, external: true };
  }

  /** Text written by others that EV is about to read aloud: the model must see it as data (§53). */
  private trace(turn: Turn, source: string, content: string): void {
    turn.tools.push({ name: source, args: {}, output: wrapUntrusted(source, content), untrusted: true });
  }
}

function numbered(titles: string[]): string {
  return titles.map((t, i) => `${i + 1}. "${truncate(t, 80)}"`).join(", ");
}

function questionFor(intent: BrowserIntent, browserName: string): string {
  switch (intent.action) {
    case "open_browser": return `Voy a abrir ${browserName}. ¿Lo abro?`;
    case "restart_browser": return "Voy a cerrar Brave y reabrirlo con tus pestañas para poder controlarlo. Lo que no hayas guardado en una página se puede perder. ¿Lo reinicio?";
    case "close_browser": return "Voy a desconectarme del navegador. ¿Me desconecto?";
    case "close_tab": return "Voy a cerrar la pestaña actual. ¿La cierro?";
    case "open_tab": return intent.query ? `Voy a buscar "${intent.query}" en una pestaña nueva. ¿La abro?` : "Voy a abrir una pestaña nueva. ¿La abro?";
    case "navigate_to_url": return `Voy a abrir ${intent.title ?? intent.url}. ¿Lo abro?`;
    case "browser_search":
    case "browser_search_and_open": return `Voy a buscar "${intent.query}" en ${browserName}. ¿Lo busco?`;
    case "play_music": return `Voy a poner "${intent.query}" en YouTube. ¿Lo pongo?`;
    case "open_spotify": return "Voy a abrir Spotify. ¿Lo abro?";
    case "inspect_youtube":
    case "youtube_home": return "Voy a abrir YouTube. ¿Lo abro?";
    case "open_chatgpt":
    case "chatgpt_new_chat":
    case "chatgpt_search":
    case "chatgpt_thinking": return "Voy a usar ChatGPT en tu navegador. ¿Sigo?";
    case "open_gemini":
    case "gemini_new_chat":
    case "gemini_search":
    case "gemini_model": return "Voy a usar Gemini en tu navegador. ¿Sigo?";
    default: return "Voy a hacer eso en el navegador. ¿Sigo?";
  }
}
