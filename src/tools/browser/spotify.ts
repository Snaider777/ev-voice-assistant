import type { BrowserPageLike } from "./controllers/base.js";
import { BrowserError } from "./errors.js";
import { gotoOrFail, hostMatches, waitUntil } from "./navigation.js";

/**
 * Control del reproductor web de Spotify (open.spotify.com) dentro de Brave.
 *
 * No usa la API de Spotify (exige Premium desde 2026): automatiza la página donde el usuario
 * ya tiene su sesión iniciada, igual que se hace con YouTube.
 * Selectores verificados contra el reproductor web real (nov-2026):
 *  - [data-testid='action-bar-row'] [data-testid='play-button']  → reproducir playlist
 *  - [data-testid='tracklist-row'] (primer <button> = "Reproducir <canción>")
 *  - [data-testid='control-button-playpause' | 'control-button-skip-forward' | 'control-button-skip-back']
 *  - [data-testid='now-playing-widget-v2']  → "Título\nArtista"
 *  - Botón aleatorio: sin data-testid; se identifica por aria-label ("…aleatorio…" / "…shuffle…").
 * Los scripts que se evalúan en la página son strings para que el transpilador no inyecte helpers.
 */

export type ShuffleState = "off" | "on" | "smart";

export interface SpotifyNowPlaying {
  title: string;
  artist?: string;
  isPlaying: boolean;
  shuffle: ShuffleState | null;
}

export interface SpotifyBrowserHost {
  getSpotifyPage(userId: string, url?: string): Promise<BrowserPageLike>;
  findPage(userId: string, predicate: (page: BrowserPageLike) => boolean | Promise<boolean>): Promise<BrowserPageLike | null>;
  connectIfRunning(userId: string): Promise<boolean>;
}

export const SPOTIFY_NOT_LOGGED_IN = "SPOTIFY_NOT_LOGGED_IN";
export const SPOTIFY_UI_CHANGED = "SPOTIFY_UI_CHANGED";

function fold(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/**
 * Interpreta el aria-label del botón aleatorio. Spotify muestra la ACCIÓN siguiente:
 *  "Habilitar el Modo aleatorio para X"                → está apagado
 *  "Habilitar el Modo aleatorio inteligente para X"    → aleatorio normal encendido
 *  "Desactivar el Modo aleatorio inteligente para X"   → aleatorio inteligente (o encendido en ciclo de 2 estados)
 *  "Modo aleatorio" (sin verbo)                        → el botón no indica estado → null
 * (etiquetas verificadas en el reproductor web real, nov-2026)
 */
export function parseShuffleLabel(label: string | null | undefined): ShuffleState | null {
  if (!label) return null;
  const l = fold(label);
  if (!/aleatori|shuffle/.test(l)) return null;
  if (!/habilit|activ|enable|disable|turn/.test(l)) return null;
  if (/deshabilit|desactiv|disable/.test(l)) return "smart";
  if (/inteligente|smart/.test(l)) return "on";
  return "off";
}

export function playlistIdFromUrl(url: string): string | null {
  return url.match(/playlist\/([A-Za-z0-9]+)/)?.[1] ?? null;
}

const NOW_PLAYING_SCRIPT = `(() => {
  var w = document.querySelector("[data-testid='now-playing-widget-v2']") || document.querySelector("[data-testid='now-playing-widget']");
  var lines = w ? w.innerText.split(String.fromCharCode(10)).map(function (s) { return s.trim(); }).filter(Boolean) : [];
  var pp = document.querySelector("[data-testid='control-button-playpause']");
  function shuffleLabel(scope) {
    var bs = document.querySelectorAll("[data-testid='" + scope + "'] button");
    for (var i = 0; i < bs.length; i++) {
      var lab = bs[i].getAttribute("aria-label") || "";
      if (/aleatori|shuffle/i.test(lab) && /habilit|activ|enable|disable|turn/i.test(lab)) return lab;
    }
    return null;
  }
  var sh = shuffleLabel("player-controls") || shuffleLabel("action-bar-row");
  return { title: lines[0] || "", artist: lines[1] || "", playLabel: pp ? (pp.getAttribute("aria-label") || "") : "", shuffleLabel: sh };
})()`;

const LOGGED_OUT_SCRIPT = `(() => !!document.querySelector("[data-testid='login-button']") && !document.querySelector("[data-testid='user-widget-link'], [data-testid='user-widget-avatar']"))()`;

/** El botón aleatorio no tiene data-testid; así se evita confundirlo con "Reproducir <playlist aleatoria>". */
const SHUFFLE_SELECTOR = (scope: "action-bar-row" | "player-controls") =>
  `[data-testid='${scope}'] button:not([data-testid])[aria-label*='aleatori' i], [data-testid='${scope}'] button:not([data-testid])[aria-label*='shuffle' i]`;

/** Contrato del reproductor (lo implementan SpotifyController y el mock de tests). */
export interface SpotifyPlayer {
  playPlaylist(userId: string, url: string, mode: "shuffle" | "linear" | "default"): Promise<SpotifyNowPlaying>;
  playSearch(userId: string, query: string): Promise<(SpotifyNowPlaying & { matched: string }) | null>;
  togglePlay(userId: string, play?: boolean): Promise<SpotifyNowPlaying | null>;
  skip(userId: string, direction: "next" | "previous"): Promise<SpotifyNowPlaying | null>;
  setShuffle(userId: string, on: boolean): Promise<SpotifyNowPlaying | null>;
  nowPlaying(userId: string): Promise<SpotifyNowPlaying | null>;
}

export class SpotifyController implements SpotifyPlayer {
  constructor(
    private readonly host: SpotifyBrowserHost,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  private async existingPage(userId: string): Promise<BrowserPageLike | null> {
    if (!(await this.host.connectIfRunning(userId))) return null;
    return this.host.findPage(userId, (p) => hostMatches(p.url(), "open.spotify.com"));
  }

  private async ensureLoggedIn(page: BrowserPageLike): Promise<void> {
    const loggedOut = await page.evaluate<boolean>(LOGGED_OUT_SCRIPT).catch(() => false);
    if (loggedOut) throw new Error(`${SPOTIFY_NOT_LOGGED_IN}: Spotify no tiene sesión iniciada en Brave.`);
  }

  async readNowPlaying(page: BrowserPageLike): Promise<SpotifyNowPlaying> {
    const raw = await page
      .evaluate<{ title: string; artist: string; playLabel: string; shuffleLabel: string | null }>(NOW_PLAYING_SCRIPT)
      .catch(() => ({ title: "", artist: "", playLabel: "", shuffleLabel: null }));
    return {
      title: raw.title,
      artist: raw.artist || undefined,
      isPlaying: /pausar|pause/i.test(raw.playLabel),
      shuffle: parseShuffleLabel(raw.shuffleLabel),
    };
  }

  /** Lleva el botón aleatorio al estado deseado (máx. 4 clics). */
  async setShuffleOnPage(page: BrowserPageLike, on: boolean, scope: "action-bar-row" | "player-controls"): Promise<ShuffleState | null> {
    const btn = page.locator(SHUFFLE_SELECTOR(scope)).first();
    const readLabel = async (): Promise<string | null> => btn.getAttribute("aria-label", { timeout: 4000 }).catch(() => null);
    let prev: ShuffleState | null = null;
    for (let i = 0; i < 4; i++) {
      const label = await readLabel();
      const state = parseShuffleLabel(label);
      if (state === null) return null;
      if (!on && state === "off") return state;
      if (on && state === "on") return state;
      if (on && state === "smart" && prev === "off") return "on"; // cuenta sin aleatorio inteligente (2 estados)
      prev = state;
      await btn.click({ timeout: 4000 });
      // La etiqueta tarda en actualizarse: esperar el cambio (máx. 3 s) antes del siguiente clic
      for (let waited = 0; waited < 3000; waited += 250) {
        await this.sleep(250);
        if ((await readLabel()) !== label) break;
      }
    }
    return parseShuffleLabel(await readLabel());
  }

  /** Plays a track row. Its button pauses when the song is already playing, so it is read before clicking. */
  private async playRow(row: any): Promise<void> {
    await row.hover().catch(() => {});
    const button = row.locator("button").first();
    const label = (await button.getAttribute("aria-label", { timeout: 4000 }).catch(() => "")) ?? "";
    if (!/pausar|pause/i.test(label)) await button.click({ timeout: 5000 });
  }

  /** Waits until the player says it is playing (and that song, if given). */
  private confirmPlaying(page: BrowserPageLike, rowText = ""): Promise<SpotifyNowPlaying | null> {
    return waitUntil(
      async () => {
        const np = await this.readNowPlaying(page);
        const sameSong = !rowText || (np.title !== "" && fold(rowText).includes(fold(np.title)));
        return np.isPlaying && sameSong ? np : null;
      },
      6000,
      400,
      this.sleep,
    );
  }

  /** Reproduce una playlist. mode: shuffle = aleatorio, linear = en orden desde la 1ª, default = como esté. */
  async playPlaylist(userId: string, url: string, mode: "shuffle" | "linear" | "default"): Promise<SpotifyNowPlaying> {
    const page = await this.host.getSpotifyPage(userId, url);
    const id = playlistIdFromUrl(url);
    if (id && !page.url().includes(id)) await gotoOrFail(page, url);
    const playSel = "[data-testid='action-bar-row'] [data-testid='play-button']";
    try {
      await page.waitForSelector(playSel, { timeout: 15000 });
    } catch {
      await this.ensureLoggedIn(page);
      throw new Error(`${SPOTIFY_UI_CHANGED}: no encontré el botón de reproducir de la playlist.`);
    }
    await this.ensureLoggedIn(page);
    const playBtn = page.locator(playSel).first();
    const alreadyPlaying = /pausar|pause/i.test((await playBtn.getAttribute("aria-label").catch(() => "")) ?? "");

    if (mode === "linear") {
      await this.setShuffleOnPage(page, false, "action-bar-row");
      const firstRow = page.locator("[data-testid='tracklist-row']").first();
      await firstRow.waitFor({ timeout: 10000 });
      await this.playRow(firstRow);
    } else {
      if (mode === "shuffle") await this.setShuffleOnPage(page, true, "action-bar-row");
      if (!alreadyPlaying) await playBtn.click({ timeout: 5000 });
      if (mode === "shuffle") {
        // Con aleatorio activo, saltar una vez para empezar en una canción al azar (no reanudar la misma)
        await this.sleep(900);
        await page.locator("[data-testid='control-button-skip-forward']").first().click({ timeout: 4000 }).catch(() => {});
      }
    }
    await this.sleep(1600);
    const np = await this.confirmPlaying(page);
    if (!np) throw new BrowserError("PLAYBACK_NOT_CONFIRMED", "Abrí tu playlist en Spotify, pero no pude confirmar que esté sonando.");
    return np;
  }

  /** Busca una canción y reproduce el primer resultado. null si Spotify no encontró nada. */
  async playSearch(userId: string, query: string): Promise<(SpotifyNowPlaying & { matched: string }) | null> {
    const page = await this.host.getSpotifyPage(userId);
    await gotoOrFail(page, `https://open.spotify.com/search/${encodeURIComponent(query)}/tracks`);
    const row = page.locator("[data-testid='tracklist-row']").first();
    try {
      await row.waitFor({ timeout: 10000 });
    } catch {
      await this.ensureLoggedIn(page);
      return null;
    }
    await this.ensureLoggedIn(page);
    const rowText: string = await row.innerText().catch(() => "");
    const parts = rowText.split("\n").map((s) => s.trim()).filter(Boolean);
    const matchedTitle = parts[1] ?? query;
    const matchedArtist = parts[2];
    await this.playRow(row);
    let np = await this.confirmPlaying(page, rowText);
    if (!np) {
      await this.playRow(row);
      np = await this.confirmPlaying(page, rowText);
    }
    if (!np) throw new BrowserError("PLAYBACK_NOT_CONFIRMED", `Encontré "${matchedTitle}" en Spotify, pero no pude confirmar que esté sonando.`);
    return {
      ...np,
      title: np.title || matchedTitle,
      artist: np.artist ?? matchedArtist,
      matched: matchedArtist ? `${matchedTitle} — ${matchedArtist}` : matchedTitle,
    };
  }

  /** play=true reanuda, false pausa, undefined alterna. null si no hay pestaña de Spotify. */
  async togglePlay(userId: string, play?: boolean): Promise<SpotifyNowPlaying | null> {
    const page = await this.existingPage(userId);
    if (!page) return null;
    const before = await this.readNowPlaying(page);
    if (play === undefined || before.isPlaying !== play) {
      await page.locator("[data-testid='control-button-playpause']").first().click({ timeout: 4000 });
      const target = play ?? !before.isPlaying;
      await waitUntil(async () => (await this.readNowPlaying(page)).isPlaying === target, 2500, 300, this.sleep);
    }
    return this.readNowPlaying(page);
  }

  async skip(userId: string, direction: "next" | "previous"): Promise<SpotifyNowPlaying | null> {
    const page = await this.existingPage(userId);
    if (!page) return null;
    const sel = direction === "next" ? "control-button-skip-forward" : "control-button-skip-back";
    await page.locator(`[data-testid='${sel}']`).first().click({ timeout: 4000 });
    await this.sleep(1200);
    return this.readNowPlaying(page);
  }

  async setShuffle(userId: string, on: boolean): Promise<SpotifyNowPlaying | null> {
    const page = await this.existingPage(userId);
    if (!page) return null;
    let result = await this.setShuffleOnPage(page, on, "player-controls");
    if (result === null) result = await this.setShuffleOnPage(page, on, "action-bar-row");
    if (result === null) return null; // ni el reproductor ni la página indican el estado
    return this.readNowPlaying(page);
  }

  /** Estado actual sin abrir nada. null si no hay pestaña de Spotify. */
  async nowPlaying(userId: string): Promise<SpotifyNowPlaying | null> {
    const page = await this.existingPage(userId);
    if (!page) return null;
    return this.readNowPlaying(page);
  }
}
