import { describe, it, expect, vi } from "vitest";
import { parseShuffleLabel, playlistIdFromUrl, SpotifyController } from "../../src/tools/browser/spotify.js";

describe("parseShuffleLabel — etiquetas reales del reproductor web (nov-2026)", () => {
  it.each([
    ["Habilitar el Modo aleatorio para Tu y yo💜💚", "off"],
    ["Habilitar el Modo aleatorio inteligente para Tu y yo💜💚", "on"],
    ["Desactivar el Modo aleatorio inteligente para Tu y yo💜💚", "smart"],
    ["Enable shuffle for My Playlist", "off"],
    ["Enable Smart Shuffle for My Playlist", "on"],
    ["Disable Shuffle for My Playlist", "smart"],
  ])("%s → %s", (label, state) => {
    expect(parseShuffleLabel(label)).toBe(state);
  });

  it("etiquetas sin estado o ajenas devuelven null", () => {
    expect(parseShuffleLabel("Modo aleatorio")).toBeNull();
    expect(parseShuffleLabel("Siguiente")).toBeNull();
    expect(parseShuffleLabel(null)).toBeNull();
  });
});

describe("playlistIdFromUrl", () => {
  it("extrae el id de la playlist", () => {
    expect(playlistIdFromUrl("https://open.spotify.com/playlist/0AbCdEfGhIjKlMnOpQrStU?si=abc")).toBe("0AbCdEfGhIjKlMnOpQrStU");
    expect(playlistIdFromUrl("https://open.spotify.com/")).toBeNull();
  });
});

describe("SpotifyController.setShuffleOnPage", () => {
  /** Botón falso con el ciclo real: apagado → normal → inteligente → apagado. Actualiza la etiqueta con retraso. */
  function fakePage(initial: "off" | "on" | "smart", lagReads = 1) {
    const labels = {
      off: "Habilitar el Modo aleatorio para X",
      on: "Habilitar el Modo aleatorio inteligente para X",
      smart: "Desactivar el Modo aleatorio inteligente para X",
    };
    const next = { off: "on", on: "smart", smart: "off" } as const;
    let state: "off" | "on" | "smart" = initial;
    let pending: { to: "off" | "on" | "smart"; reads: number } | null = null;
    const clicks = { n: 0 };
    const btn = {
      first: () => btn,
      getAttribute: vi.fn(async () => {
        if (pending) {
          if (pending.reads <= 0) { state = pending.to; pending = null; } else pending.reads--;
        }
        return labels[state];
      }),
      click: vi.fn(async () => {
        clicks.n++;
        const from = pending ? pending.to : state;
        pending = { to: next[from], reads: lagReads };
      }),
    };
    return { page: { locator: () => btn } as never, clicks, getState: () => (pending ? pending.to : state) };
  }
  const ctrl = new SpotifyController({} as never, async () => {});

  it("apaga el aleatorio aunque la etiqueta tarde en actualizarse", async () => {
    const f = fakePage("on", 2);
    expect(await ctrl.setShuffleOnPage(f.page, false, "action-bar-row")).toBe("off");
    expect(f.getState()).toBe("off");
    expect(f.clicks.n).toBe(2);
  });

  it("enciende el aleatorio normal (no el inteligente) desde apagado", async () => {
    const f = fakePage("off", 1);
    expect(await ctrl.setShuffleOnPage(f.page, true, "action-bar-row")).toBe("on");
    expect(f.getState()).toBe("on");
    expect(f.clicks.n).toBe(1);
  });

  it("desde aleatorio inteligente llega a normal", async () => {
    const f = fakePage("smart", 1);
    expect(await ctrl.setShuffleOnPage(f.page, true, "action-bar-row")).toBe("on");
    expect(f.getState()).toBe("on");
  });

  it("no hace clics si ya está en el estado pedido", async () => {
    const f = fakePage("off", 0);
    expect(await ctrl.setShuffleOnPage(f.page, false, "player-controls")).toBe("off");
    expect(f.clicks.n).toBe(0);
  });
});

describe("SpotifyController.playSearch", () => {
  /** Search page where the row button toggles: it pauses the song that is already playing. */
  function searchPage(opts: { playing: string; works?: boolean }) {
    const state = { title: opts.playing, isPlaying: opts.playing !== "" };
    const button = {
      first: () => button,
      getAttribute: async () => (state.isPlaying && state.title === "Lofi" ? "Pausar Lofi" : "Reproducir Lofi"),
      click: vi.fn(async () => {
        if (opts.works === false) return;
        state.isPlaying = !(state.isPlaying && state.title === "Lofi");
        state.title = "Lofi";
      }),
    };
    const row = { first: () => row, waitFor: async () => {}, hover: async () => {}, innerText: async () => "1\nLofi\nArtista", locator: () => button };
    const page = {
      url: () => "https://open.spotify.com/",
      goto: async () => ({ status: () => 200 }),
      locator: () => row,
      evaluate: async (script: string) =>
        script.includes("login-button") ? false : { title: state.title, artist: "Artista", playLabel: state.isPlaying ? "Pausar" : "Reproducir", shuffleLabel: null },
    };
    return { ctrl: new SpotifyController({ getSpotifyPage: async () => page } as never, async () => {}), state, button };
  }

  it("does not pause the song that is already playing", async () => {
    const f = searchPage({ playing: "Lofi" });
    expect(await f.ctrl.playSearch("alex", "Lofi")).toMatchObject({ title: "Lofi", isPlaying: true });
    expect(f.button.click).not.toHaveBeenCalled();
  });

  it("starts it when another song is playing", async () => {
    const f = searchPage({ playing: "Otra" });
    expect(await f.ctrl.playSearch("alex", "Lofi")).toMatchObject({ title: "Lofi", isPlaying: true });
    expect(f.button.click).toHaveBeenCalledTimes(1);
  });

  it("says so when the requested song never starts", async () => {
    await expect(searchPage({ playing: "Otra", works: false }).ctrl.playSearch("alex", "Lofi")).rejects.toThrow(/PLAYBACK_NOT_CONFIRMED/);
  });
});
