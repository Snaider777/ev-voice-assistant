"use strict";
// Pure parts of the tray menu.

const isListening = (status) => Boolean(status) && status.isListening !== false && status.state !== "paused";

/** Menu item that pauses the microphone. Without a voice there is nothing to pause, and the label says so. */
function listeningItem({ online, status, voice }) {
  const listening = isListening(status);
  const enabled = online && voice?.ready === true;
  if (online && voice && !enabled) return { label: voice.loading ? "Cargando la voz" : "Micrófono no disponible", enabled, listening };
  return { label: listening || !online ? "Pausar la escucha" : "Reanudar la escucha", enabled, listening };
}

/** One item per profile. Electron moves the check mark on a click, before EV changes anything: `redraw` puts it back. */
function profileItems({ users, activeId, redraw, send }) {
  return users.map((user) => ({
    label: user.name,
    type: "checkbox",
    checked: activeId === user.id,
    click: () => {
      redraw();
      return send({ type: "command", text: `soy ${user.name}` });
    },
  }));
}

module.exports = { isListening, listeningItem, profileItems };
