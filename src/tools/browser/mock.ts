import type { BrowserAutomationService, BrowserPageInfo } from "./types.js";
import path from "node:path";
import { BrowserError } from "./errors.js";
import type { WhatsAppMessenger } from "../messaging/types.js";

interface MockTab {
  url: string;
  title: string;
  text: string;
}

interface UserBrowserState {
  open: boolean;
  tabs: MockTab[];
  activeIndex: number;
}

/**
 * Mock browser for tests/CI — no Edge required (§55).
 * Simulates isolated profiles per user (§25).
 */
export class MockBrowserService implements BrowserAutomationService {
  readonly name = "mock";
  private profileBase: string;
  private states = new Map<string, UserBrowserState>();

  constructor(profileBase = "./data/browser") {
    this.profileBase = profileBase;
  }

  getProfileBase(): string {
    return this.profileBase;
  }

  getProfileDir(userId: string): string {
    return path.join(this.profileBase, userId);
  }

  private getState(userId: string): UserBrowserState {
    if (!this.states.has(userId)) {
      this.states.set(userId, { open: false, tabs: [], activeIndex: -1 });
    }
    return this.states.get(userId)!;
  }

  async openEdge(userId: string): Promise<void> {
    const s = this.getState(userId);
    s.open = true;
    if (s.tabs.length === 0) {
      s.tabs.push({ url: "about:blank", title: "Nueva pestaña", text: "" });
      s.activeIndex = 0;
    }
  }

  async closeEdge(userId?: string): Promise<void> {
    if (userId) {
      const s = this.getState(userId);
      s.open = false;
      s.tabs = [];
      s.activeIndex = -1;
    } else {
      for (const s of this.states.values()) {
        s.open = false;
        s.tabs = [];
        s.activeIndex = -1;
      }
    }
  }

  isOpen(userId: string): boolean {
    return this.getState(userId).open;
  }

  private activeTab(userId: string): MockTab {
    const s = this.getState(userId);
    if (!s.open) throw new Error(`BROWSER_NOT_AVAILABLE: Edge no está abierto para ${userId}`);
    if (s.activeIndex < 0 || s.activeIndex >= s.tabs.length) throw new Error(`NO_ACTIVE_TAB for ${userId}`);
    return s.tabs[s.activeIndex]!;
  }

  async openTab(userId: string, url = "about:blank"): Promise<BrowserPageInfo> {
    const s = this.getState(userId);
    if (!s.open) await this.openEdge(userId);
    const title = url === "about:blank" ? "Nueva pestaña" : titleFromUrl(url);
    const tab: MockTab = { url, title, text: `Contenido mock de ${url}` };
    s.tabs.push(tab);
    s.activeIndex = s.tabs.length - 1;
    return { url, title };
  }

  async closeTab(userId: string, index?: number): Promise<void> {
    const s = this.getState(userId);
    if (!s.open || s.tabs.length === 0) return;
    const idx = index ?? s.activeIndex;
    s.tabs.splice(idx, 1);
    if (s.tabs.length === 0) s.activeIndex = -1;
    else s.activeIndex = Math.min(idx, s.tabs.length - 1);
  }

  async listTabs(userId: string): Promise<BrowserPageInfo[]> {
    const s = this.getState(userId);
    return s.tabs.map((t) => ({ url: t.url, title: t.title }));
  }

  async navigate(userId: string, url: string): Promise<BrowserPageInfo> {
    if (!this.isOpen(userId)) await this.openEdge(userId);
    const tab = this.activeTab(userId);
    tab.url = url;
    tab.title = titleFromUrl(url);
    tab.text = `Contenido mock de ${url} — búsqueda simulada`;
    if (url.includes("youtube.com")) tab.text = "YouTube — videos mock";
    if (url.includes("github.com")) tab.text = "GitHub — repositorios mock";
    return { url, title: tab.title };
  }

  async search(userId: string, query: string): Promise<BrowserPageInfo> {
    if (!this.isOpen(userId)) await this.openEdge(userId);
    const url = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
    return this.navigate(userId, url);
  }

  async goBack(_userId: string): Promise<void> {}
  async goForward(_userId: string): Promise<void> {}
  async reload(_userId: string): Promise<void> {}

  async getPageTitle(userId: string): Promise<string> {
    return this.activeTab(userId).title;
  }

  async getPageText(userId: string): Promise<string> {
    return this.activeTab(userId).text;
  }

  async getCurrentUrl(userId: string): Promise<string> {
    return this.activeTab(userId).url;
  }

  async click(_userId: string, _selector: string): Promise<void> {}

  async fill(_userId: string, _selector: string, _value: string): Promise<void> {}

  /** Forms filled and sent, per user. */
  readonly forms = new Map<string, { fields: Record<string, string>; submitted: boolean }>();

  async fillForm(userId: string, fields: Record<string, string>): Promise<Array<{ field: string; value: string }>> {
    this.activeTab(userId);
    this.forms.set(userId, { fields, submitted: false });
    return Object.entries(fields).map(([field, value]) => ({ field, value }));
  }

  async submitForm(userId: string): Promise<BrowserPageInfo> {
    const form = this.forms.get(userId);
    if (!form || form.submitted) throw new BrowserError("NO_FORM", "No tengo ningún formulario rellenado para enviar.");
    form.submitted = true;
    const tab = this.activeTab(userId);
    return { url: tab.url, title: tab.title };
  }

  // ── WhatsApp (mock) ──────────────────────────────────────────────────
  /** Text left in the composer of each user. */
  readonly whatsAppDrafts = new Map<string, { chat: string; text: string }>();
  readonly whatsAppSent: Array<{ userId: string; chat: string; text: string }> = [];
  /** Set by a test to make the next calls fail as the real page would. */
  whatsAppError: BrowserError | null = null;

  getWhatsApp(): WhatsAppMessenger {
    const self = this; // eslint-disable-line @typescript-eslint/no-this-alias -- the returned object has its own `this`
    return {
      async writeDraft(userId, to, text) {
        if (self.whatsAppError) throw self.whatsAppError;
        self.whatsAppDrafts.set(userId, { chat: to, text });
        return { chat: to };
      },
      async send(userId, { chat }, text) {
        if (self.whatsAppError) throw self.whatsAppError;
        self.whatsAppDrafts.delete(userId);
        self.whatsAppSent.push({ userId, chat, text });
      },
    };
  }

  async selectOption(_userId: string, _selector: string, _value: string): Promise<void> {}

  async scroll(_userId: string, _deltaY?: number): Promise<void> {}

  async extractLinks(userId: string): Promise<Array<{ text: string; href: string }>> {
    const url = await this.getCurrentUrl(userId);
    return [
      { text: "Enlace 1", href: `${url}/link1` },
      { text: "Enlace 2", href: `${url}/link2` },
    ];
  }

  async takeScreenshot(_userId: string): Promise<Uint8Array> {
    return new TextEncoder().encode("MOCK_SCREENSHOT");
  }

  getBrowserName(): string {
    return "MockBrowser";
  }

  private youTubePlaying = new Map<string, boolean>();

  async playYouTube(userId: string, query: string): Promise<BrowserPageInfo> {
    const url = `https://www.youtube.com/watch?v=mock-${encodeURIComponent(query)}`;
    this.youTubePlaying.set(userId, true);
    return this.navigate(userId, url);
  }

  async togglePlayPauseYouTube(userId: string, play?: boolean): Promise<boolean> {
    const state = await this.getYouTubeState(userId);
    if (!state) throw new BrowserError("NO_VIDEO", "No hay ningún video de YouTube abierto.");
    const playing = play ?? !state.isPlaying;
    this.youTubePlaying.set(userId, playing);
    return playing;
  }

  async setYouTubeVolume(userId: string, _volume: number): Promise<boolean> {
    return (await this.getYouTubeState(userId)) !== null;
  }

  async inspectYouTube(userId: string): Promise<import("./types.js").YouTubeStatusInfo> {
    await this.navigate(userId, "https://www.youtube.com");
    return {
      state: "home",
      recommendations: [
        { title: "Mix diario de pop", href: "https://www.youtube.com/watch?v=mock-mix1", isMix: true },
        { title: "Mon Laferte Éxitos", href: "https://www.youtube.com/watch?v=mock-mon1", isMix: false },
        { title: "Bad Bunny Lo nuevo", href: "https://www.youtube.com/watch?v=mock-bb1", isMix: false },
      ],
    };
  }

  async playYouTubeOption(userId: string, indexOrTitle: number | string): Promise<BrowserPageInfo> {
    return this.playYouTube(userId, String(indexOrTitle));
  }

  // ── Música (mock) ────────────────────────────────────────────────────
  private spotifyState: { title: string; artist?: string; isPlaying: boolean; shuffle: "on" | "off" | null } | null = null;
  readonly spotifyCalls: Array<{ action: string; arg?: unknown }> = [];
  /** Consultas que el mock de Spotify debe tratar como "no encontradas" (para probar el fallback a YouTube). */
  spotifyNotFound = new Set<string>();

  getSpotify(): import("./spotify.js").SpotifyPlayer {
    const self = this; // eslint-disable-line @typescript-eslint/no-this-alias -- the returned object has its own `this`
    const snapshot = () => (self.spotifyState ? { ...self.spotifyState } : null);
    return {
      async playPlaylist(_u: string, url: string, mode: "shuffle" | "linear" | "default") {
        self.spotifyCalls.push({ action: "playPlaylist", arg: { url, mode } });
        self.spotifyState = { title: mode === "linear" ? "Primera canción" : "Canción aleatoria", artist: "Artista", isPlaying: true, shuffle: mode === "linear" ? "off" : mode === "shuffle" ? "on" : null };
        return snapshot()!;
      },
      async playSearch(_u: string, query: string) {
        self.spotifyCalls.push({ action: "playSearch", arg: query });
        if (self.spotifyNotFound.has(query)) return null;
        self.spotifyState = { title: query, artist: "Artista", isPlaying: true, shuffle: null };
        return { ...snapshot()!, matched: `${query} — Artista` };
      },
      async togglePlay(_u: string, play?: boolean) {
        self.spotifyCalls.push({ action: "togglePlay", arg: play });
        if (!self.spotifyState) return null;
        self.spotifyState.isPlaying = play ?? !self.spotifyState.isPlaying;
        return snapshot();
      },
      async skip(_u: string, direction: "next" | "previous") {
        self.spotifyCalls.push({ action: "skip", arg: direction });
        if (!self.spotifyState) return null;
        self.spotifyState = { ...self.spotifyState, title: direction === "next" ? "Siguiente canción" : "Canción anterior", isPlaying: true };
        return snapshot();
      },
      async setShuffle(_u: string, on: boolean) {
        self.spotifyCalls.push({ action: "setShuffle", arg: on });
        if (!self.spotifyState) return null;
        self.spotifyState.shuffle = on ? "on" : "off";
        return snapshot();
      },
      async nowPlaying() {
        return snapshot();
      },
    };
  }

  async getYouTubeState(userId: string): Promise<{ isPlaying: boolean; title: string } | null> {
    const s = this.getState(userId);
    const tab = s.tabs[s.activeIndex];
    return tab && tab.url.includes("youtube.com/watch") ? { isPlaying: this.youTubePlaying.get(userId) ?? true, title: tab.title } : null;
  }

  async skipYouTube(userId: string, direction: "next" | "previous"): Promise<BrowserPageInfo | null> {
    const state = await this.getYouTubeState(userId);
    if (!state) return null;
    return this.navigate(userId, `https://www.youtube.com/watch?v=mock-${direction}`);
  }

  async restartBrowserInEVMode(userId: string): Promise<void> {
    await this.openEdge(userId);
  }

  getChatGPTAdapter(): any {
    return {
      providerName: "chatgpt",
      open: async () => {},
      newChat: async () => {},
      searchConversations: async (_u: string, q: string) => [{ id: "mock-1", title: `Chat sobre ${q}` }],
      selectConversation: async () => true,
      readConversation: async () => ({
        title: "Mock Chat",
        messages: [{ role: "assistant", text: "Este es un mensaje de prueba de ChatGPT." }],
        totalMessages: 1,
        summary: "Conversación de prueba",
      }),
      writePrompt: async () => {},
      sendPrompt: async () => {},
      isSessionActive: async () => true,
      injectFile: async (_u: string, file: string, o?: { mode?: string }) => ({ modeUsed: o?.mode ?? "attachment", fileName: path.basename(file) }),
      setOption: async () => true,
    };
  }

  getGeminiAdapter(): any {
    return {
      providerName: "gemini",
      getActiveAccount: () => ({ id: "gemini-primary", label: "primera", accountIndex: 2, url: "https://gemini.google.com/u/2/app" }),
      setActiveAccount: () => ({ id: "gemini-primary", label: "primera", accountIndex: 2, url: "https://gemini.google.com/u/2/app" }),
      open: async () => {},
      newChat: async () => {},
      searchConversations: async (_u: string, q: string) => [{ id: "mock-gem-1", title: `Chat Gemini sobre ${q}` }],
      selectConversation: async () => true,
      readConversation: async () => ({
        title: "Mock Gemini Chat",
        messages: [{ role: "assistant", text: "Respuesta simulada de Gemini." }],
        totalMessages: 1,
        summary: "Conversación simulada",
      }),
      writePrompt: async () => {},
      sendPrompt: async () => {},
      isSessionActive: async () => true,
      injectFile: async (_u: string, file: string, o?: { mode?: string }) => ({ modeUsed: o?.mode ?? "attachment", fileName: path.basename(file) }),
      setOption: async () => true,
      verifyActiveAccount: async () => ({ matched: true, detectedIndex: 2 }),
    };
  }
}

function titleFromUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.hostname.includes("youtube.com")) return "YouTube";
    if (u.hostname.includes("github.com")) return "GitHub";
    if (u.hostname.includes("google.com")) return `Google — ${u.searchParams.get("q") ?? ""}`.trim();
    return `${u.hostname}${u.pathname}`;
  } catch {
    return url;
  }
}
