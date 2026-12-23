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
const CALLED = Object.freeze({ icon: "mic", text: "Te escucho" });
/** What happens with the sentence being heard. The words never arrive here. */
const HEARING = Object.freeze({
  voice: { text: "te oigo", ms: 3000 },
  called: { text: "", ms: 5000 },
  missed: { text: "Te oí, pero no «Oye EV»", ms: 5000 },
  over: { text: "No te entendí mientras hablaba", ms: 5000 },
});
const CONNECTIONS = Object.freeze({
  connecting: { icon: "dots", text: "Conectando con EV" },
  offline: { icon: "unplug", text: "EV está cerrado" },
  blocked: { icon: "unplug", text: "No puedo conectar con EV" },
});

export function createStateRow() {
  const app = byId("app");
  let timer = null;
  let hearing = null;
  let hearingTimer = null;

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
    /** Shows it for a moment and then calls onChange, which draws the row again. */
    hear(state, onChange) {
      clearTimeout(hearingTimer);
      hearing = HEARING[state] ? state : null;
      if (hearing) {
        hearingTimer = setTimeout(() => {
          hearing = null;
          onChange();
        }, HEARING[hearing].ms);
      }
      onChange();
    },
    isCalled: () => hearing === "called",
    render({ connection, reason, state, voice, asking, busy }) {
      const waiting = asking && (state === "idle" || state === "listening");
      const quiet = connection === "online" && !waiting && state === "idle";
      const shown = connection !== "online" ? CONNECTIONS[connection] : waiting ? ASKING : quiet && hearing === "called" ? CALLED : STATES[state];
      app.dataset.connection = connection;
      app.dataset.state = connection !== "online" ? "offline" : shown === CALLED ? "listening" : state;
      setIcon(byId("stateIcon"), shown.icon);
      byId("stateText").textContent = connection === "offline" && reason === "silent" ? "EV no responde" : shown.text;
      if (timer && !busy && isUnderWay(byId("stateDetail").textContent)) clearActivity(); // It finished with the turn
      if (timer) return;
      const resting = connection === "online" && !waiting && (state === "idle" || state === "paused");
      if (quiet && hearing) return setDetail(HEARING[hearing].text);
      const mute = quiet && voice?.ready && voice.microphone?.flat;
      setDetail(resting && voice?.loading ? "Cargando la voz" : mute ? "Micrófono en silencio" : resting && voice?.ready ? "di «Oye EV»" : "");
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
