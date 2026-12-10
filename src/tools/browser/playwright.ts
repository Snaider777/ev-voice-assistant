import type { BrowserAutomationService, BrowserPageInfo, YouTubeStatusInfo } from "./types.js";
import { BraveController } from "./controllers/brave.js";
import { ChatGPTAdapter } from "./adapters/chatgpt.js";
import { GeminiAdapter, type GeminiAccountConfig } from "./adapters/gemini.js";
import { SpotifyController } from "./spotify.js";
import path from "node:path";

export interface PlaywrightBrowserOptions {
  profileBase?: string;
  allowPersonal?: boolean;
  geminiAccounts?: GeminiAccountConfig[];
}

/**
 * Servicio de navegador real (§24) — todo corre en Brave:
 *  - música: YouTube y Spotify (reproductor web, sesión del usuario);
 *  - IA: Gemini y ChatGPT (sesión del usuario).
 * Edge 136+ ya no permite automatizar el perfil personal, por eso se retiró (decisión del usuario).
 * La conexión (CDP) la gestiona BraveController; aquí solo se orquestan las páginas.
 */
export class PlaywrightBrowserService implements BrowserAutomationService {
  readonly name = "playwright";
  private profileBase: string;
  private brave: BraveController;
  private chatGptAdapter: ChatGPTAdapter;
  private geminiAdapter: GeminiAdapter;
  private spotify: SpotifyController;
  /** Última pestaña que EV abrió/usó por usuario: clic, rellenar, leer y cerrar actúan sobre ella. */
  private evPages = new Map<string, any>();

  constructor(options: PlaywrightBrowserOptions | string = {}, allowPersonalLegacy?: boolean) {
    const opts: PlaywrightBrowserOptions =
      typeof options === "string" ? { profileBase: options, allowPersonal: allowPersonalLegacy } : options;
    this.profileBase = opts.profileBase ?? "./data/browser";
    this.brave = new BraveController({ profileBase: path.join(this.profileBase, "brave"), allowPersonal: opts.allowPersonal ?? false });
    this.chatGptAdapter = new ChatGPTAdapter(this.brave);
    this.geminiAdapter = new GeminiAdapter(this.brave, opts.geminiAccounts);
    this.spotify = new SpotifyController(this.brave);
  }

  getChatGPTAdapter(): ChatGPTAdapter {
    return this.chatGptAdapter;
  }

  getGeminiAdapter(): GeminiAdapter {
    return this.geminiAdapter;
  }

  getSpotify(): SpotifyController {
    return this.spotify;
  }

  getBraveController(): BraveController {
    return this.brave;
  }

  /** Cierra Brave ordenadamente y lo reabre con el puerto de control de EV (solo a petición del usuario). */
  async restartBrowserInEVMode(userId: string): Promise<void> {
    await this.brave.restartInEVMode(userId);
  }

  getBrowserName(): string {
    return "Brave";
  }

  getProfileBase(): string {
    return this.profileBase;
  }

  getProfileDir(userId: string): string {
    return path.resolve(path.join(this.profileBase, "brave", userId));
  }

  /** Nombre histórico de la interfaz: abre/conecta el navegador de EV (Brave). */
  async openEdge(userId: string): Promise<void> {
    await this.brave.launchOrConnect(userId);
  }

  /** Desconecta EV del navegador. En modo personal no cierra tu Brave. */
  async closeEdge(userId?: string): Promise<void> {
    await this.brave.close(userId);
  }

  isOpen(userId: string): boolean {
    return this.brave.isOpen(userId);
  }

  private async ensureActivePage(userId: string): Promise<any> {
    const own = this.evPages.get(userId);
    if (own && !own.isClosed?.()) return own;
    return this.brave.getPage(userId);
  }

  async openTab(userId: string, url = "about:blank"): Promise<BrowserPageInfo> {
    await this.brave.launchOrConnect(userId);
    const ctx = this.brave.getContext(userId);
    const page = await ctx.newPage();
    this.evPages.set(userId, page);
    if (url !== "about:blank") await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => {});
    await page.bringToFront().catch(() => {});
    const title = await page.title().catch(() => url);
    return { url: page.url(), title };
  }

  async closeTab(userId: string, _index?: number): Promise<void> {
    const page = await this.ensureActivePage(userId);
    await page.close().catch(() => {});
  }

  async listTabs(userId: string): Promise<BrowserPageInfo[]> {
    const ctx = this.brave.getContext(userId);
    const pages: any[] = ctx?.pages?.() ?? [];
    const infos: BrowserPageInfo[] = [];
    for (const p of pages) {
      try {
        if (!p.isClosed()) infos.push({ url: p.url(), title: await p.title().catch(() => p.url()) });
      } catch {
        // pestaña cerrándose
      }
    }
    return infos;
  }

  /** Navega en una pestaña NUEVA (no secuestra la pestaña que el usuario está leyendo). */
  async navigate(userId: string, url: string): Promise<BrowserPageInfo> {
    return this.openTab(userId, url);
  }

  async search(userId: string, query: string): Promise<BrowserPageInfo> {
    const useBrave = process.env.EV_SEARCH_PROVIDER === "brave";
    const url = useBrave
      ? `https://search.brave.com/search?q=${encodeURIComponent(query)}`
      : `https://www.google.com/search?q=${encodeURIComponent(query)}`;
    return this.openTab(userId, url);
  }

  async goBack(userId: string): Promise<void> {
    const page = await this.ensureActivePage(userId);
    await page.goBack();
  }
  async goForward(userId: string): Promise<void> {
    const page = await this.ensureActivePage(userId);
    await page.goForward();
  }
  async reload(userId: string): Promise<void> {
    const page = await this.ensureActivePage(userId);
    await page.reload();
  }

  async getPageTitle(userId: string): Promise<string> {
    const page = await this.ensureActivePage(userId);
    return page.title();
  }

  async getPageText(userId: string): Promise<string> {
    const page = await this.ensureActivePage(userId);
    const html = await page.content();
    let text = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ");
    text = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    return text.slice(0, 8000);
  }

  async getCurrentUrl(userId: string): Promise<string> {
    const page = await this.ensureActivePage(userId);
    return page.url();
  }

  async click(userId: string, selector: string): Promise<void> {
    const page = await this.ensureActivePage(userId);
    await page.click(selector);
  }

  async fill(userId: string, selector: string, value: string): Promise<void> {
    const page = await this.ensureActivePage(userId);
    await page.fill(selector, value);
  }

  async selectOption(userId: string, selector: string, value: string): Promise<void> {
    const page = await this.ensureActivePage(userId);
    await page.selectOption(selector, value);
  }

  async scroll(userId: string, deltaY = 300): Promise<void> {
    const page = await this.ensureActivePage(userId);
    await page.evaluate(`window.scrollBy(0, ${Number(deltaY) || 0})`);
  }

  async extractLinks(userId: string): Promise<Array<{ text: string; href: string }>> {
    const page = await this.ensureActivePage(userId);
    return page.evaluate(`Array.from(document.querySelectorAll("a")).slice(0, 20).map(function (a) { return { text: (a.textContent || "").trim().slice(0, 80), href: a.href }; })`);
  }

  async takeScreenshot(userId: string): Promise<Uint8Array> {
    const page = await this.ensureActivePage(userId);
    const buf = await page.screenshot();
    return new Uint8Array(buf);
  }

  private async extractVideoTitle(page: any): Promise<string | null> {
    try {
      await page.waitForSelector("video, h1.ytd-watch-metadata, #above-the-fold #title", { timeout: 2500 }).catch(() => {});
      const extracted = await page.evaluate(() => {
        // 1. MediaSession
        let title = (navigator as any).mediaSession?.metadata?.title?.trim();
        // 2. Meta tags
        if (!title || title.toLowerCase() === "youtube") {
          const og = document.querySelector("meta[property='og:title']") as HTMLMetaElement | null;
          if (og?.content && og.content.trim().toLowerCase() !== "youtube") {
            title = og.content.trim();
          }
        }
        if (!title || title.toLowerCase() === "youtube") {
          const metaT = document.querySelector("meta[name='title']") as HTMLMetaElement | null;
          if (metaT?.content && metaT.content.trim().toLowerCase() !== "youtube") {
            title = metaT.content.trim();
          }
        }
        // 3. Selectores DOM
        if (!title || title.toLowerCase() === "youtube") {
          const selectors = [
            "#above-the-fold #title h1 yt-formatted-string",
            "h1.ytd-watch-metadata yt-formatted-string",
            "ytd-watch-metadata #title yt-formatted-string",
            "#title h1 yt-formatted-string",
            "h1.title yt-formatted-string",
            "#title h1",
            "h1.ytd-video-primary-info-renderer"
          ];
          for (const s of selectors) {
            const el = document.querySelector(s) as HTMLElement | null;
            const txt = (el?.innerText || el?.textContent || "").trim();
            if (txt && txt.toLowerCase() !== "youtube") {
              title = txt;
              break;
            }
          }
        }
        // 4. document.title
        if (!title || title.toLowerCase() === "youtube") {
          const docT = document.title
            .replace(/^[\(\[\d\)\]\s▶\s]+/, "")
            .replace(/\s*-\s*YouTube$/i, "")
            .trim();
          if (docT && docT.toLowerCase() !== "youtube") {
            title = docT;
          }
        }
        return title || null;
      }).catch(() => null);
      return extracted;
    } catch {
      return null;
    }
  }

  /** Pestaña de YouTube existente o una nueva (no navega la pestaña activa del usuario). */
  private async getYouTubePage(userId: string): Promise<any> {
    return this.brave.getYouTubePage(userId);
  }

  /** Estado de YouTube sin abrir nada. null si no hay pestaña de YouTube con video. */
  async getYouTubeState(userId: string): Promise<{ isPlaying: boolean; title: string } | null> {
    if (!(await this.brave.connectIfRunning(userId))) return null;
    const page: any = await this.brave.findPage(userId, (p) => p.url().includes("youtube.com/watch"));
    if (!page) return null;
    const isPlaying = await page
      .evaluate(`(() => { var v = document.querySelector("video"); return !!v && !v.paused && !v.ended; })()`)
      .catch(() => false);
    const title = (await this.extractVideoTitle(page)) || "Video de YouTube";
    return { isPlaying: Boolean(isPlaying), title };
  }

  /** Siguiente video (botón "siguiente" del reproductor) o anterior (historial). */
  async skipYouTube(userId: string, direction: "next" | "previous"): Promise<BrowserPageInfo | null> {
    if (!(await this.brave.connectIfRunning(userId))) return null;
    const page: any = await this.brave.findPage(userId, (p) => p.url().includes("youtube.com/watch"));
    if (!page) return null;
    if (direction === "next") {
      await page.locator(".ytp-next-button").first().click({ timeout: 4000 }).catch(async () => {
        await page.keyboard?.press("Shift+N").catch(() => {});
      });
    } else {
      await page.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 1500));
    const title = (await this.extractVideoTitle(page)) || "Video de YouTube";
    return { url: page.url(), title };
  }

  async playYouTube(userId: string, query: string): Promise<BrowserPageInfo> {
    const page = await this.getYouTubePage(userId);

    const cleanQuery = query
      .replace(/^(?:por\s+favor\s+)?(?:me\s+)?(?:puedes?|podr[ií]as?)\s*(?:reproduc(?:ir|e|as)|pon(?:er|me|e)?|cambia(?:r)?\s+(?:la\s+|de\s+)?m[uú]sica(?:\s+(?:a|y\s+pon(?:er)?|por))?|quiero\s+(?:escuchar|oir|ver)|busca(?:r)?|escuchar|oir|toca(?:r)?)\s+/i, "")
      .replace(/^(?:la\s+)?(?:canci[oó]n|cancion|tema|video|m[uú]sica|musica)\s+(?:se\s+llama\s+|de\s+)?/i, "")
      .replace(/\s+(?:en\s+youtube|en\s+brave|en\s+video)$/gi, "")
      .replace(/\s+por\s+favor$/gi, "")
      .trim();

    const searchQuery = cleanQuery || query || "musica";
    const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(searchQuery)}`;

    await page.goto(searchUrl, { waitUntil: "domcontentloaded" }).catch(() => {});

    const videoSel = "ytd-video-renderer a#video-title, a#video-title";
    let videoHref: string | null = null;
    let videoTitle: string = searchQuery;

    try {
      await page.waitForSelector(videoSel, { timeout: 8000 });
      const info = await page.evaluate(() => {
        const renderers = Array.from(document.querySelectorAll("ytd-video-renderer"));
        for (const r of renderers) {
          if (r.closest("ytd-ad-slot-renderer")) continue;
          const a = r.querySelector("a#video-title") as HTMLAnchorElement;
          if (a && a.href && !a.href.includes("shorts")) {
            return {
              title: (a.innerText || a.getAttribute("title") || "").trim(),
              href: a.href,
            };
          }
        }
        const fallback = document.querySelector("a#video-title") as HTMLAnchorElement;
        if (fallback && fallback.href) {
          return {
            title: (fallback.innerText || fallback.getAttribute("title") || "").trim(),
            href: fallback.href,
          };
        }
        return null;
      });
      if (info && info.href) {
        if (info.title) videoTitle = info.title;
        videoHref = info.href;
      }
    } catch {}

    if (videoHref) {
      await page.goto(videoHref, { waitUntil: "domcontentloaded" }).catch(() => {});
    }

    try {
      await page.evaluate(() => {
        const v = document.querySelector("video") as HTMLVideoElement;
        if (v) {
          v.play().catch(() => {});
        }
      });
    } catch {}

    let finalTitle = videoTitle;
    const extracted = await this.extractVideoTitle(page);
    if (extracted) {
      finalTitle = extracted;
    }
    return { url: page.url(), title: finalTitle };
  }

  async togglePlayPauseYouTube(userId: string, play?: boolean): Promise<boolean> {
    try {
      const page = await this.getYouTubePage(userId);
      return await page.evaluate((targetPlay?: boolean) => {
        const v = document.querySelector("video") as HTMLVideoElement;
        if (v) {
          if (typeof targetPlay === "boolean") {
            if (targetPlay) v.play().catch(() => {});
            else v.pause();
          } else {
            if (v.paused) v.play().catch(() => {});
            else v.pause();
          }
          return !v.paused;
        }
        const btn = document.querySelector(".ytp-play-button") as HTMLElement;
        if (btn) {
          btn.click();
          return true;
        }
        return false;
      }, play);
    } catch {
      return false;
    }
  }

  async setYouTubeVolume(userId: string, volume: number): Promise<void> {
    try {
      const page = await this.getYouTubePage(userId);
      await page.evaluate((vol: number) => {
        const v = document.querySelector("video") as HTMLVideoElement;
        if (v) {
          v.volume = Math.max(0, Math.min(1, vol / 100));
          v.muted = vol === 0;
        }
      }, volume);
    } catch {}
  }

  async inspectYouTube(userId: string): Promise<YouTubeStatusInfo> {
    const page = await this.getYouTubePage(userId);
    const currentUrl = page.url();

    // 1. Si está en una página de video (/watch?v=...)
    if (currentUrl.includes("/watch")) {
      const isPlaying = await page.evaluate(() => {
        const v = document.querySelector("video") as HTMLVideoElement | null;
        return v ? (!v.paused && !v.ended && v.currentTime > 0) : false;
      }).catch(() => false);

      const title = (await this.extractVideoTitle(page)) || "Video de YouTube";

      return {
        state: isPlaying ? "playing" : "paused",
        currentVideoTitle: title,
        recommendations: [],
      };
    }

    // 2. Si no está en YouTube, ir a https://www.youtube.com
    if (!currentUrl.includes("youtube.com")) {
      await page.goto("https://www.youtube.com", { waitUntil: "domcontentloaded" }).catch(() => {});
    }

    // Esperar brevemente a que rendericen las tarjetas de inicio
    try {
      await page.waitForSelector("ytd-rich-item-renderer, ytd-video-renderer", { timeout: 4000 });
    } catch {}

    const recs = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll("ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer"));
      const results: Array<{ title: string; href: string; isMix: boolean }> = [];
      const seenTitles = new Set<string>();

      for (const item of items) {
        if (results.length >= 4) break;
        if (item.closest("ytd-ad-slot-renderer")) continue;
        const titleEl = item.querySelector("#video-title, #video-title-link") as HTMLAnchorElement | null;
        if (!titleEl) continue;
        const rawTitle = (titleEl.innerText || titleEl.getAttribute("title") || "").trim();
        if (!rawTitle || seenTitles.has(rawTitle)) continue;
        seenTitles.add(rawTitle);

        const href = titleEl.href || (titleEl.closest("a") as HTMLAnchorElement)?.href || "";
        const isMix = !!item.querySelector("ytd-playlist-thumbnail, [aria-label*='Mix'], .badge-shape-wiz--thumbnail-badge") || href.includes("list=");

        results.push({
          title: rawTitle,
          href,
          isMix,
        });
      }
      return results;
    }).catch(() => []);

    return {
      state: "home",
      recommendations: recs,
    };
  }

  async playYouTubeOption(userId: string, option: number | string): Promise<BrowserPageInfo> {
    const page = await this.getYouTubePage(userId);
    const rawStr = String(option).trim();
    if (typeof option === "number" || /^\d+$/.test(rawStr)) {
      const idx = typeof option === "number" ? option - 1 : parseInt(rawStr, 10) - 1;
      const targetHref = await page.evaluate((targetIdx: number) => {
        const items = Array.from(document.querySelectorAll("ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer"));
        const valid: string[] = [];
        for (const it of items) {
          if (it.closest("ytd-ad-slot-renderer")) continue;
          const a = it.querySelector("#video-title, #video-title-link") as HTMLAnchorElement | null;
          if (a && a.href) valid.push(a.href);
        }
        return valid[targetIdx] || null;
      }, idx);
      if (targetHref) {
        await page.goto(targetHref, { waitUntil: "domcontentloaded" }).catch(() => {});
        try {
          await page.evaluate(() => {
            const v = document.querySelector("video") as HTMLVideoElement;
            if (v) v.play().catch(() => {});
          });
        } catch {}
        const finalTitle = (await this.extractVideoTitle(page)) || "Video de YouTube";
        return { url: page.url(), title: finalTitle };
      }
    }
    // Si no fue índice o falló, buscarlo como canción
    return this.playYouTube(userId, rawStr);
  }
}
