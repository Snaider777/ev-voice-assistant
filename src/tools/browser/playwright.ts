import type { BrowserAutomationService, BrowserPageInfo, YouTubeStatusInfo } from "./types.js";
import { BraveController } from "./controllers/brave.js";
import { ChatGPTAdapter } from "./adapters/chatgpt.js";
import { GeminiAdapter, type GeminiAccountConfig } from "./adapters/gemini.js";
import { SpotifyController } from "./spotify.js";
import { BrowserError } from "./errors.js";
import { gotoOrFail, hostMatches, isYouTubeWatch, normalizeWebUrl, waitUntil } from "./navigation.js";
import { fillFields, isSensitiveField, submitFormOf, type FilledField } from "./forms.js";
import { textKey } from "./text.js";
import { WhatsAppWeb } from "../messaging/whatsapp.js";
import type { Allowlist } from "../../security/allowlist.js";
import path from "node:path";

export interface PlaywrightBrowserOptions {
  profileBase?: string;
  allowPersonal?: boolean;
  geminiAccounts?: GeminiAccountConfig[];
  /** Files that may be uploaded to ChatGPT or Gemini. */
  allowlist?: Allowlist;
  /** Injected in tests. */
  brave?: BraveController;
}

/** Actions on a page fail quickly instead of waiting Playwright's 30 seconds. */
const ACTION = { timeout: 5000 };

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
  /** Form each user filled last, so that sending acts on that one and no other. */
  private lastForms = new Map<string, { page: any; url: string; field: number }>();
  private whatsApp: WhatsAppWeb;

  constructor(options: PlaywrightBrowserOptions | string = {}, allowPersonalLegacy?: boolean) {
    const opts: PlaywrightBrowserOptions =
      typeof options === "string" ? { profileBase: options, allowPersonal: allowPersonalLegacy } : options;
    this.profileBase = opts.profileBase ?? "./data/browser";
    this.brave = opts.brave ?? new BraveController({ profileBase: path.join(this.profileBase, "brave"), allowPersonal: opts.allowPersonal ?? false });
    this.chatGptAdapter = new ChatGPTAdapter(this.brave, { allowlist: opts.allowlist });
    this.geminiAdapter = new GeminiAdapter(this.brave, opts.geminiAccounts, { allowlist: opts.allowlist });
    this.spotify = new SpotifyController(this.brave);
    this.whatsApp = new WhatsAppWeb(this.brave);
  }

  getWhatsApp(): WhatsAppWeb {
    return this.whatsApp;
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
    return this.brave.getProfileDir(userId);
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

  private ownPage(userId: string): any | null {
    const own = this.evPages.get(userId);
    return own && !own.isClosed?.() ? own : null;
  }

  /** Tab EV works on: its own, or the one the user is looking at. Never opens the browser. */
  private async currentPage(userId: string): Promise<any> {
    const own = this.ownPage(userId);
    if (own) return own;
    if (!(await this.brave.connectIfRunning(userId)) || !this.brave.isOpen(userId)) {
      throw new BrowserError("NO_ACTIVE_TAB", "No hay ninguna página abierta en el navegador de EV.");
    }
    return this.brave.getPage(userId);
  }

  async openTab(userId: string, url = "about:blank"): Promise<BrowserPageInfo> {
    const target = url === "about:blank" ? url : normalizeWebUrl(url);
    await this.brave.launchOrConnect(userId);
    const page = await this.brave.getContext(userId).newPage();
    try {
      if (target !== "about:blank") await gotoOrFail(page, target);
    } catch (e) {
      await page.close().catch(() => {});
      throw e;
    }
    this.evPages.set(userId, page);
    await page.bringToFront().catch(() => {});
    const title = await page.title().catch(() => "");
    return { url: page.url(), title: title || page.url() };
  }

  /** Closes the tab EV opened, or the given one. Never guesses with a tab of the user. */
  async closeTab(userId: string, index?: number): Promise<void> {
    const page =
      index === undefined
        ? this.ownPage(userId)
        : ((this.brave.getContext(userId)?.pages?.() ?? []) as any[]).filter((p) => !p.isClosed())[index];
    if (!page) throw new BrowserError("NO_ACTIVE_TAB", "No tengo ninguna pestaña mía abierta para cerrar.");
    await page.close();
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
    const page = await this.currentPage(userId);
    if (!(await page.goBack({ waitUntil: "domcontentloaded" }))) throw new BrowserError("NO_HISTORY", "No hay una página anterior.");
  }
  async goForward(userId: string): Promise<void> {
    const page = await this.currentPage(userId);
    if (!(await page.goForward({ waitUntil: "domcontentloaded" }))) throw new BrowserError("NO_HISTORY", "No hay una página siguiente.");
  }
  async reload(userId: string): Promise<void> {
    const page = await this.currentPage(userId);
    await page.reload({ waitUntil: "domcontentloaded" });
  }

  async getPageTitle(userId: string): Promise<string> {
    const page = await this.currentPage(userId);
    return page.title();
  }

  async getPageText(userId: string): Promise<string> {
    const page = await this.currentPage(userId);
    // What the user sees, without scripts, styles or hidden text
    const text: string = await page.evaluate("document.body ? document.body.innerText : ''");
    return text.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim().slice(0, 8000);
  }

  async getCurrentUrl(userId: string): Promise<string> {
    const page = await this.currentPage(userId);
    return page.url();
  }

  async click(userId: string, selector: string): Promise<void> {
    const page = await this.currentPage(userId);
    await page.click(selector, ACTION).catch(() => {
      throw new BrowserError("ELEMENT_NOT_FOUND", "No encontré ese botón o enlace en la página, o no se puede pulsar.");
    });
  }

  async fill(userId: string, selector: string, value: string): Promise<void> {
    const page = await this.currentPage(userId);
    const field = page.locator(selector).first();
    const info = await field
      .evaluate((el: any) => ({ type: el.type || "", autocomplete: el.getAttribute("autocomplete") || "", names: [el.name || "", el.getAttribute("aria-label") || "", el.placeholder || ""] }), undefined, ACTION)
      .catch(() => {
        throw new BrowserError("FIELD_NOT_FOUND", "No encontré ese campo en la página.");
      });
    if (isSensitiveField({ index: 0, tag: "", visible: true, disabled: false, options: [], ...info })) {
      throw new BrowserError("SENSITIVE_FIELD", "No escribo contraseñas ni datos de tarjetas.");
    }
    await field.fill(value, ACTION);
    const actual: string = await field.inputValue(ACTION).catch(() => field.innerText(ACTION));
    if (textKey(actual) !== textKey(value)) throw new BrowserError("FIELD_NOT_FILLED", "El campo no aceptó el texto.");
  }

  async selectOption(userId: string, selector: string, value: string): Promise<void> {
    const page = await this.currentPage(userId);
    await page.selectOption(selector, value, ACTION);
  }

  /** Fills fields by their visible name and checks them. Writes nothing if one of them does not exist. */
  async fillForm(userId: string, fields: Record<string, string>): Promise<FilledField[]> {
    const page = await this.currentPage(userId);
    this.lastForms.delete(userId);
    const { filled, lastIndex } = await fillFields(page, fields);
    this.lastForms.set(userId, { page, url: page.url(), field: lastIndex });
    return filled;
  }

  /** Sends the form filled with fillForm. Resolves only if the page confirms it by changing. */
  async submitForm(userId: string): Promise<BrowserPageInfo> {
    const form = this.lastForms.get(userId);
    if (!form || form.page.isClosed() || form.page.url() !== form.url) {
      throw new BrowserError("NO_FORM", "No tengo ningún formulario rellenado para enviar.");
    }
    await submitFormOf(form.page, form.field, (check) => waitUntil(check, 10_000));
    this.lastForms.delete(userId);
    return { url: form.page.url(), title: await form.page.title().catch(() => "") };
  }

  async scroll(userId: string, deltaY = 300): Promise<void> {
    const page = await this.currentPage(userId);
    await page.evaluate(`window.scrollBy(0, ${Number(deltaY) || 0})`);
  }

  async extractLinks(userId: string): Promise<Array<{ text: string; href: string }>> {
    const page = await this.currentPage(userId);
    return page.evaluate(`Array.from(document.querySelectorAll("a")).slice(0, 20).map(function (a) { return { text: (a.textContent || "").trim().slice(0, 80), href: a.href }; })`);
  }

  async takeScreenshot(userId: string): Promise<Uint8Array> {
    const page = await this.currentPage(userId);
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
            .replace(/^[([\d)\]▶\s]+/, "")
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

  /** Tab with a YouTube video, preferring the one that is playing. Never opens anything. */
  private async findVideoPage(userId: string): Promise<any | null> {
    if (!(await this.brave.connectIfRunning(userId))) return null;
    const pages: any[] = (this.brave.getContext(userId)?.pages?.() ?? []).filter((p: any) => !p.isClosed() && isYouTubeWatch(p.url()));
    for (const page of pages) if (await this.isVideoPlaying(page)) return page;
    return pages[0] ?? null;
  }

  private async isVideoPlaying(page: any): Promise<boolean> {
    return Boolean(
      await page.evaluate(`(() => { var v = document.querySelector("video"); return !!v && !v.paused && !v.ended; })()`).catch(() => false),
    );
  }

  /** Opens a video and returns only once it is really advancing. */
  private async playVideo(page: any, href: string, fallbackTitle: string): Promise<BrowserPageInfo> {
    await gotoOrFail(page, href);
    let last = -1;
    const playing = await waitUntil(async () => {
      const time: number = await page.evaluate(`(() => {
        var v = document.querySelector("video");
        if (!v) return -1;
        if (v.paused) { v.play().catch(function () {}); return -1; }
        return v.currentTime;
      })()`);
      const advancing = last >= 0 && time > last;
      last = time;
      return advancing;
    }, 12_000, 500);
    const title = (await this.extractVideoTitle(page)) || fallbackTitle;
    if (!playing) throw new BrowserError("PLAYBACK_NOT_CONFIRMED", `Abrí "${title}" en YouTube, pero no pude confirmar que esté sonando.`);
    return { url: page.url(), title };
  }

  /** Estado de YouTube sin abrir nada. null si no hay pestaña de YouTube con video. */
  async getYouTubeState(userId: string): Promise<{ isPlaying: boolean; title: string } | null> {
    const page = await this.findVideoPage(userId);
    if (!page) return null;
    const isPlaying = await this.isVideoPlaying(page);
    const title = (await this.extractVideoTitle(page)) || "Video de YouTube";
    return { isPlaying, title };
  }

  /** Siguiente video (botón "siguiente" del reproductor) o anterior (historial). */
  async skipYouTube(userId: string, direction: "next" | "previous"): Promise<BrowserPageInfo | null> {
    const page = await this.findVideoPage(userId);
    if (!page) return null;
    const before: string = page.url();
    if (direction === "next") {
      await page.locator(".ytp-next-button").first().click({ timeout: 4000 }).catch(async () => {
        await page.keyboard?.press("Shift+N").catch(() => {});
      });
    } else {
      await page.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});
    }
    if (!(await waitUntil(async () => page.url() !== before, 5000))) {
      throw new BrowserError("SKIP_NOT_CONFIRMED", "YouTube no cambió de video.");
    }
    if (!isYouTubeWatch(page.url())) throw new BrowserError("SKIP_NOT_CONFIRMED", "No había otro video antes; volví a la página anterior de YouTube.");
    await new Promise((r) => setTimeout(r, 1000)); // the title changes a moment after the address
    const title = (await this.extractVideoTitle(page)) || "Video de YouTube";
    return { url: page.url(), title };
  }

  async playYouTube(userId: string, query: string): Promise<BrowserPageInfo> {
    const cleanQuery = query
      .replace(/^(?:por\s+favor\s+)?(?:me\s+)?(?:puedes?|podr[ií]as?)\s*(?:reproduc(?:ir|e|as)|pon(?:er|me|e)?|cambia(?:r)?\s+(?:la\s+|de\s+)?m[uú]sica(?:\s+(?:a|y\s+pon(?:er)?|por))?|quiero\s+(?:escuchar|oir|ver)|busca(?:r)?|escuchar|oir|toca(?:r)?)\s+/i, "")
      .replace(/^(?:la\s+)?(?:canci[oó]n|cancion|tema|video|m[uú]sica|musica)\s+(?:se\s+llama\s+|de\s+)?/i, "")
      .replace(/\s+(?:en\s+youtube|en\s+brave|en\s+video)$/gi, "")
      .replace(/\s+por\s+favor$/gi, "")
      .trim();

    const searchQuery = cleanQuery || query || "musica";
    const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(searchQuery)}`;

    const page: any = await this.brave.getYouTubePage(userId, searchUrl);
    if (page.url() !== searchUrl) await gotoOrFail(page, searchUrl);

    await page.waitForSelector("a#video-title", { timeout: 8000 }).catch(() => {});
    const found: { title: string; href: string } | null = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll("ytd-video-renderer a#video-title, a#video-title")) as HTMLAnchorElement[];
      const a = links.find((l) => l.href && l.href.includes("/watch") && !l.closest("ytd-ad-slot-renderer"));
      return a ? { title: (a.innerText || a.getAttribute("title") || "").trim(), href: a.href } : null;
    });
    if (!found) throw new BrowserError("NO_RESULTS", `No encontré ningún video de "${searchQuery}" en YouTube.`);
    return this.playVideo(page, found.href, found.title || searchQuery);
  }

  /** Plays, pauses or toggles. Returns whether the video is playing afterwards, read from the page. */
  async togglePlayPauseYouTube(userId: string, play?: boolean): Promise<boolean> {
    const page = await this.findVideoPage(userId);
    if (!page) throw new BrowserError("NO_VIDEO", "No hay ningún video de YouTube abierto.");
    const target = play ?? !(await this.isVideoPlaying(page));
    await page.evaluate(
      `(() => { var v = document.querySelector("video"); if (!v) return; if (${target}) v.play().catch(function () {}); else v.pause(); })()`,
    );
    const reached = await waitUntil(async () => (await this.isVideoPlaying(page)) === target, 2000);
    return reached ? target : !target;
  }

  /** Volume of the video that is already open. False if there is none: it never opens or shows a tab. */
  async setYouTubeVolume(userId: string, volume: number): Promise<boolean> {
    const page = await this.findVideoPage(userId);
    if (!page) return false;
    const level = Math.max(0, Math.min(100, volume)) / 100;
    return Boolean(
      await page.evaluate(
        (l: number) => {
          const v = document.querySelector("video");
          if (!v) return false;
          v.volume = l;
          v.muted = l === 0;
          return Math.abs(v.volume - l) < 0.01;
        },
        level,
      ),
    );
  }

  async inspectYouTube(userId: string): Promise<YouTubeStatusInfo> {
    const page: any = (await this.findVideoPage(userId)) ?? (await this.brave.getYouTubePage(userId));
    const currentUrl = page.url();

    // 1. Si está en una página de video (/watch?v=...)
    if (isYouTubeWatch(currentUrl)) {
      await page.bringToFront().catch(() => {});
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
    if (!hostMatches(currentUrl, "youtube.com")) {
      await gotoOrFail(page, "https://www.youtube.com");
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
    const rawStr = String(option).trim();
    if (!/^\d+$/.test(rawStr)) return this.playYouTube(userId, rawStr);
    const page: any = await this.brave.getYouTubePage(userId);
    const target: { title: string; href: string } | null = await page.evaluate((idx: number) => {
      const links = Array.from(document.querySelectorAll("ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer"))
        .filter((it) => !it.closest("ytd-ad-slot-renderer"))
        .map((it) => it.querySelector("#video-title, #video-title-link") as HTMLAnchorElement | null)
        .map((t) => ({ title: ((t && (t.innerText || t.getAttribute("title"))) || "").trim(), href: (t && (t.href || t.closest("a")?.href)) || "" }))
        .filter((l) => l.href);
      return links[idx] || null;
    }, Number(rawStr) - 1);
    if (!target) throw new BrowserError("NO_RESULTS", `No encontré la opción ${rawStr} en la página de YouTube.`);
    return this.playVideo(page, target.href, target.title || "Video de YouTube");
  }
}
