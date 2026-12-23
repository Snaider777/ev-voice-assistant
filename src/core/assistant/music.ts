import type { AppConfig } from "../../config/index.js";
import type { Logger } from "../../logging/index.js";
import type { SpotifyNowPlaying, SpotifyPlayer } from "../../tools/browser/spotify.js";
import type { BrowserAutomationService, YouTubeRecommendationItem } from "../../tools/browser/types.js";
import type { MusicIntent } from "../intents/music.js";
import { browserFailureMessage } from "./errors.js";
import type { Action } from "./gate.js";
import type { AssistantEvent, Reply, Turn } from "./types.js";

export interface MusicDeps {
  browser?: BrowserAutomationService;
  config?: AppConfig["music"];
  logger: Logger;
  emit: (event: AssistantEvent) => void;
}

type Platform = "spotify" | "youtube";

const NAMES: Record<MusicIntent["kind"], string> = {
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

const NOTHING_PLAYING = "No hay música sonando ahora.";

/** Spotify and YouTube in the user's browser. Each user has a playlist and a last platform. */
export class MusicController {
  private readonly lastPlatform = new Map<string, Platform>();
  /** Recommendations read to each user, for "pon el mix". */
  private readonly recommendations = new Map<string, YouTubeRecommendationItem[]>();

  constructor(private readonly deps: MusicDeps) {}

  playlistUrl(userId: string): string | null {
    return this.deps.config?.playlists?.[userId] ?? null;
  }

  rememberRecommendations(userId: string, items: YouTubeRecommendationItem[]): void {
    this.recommendations.set(userId, items);
  }

  toAction(intent: MusicIntent): Action {
    return {
      name: NAMES[intent.kind],
      args: intent,
      risk: intent.kind === "now_playing" ? "READ_ONLY" : "LOW",
      question: questionFor(intent),
      run: (turn) => this.run(intent, turn),
    };
  }

  private async run(intent: MusicIntent, turn: Turn): Promise<Reply> {
    const { browser, logger } = this.deps;
    if (!browser) return { text: "No tengo acceso al navegador para la música." };
    try {
      return { text: await this.execute(intent, turn, browser), usedTool: NAMES[intent.kind] };
    } catch (e) {
      logger.warn("Music intent failed", { kind: intent.kind, userId: turn.userId, error: ((e as Error).message ?? "").slice(0, 160) });
      return { text: browserFailureMessage(e) };
    }
  }

  private async execute(intent: MusicIntent, turn: Turn, browser: BrowserAutomationService): Promise<string> {
    const { userId } = turn;
    const spotify = browser.getSpotify?.();
    switch (intent.kind) {
      case "play_playlist":
        return this.playPlaylist(intent.mode, turn, spotify);
      case "play_query": {
        const platform = intent.platform === "default" ? (this.deps.config?.defaultPlatform ?? "spotify") : intent.platform;
        if (platform !== "spotify" || !spotify) return this.playOnYouTube(browser, userId, intent.query);
        this.activity(userId, `Buscando "${intent.query}" en Spotify…`);
        const found = await spotify.playSearch(userId, intent.query);
        if (!found) return this.playOnYouTube(browser, userId, intent.query, "No la encontré en Spotify, así que la puse en YouTube. ");
        this.publish(userId, "spotify", found);
        return `Reproduciendo ${track(found) || `"${found.matched}"`} en Spotify.`;
      }
      case "youtube_option": {
        const mix = (this.recommendations.get(userId) ?? []).findIndex((r) => r.isMix);
        const target = intent.option === "mix" ? Math.max(mix, 0) + 1 : intent.option;
        const video = await browser.playYouTubeOption(userId, target);
        this.publish(userId, "youtube", { title: video.title, isPlaying: true });
        return `Reproduciendo "${video.title}" en YouTube.`;
      }
      case "pause":
      case "resume":
        return this.setPlaying(intent.kind === "resume", userId, browser, spotify);
      case "next":
      case "previous":
        return this.skip(intent.kind, userId, browser, spotify);
      case "shuffle": {
        const now = await spotify?.setShuffle(userId, intent.on);
        if (!now) return "No pude cambiar el aleatorio: abre tu playlist en Spotify o di «pon mi playlist en aleatorio».";
        this.publish(userId, "spotify", now);
        if (now.shuffle === null || isShuffled(now) !== intent.on) return "Intenté cambiar el aleatorio, pero no pude confirmarlo en Spotify.";
        return intent.on ? "Listo, activé el modo aleatorio." : "Listo, quité el aleatorio; sigue en orden.";
      }
      case "now_playing": {
        const { platform, spotify: sp, youtube: yt } = await this.active(userId, browser);
        if (platform === "spotify" && sp?.title) return `${sp.isPlaying ? "Está sonando" : "Está en pausa"} ${track(sp)} en Spotify.`;
        if (platform === "youtube" && yt) return `En YouTube ${yt.isPlaying ? "suena" : "está en pausa"} "${yt.title}".`;
        return NOTHING_PLAYING;
      }
    }
  }

  private async playPlaylist(asked: "shuffle" | "linear" | "default", turn: Turn, spotify?: SpotifyPlayer): Promise<string> {
    const url = this.playlistUrl(turn.userId);
    if (!url || !spotify) {
      return `${turn.profile.displayName}, aún no tienes una playlist de Spotify configurada. Agrégala en config/local.json, en music.playlists.${turn.userId}.`;
    }
    const mode = asked === "default" ? (this.deps.config?.defaultPlaylistMode ?? "shuffle") : asked;
    this.activity(turn.userId, "Abriendo tu playlist en Spotify…");
    const now = await spotify.playPlaylist(turn.userId, url, mode);
    this.publish(turn.userId, "spotify", now);
    const confirmed = mode === "shuffle" ? isShuffled(now) : now.shuffle === "off";
    const order = mode === "shuffle" ? "aleatorio" : "orden";
    const title = track(now);
    return `Listo, puse tu playlist${confirmed ? ` en ${order}` : ""}.${title ? ` Suena ${title}.` : ""}${confirmed ? "" : ` No pude confirmar el modo ${mode === "shuffle" ? "aleatorio" : "en orden"}; revisa el botón de aleatorio en Spotify.`}`;
  }

  private async playOnYouTube(browser: BrowserAutomationService, userId: string, query: string, prefix = ""): Promise<string> {
    this.activity(userId, `Buscando "${query}" en YouTube…`);
    const video = await browser.playYouTube(userId, query);
    this.publish(userId, "youtube", { title: video.title, isPlaying: true });
    return `${prefix}Reproduciendo "${video.title}" en YouTube.`;
  }

  private async setPlaying(play: boolean, userId: string, browser: BrowserAutomationService, spotify?: SpotifyPlayer): Promise<string> {
    const { platform, youtube } = await this.active(userId, browser);
    const failed = `No pude ${play ? "reanudar" : "pausar"} la música en ${platform === "spotify" ? "Spotify" : "YouTube"}.`;
    if (platform === "spotify" && spotify) {
      const now = await spotify.togglePlay(userId, play);
      if (now) this.publish(userId, "spotify", now);
      if (now?.isPlaying !== play) return failed;
      return play ? "Reanudando la música en Spotify." : "Pausé la música en Spotify.";
    }
    if (platform === "youtube") {
      const playing = await browser.togglePlayPauseYouTube(userId, play);
      this.publish(userId, "youtube", { title: youtube?.title ?? "", isPlaying: playing });
      if (playing !== play) return failed;
      return play ? "Reanudando la reproducción en YouTube." : "Pausé la reproducción en YouTube.";
    }
    return play ? "No tengo nada pausado. Di «pon mi playlist» o pídeme una canción." : NOTHING_PLAYING;
  }

  private async skip(direction: "next" | "previous", userId: string, browser: BrowserAutomationService, spotify?: SpotifyPlayer): Promise<string> {
    const { platform } = await this.active(userId, browser);
    if (platform === "spotify" && spotify) {
      const now = await spotify.skip(userId, direction);
      if (!now) return "No pude cambiar de canción en Spotify.";
      this.publish(userId, "spotify", now);
      const title = track(now);
      return `${direction === "next" ? "Siguiente canción" : "Canción anterior"}${title ? `: ${title}` : ""}.`;
    }
    const video = platform === "youtube" ? await browser.skipYouTube?.(userId, direction) : null;
    if (!video) return NOTHING_PLAYING;
    this.publish(userId, "youtube", { title: video.title, isPlaying: true });
    return `${direction === "next" ? "Siguiente" : "Anterior"} en YouTube: "${video.title}".`;
  }

  /** What is playing, or the last platform used. Never opens tabs. */
  private async active(userId: string, browser: BrowserAutomationService) {
    const spotify = (await browser.getSpotify?.().nowPlaying(userId).catch(() => null)) ?? null;
    const youtube = (await browser.getYouTubeState?.(userId).catch(() => null)) ?? null;
    const open = { spotify, youtube };
    const last = this.lastPlatform.get(userId);
    const platform: Platform | null = spotify?.isPlaying
      ? "spotify"
      : youtube?.isPlaying
        ? "youtube"
        : last && open[last]
          ? last
          : spotify
            ? "spotify"
            : youtube
              ? "youtube"
              : null;
    return { platform, spotify, youtube };
  }

  private publish(userId: string, platform: Platform, now: { title: string; artist?: string; isPlaying: boolean; shuffle?: SpotifyNowPlaying["shuffle"] }): void {
    this.lastPlatform.set(userId, platform);
    const shuffle = now.shuffle === "smart" ? "on" : (now.shuffle ?? null);
    this.deps.emit({ type: "nowPlaying", platform, title: now.title, artist: now.artist, isPlaying: now.isPlaying, shuffle, userId });
  }

  private activity(userId: string, text: string): void {
    this.deps.emit({ type: "activity", text, userId });
  }
}

function isShuffled(now: { shuffle?: SpotifyNowPlaying["shuffle"] }): boolean {
  return now.shuffle === "on" || now.shuffle === "smart";
}

function track(now: { title: string; artist?: string }): string {
  if (!now.title) return "";
  return now.artist ? `"${now.title}" de ${now.artist}` : `"${now.title}"`;
}

function questionFor(intent: MusicIntent): string {
  switch (intent.kind) {
    case "play_playlist": return "Voy a poner tu playlist. ¿La pongo?";
    case "play_query": return `Voy a poner "${intent.query}". ¿Lo pongo?`;
    case "youtube_option": return "Voy a poner esa opción en YouTube. ¿La pongo?";
    case "pause": return "Voy a pausar la música. ¿La pauso?";
    case "resume": return "Voy a reanudar la música. ¿Sigo?";
    case "next": return "Voy a pasar a la siguiente canción. ¿Sigo?";
    case "previous": return "Voy a volver a la canción anterior. ¿Sigo?";
    case "shuffle": return `Voy a ${intent.on ? "activar" : "quitar"} el modo aleatorio. ¿Sigo?`;
    case "now_playing": return "¿Reviso qué está sonando?";
  }
}
