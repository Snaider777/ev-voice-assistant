// What is playing, with its controls. Only appears when something has played.
import { byId, el, icon } from "./dom.js";

const PLATFORM = Object.freeze({ spotify: "Spotify", youtube: "YouTube" });

export function createMusicView({ onCommand }) {
  const bar = byId("music");
  const control = (name, label, command, pressed) =>
    el("button", { type: "button", class: "icon-btn quiet", "aria-label": label, title: label, "aria-pressed": pressed, onclick: () => onCommand(command) }, icon(name));

  return {
    render(track) {
      bar.hidden = !track;
      if (!track) return bar.replaceChildren();
      const focused = document.activeElement?.closest?.("#music") ? document.activeElement.getAttribute("aria-label") : null;
      const where = `${track.artist ? `${track.artist}, ` : ""}${PLATFORM[track.platform]}`;
      const parts = [
        el("div", { class: "music-text" }, el("p", { class: "music-title", title: track.title }, track.title), el("p", { class: "music-artist" }, track.isPlaying ? where : `En pausa. ${where}`)),
        track.platform === "spotify" && control("shuffle", track.shuffle === "on" ? "Quitar el modo aleatorio" : "Poner en modo aleatorio", track.shuffle === "on" ? "quita el aleatorio" : "activa el aleatorio", String(track.shuffle === "on")),
        control("prev", "Canción anterior", "canción anterior"),
        track.isPlaying ? control("pause", "Pausar la música", "pausa la música") : control("play", "Reanudar la música", "reanuda la música"),
        control("next", "Siguiente canción", "siguiente canción"),
      ];
      bar.replaceChildren(...parts.filter(Boolean));
      if (focused) [...bar.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === focused)?.focus();
    },
  };
}
