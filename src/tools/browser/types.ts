/**
 * BrowserAutomationService §24
 * Preferred: Playwright, isolated profiles per user §25
 */
export interface BrowserPageInfo {
  url: string;
  title: string;
  text?: string;
}

export interface BrowserAutomationService {
  readonly name: string;
  /** User-scoped profile base, e.g. ./data/browser */
  getProfileBase(): string;
  /** Resolve isolated profile dir for user §25 */
  getProfileDir(userId: string): string;

  openEdge(userId: string): Promise<void>;
  closeEdge(userId?: string): Promise<void>;
  isOpen(userId: string): boolean;

  openTab(userId: string, url?: string): Promise<BrowserPageInfo>;
  closeTab(userId: string, index?: number): Promise<void>;
  listTabs(userId: string): Promise<BrowserPageInfo[]>;

  navigate(userId: string, url: string): Promise<BrowserPageInfo>;
  search(userId: string, query: string): Promise<BrowserPageInfo>;

  goBack(userId: string): Promise<void>;
  goForward(userId: string): Promise<void>;
  reload(userId: string): Promise<void>;

  getPageTitle(userId: string): Promise<string>;
  getPageText(userId: string): Promise<string>;
  getCurrentUrl(userId: string): Promise<string>;

  click(userId: string, selector: string): Promise<void>;
  fill(userId: string, selector: string, value: string): Promise<void>;
  selectOption(userId: string, selector: string, value: string): Promise<void>;
  /** Fills fields by their visible name (or selector) and checks each one. */
  fillForm(userId: string, fields: Record<string, string>): Promise<Array<{ field: string; value: string }>>;
  /** Sends the form filled with fillForm; throws unless the page confirms it. */
  submitForm(userId: string): Promise<BrowserPageInfo>;
  scroll(userId: string, deltaY?: number): Promise<void>;

  extractLinks(userId: string): Promise<Array<{ text: string; href: string }>>;
  takeScreenshot(userId: string): Promise<Uint8Array>;

  getBrowserName(): string;
  playYouTube(userId: string, query: string): Promise<BrowserPageInfo>;
  /** Returns whether the video is playing afterwards. Throws NO_VIDEO if there is none. */
  togglePlayPauseYouTube(userId: string, play?: boolean): Promise<boolean>;
  /** Only the video already open; false if there is none. */
  setYouTubeVolume(userId: string, volume: number): Promise<boolean>;
  inspectYouTube(userId: string): Promise<YouTubeStatusInfo>;
  playYouTubeOption(userId: string, indexOrTitle: number | string): Promise<BrowserPageInfo>;

  getChatGPTAdapter?(): import("./adapters/chatgpt.js").ChatGPTAdapter;
  getGeminiAdapter?(): import("./adapters/gemini.js").GeminiAdapter;

  getWhatsApp?(): import("../messaging/types.js").WhatsAppMessenger;

  /** Reproductor web de Spotify (sesión del usuario en el navegador). */
  getSpotify?(): import("./spotify.js").SpotifyPlayer;
  /** Estado de YouTube sin abrir pestañas; null si no hay video. */
  getYouTubeState?(userId: string): Promise<{ isPlaying: boolean; title: string } | null>;
  /** Siguiente/anterior video en YouTube; null si no hay video. */
  skipYouTube?(userId: string, direction: "next" | "previous"): Promise<BrowserPageInfo | null>;
  /** Reabre el navegador con el puerto de control de EV (solo a petición explícita). */
  restartBrowserInEVMode?(userId: string): Promise<void>;
}

export interface YouTubeRecommendationItem {
  title: string;
  href: string;
  isMix?: boolean;
}

export interface YouTubeStatusInfo {
  state: "home" | "playing" | "paused" | "no_video";
  currentVideoTitle?: string;
  recommendations: YouTubeRecommendationItem[];
}
