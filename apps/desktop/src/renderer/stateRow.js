// Says in words what EV is doing. The avatar shows the same state, never on its own.
import { byId, setIcon } from "./dom.js";
import { isUnderWay } from "./text.js";

const DETAIL_MS = 6000;
const STATES = Object.freeze({
  idle: { icon: "ready", text: "En espera" },
  listening: { icon: "mic", text: "Te escucho" },
  processing: { icon: "dots", text: "Pensando" },
  executing: { icon: "gear", text: "Trabajando en ello" },
  speaking: { icon: "voice", text: "Hablando" },
  paused: { icon: "mic-off", text: "Escucha en pausa" },
});
const ASKING = Object.freeze({ icon: "alert", text: "Espero tu respuesta" });
const CONNECTIONS = Object.freeze({
  connecting: { icon: "dots", text: "Conectando con EV" },
  offline: { icon: "unplug", text: "EV está cerrado" },
  blocked: { icon: "unplug", text: "No puedo conectar con EV" },
});

export function createStateRow() {
  const app = byId("app");
  let timer = null;

  function clearActivity() {
    clearTimeout(timer);
    timer = null;
    setDetail("");
  }

  function setDetail(text) {
    byId("stateDetail").textContent = text;
    byId("stateDetail").title = text;
  }

  return {
    render({ connection, reason, state, voice, asking, busy }) {
      const waiting = asking && (state === "idle" || state === "listening");
      const shown = connection !== "online" ? CONNECTIONS[connection] : waiting ? ASKING : STATES[state];
      app.dataset.connection = connection;
      app.dataset.state = connection === "online" ? state : "offline";
      setIcon(byId("stateIcon"), shown.icon);
      byId("stateText").textContent = connection === "offline" && reason === "silent" ? "EV no responde" : shown.text;
      if (timer && !busy && isUnderWay(byId("stateDetail").textContent)) clearActivity(); // It finished with the turn
      if (timer) return;
      const resting = connection === "online" && !waiting && (state === "idle" || state === "paused");
      setDetail(resting && voice?.loading ? "Cargando la voz" : resting && voice?.ready ? "di «Oye EV»" : "");
    },
    /** What EV is doing right now: "Abriendo Spotify". Goes away by itself. */
    activity(text, onEnd) {
      clearTimeout(timer);
      setDetail(text);
      timer = setTimeout(() => {
        timer = null;
        onEnd();
      }, DETAIL_MS);
    },
    clearActivity,
  };
}
