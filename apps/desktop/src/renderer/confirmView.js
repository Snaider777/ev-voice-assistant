// Question that waits for a yes or a no, with the time left. The engine decides; this only sends the answer.
import { byId, el, icon } from "./dom.js";
import { confirmLabels, remaining } from "./text.js";

const TICK_MS = 1000;

/** @param {{ onAnswer: (id: string, accept: boolean) => Promise<boolean>, isTyping: () => boolean, onClose: (reason: string) => void }} deps */
export function createConfirmView({ onAnswer, isTyping, onClose }) {
  const card = byId("confirm");
  let current = null;
  let timer = null;

  function close(reason) {
    clearInterval(timer);
    if (!current) return;
    const hadFocus = card.contains(document.activeElement);
    current = null;
    card.hidden = true;
    card.replaceChildren();
    onClose(reason, hadFocus);
  }

  async function answer(accept) {
    if (!current || current.sent) return;
    const { id, buttons } = current;
    current.sent = true;
    const focused = buttons.find((b) => b === document.activeElement);
    buttons.forEach((b) => (b.disabled = true)); // The browser takes the focus away from a disabled button
    if (await onAnswer(id, accept)) {
      if (focused) byId("input").focus();
      return;
    }
    if (current?.id !== id) return;
    current.sent = false;
    buttons.forEach((b) => (b.disabled = false));
    focused?.focus();
  }

  function show({ id, message, expiresAt }) {
    if (current?.id === id) return;
    clearInterval(timer);
    const labels = confirmLabels(message);
    const total = Math.max(1, expiresAt - Date.now());
    const left = el("span", { class: "time-left" });
    const bar = el("span", { class: "timer-bar" });
    const cancel = el("button", { type: "button", class: "btn", onclick: () => answer(false) }, labels.cancel);
    const accept = el("button", { type: "button", class: `btn ${labels.destructive ? "danger" : "primary"}`, onclick: () => answer(true) }, labels.accept);
    card.replaceChildren(
      el("p", { class: "confirm-text", id: "confirmText" }, icon("alert"), el("span", {}, message)),
      el("div", { class: "timer", "aria-hidden": "true" }, bar),
      el("div", { class: "confirm-actions" }, left, cancel, accept),
    );
    card.setAttribute("aria-describedby", "confirmText");
    card.hidden = false;
    current = { id, cancel, buttons: [cancel, accept], sent: false };
    const tick = () => {
      const ms = expiresAt - Date.now();
      left.textContent = `Quedan ${remaining(ms)}`;
      bar.style.transform = `scaleX(${Math.max(0, Math.min(1, ms / total))})`;
      if (ms <= 0) close(current.sent ? "answered" : "expired");
    };
    tick();
    timer = setInterval(tick, TICK_MS);
    if (!isTyping()) cancel.focus();
  }

  return {
    update: (pending) => (pending ? show(pending) : close("answered")),
    isOpen: () => current !== null,
    isAsking: (id) => current?.id === id,
    /** Moves to the safe button. False when there is no question, or the user is in the middle of a sentence. */
    focus() {
      if (!current || isTyping()) return false;
      current.cancel.focus();
      return true;
    },
    /** False when there is nothing to cancel, also when the answer is already on its way. */
    cancel() {
      if (!current || current.sent) return false;
      void answer(false);
      return true;
    },
    drop: () => close("dropped"),
  };
}
