// Conversation of the active profile, and the short reply of the compact window.
import { byId, clock, el, icon } from "./dom.js";
import { splitLinks } from "./text.js";

const NEAR_BOTTOM_PX = 60;
const FLAGS = Object.freeze({
  sending: { icon: "dots", text: "Enviando" },
  silent: { icon: "alert", text: "EV no confirmó que lo recibió" },
  failed: { icon: "alert", text: "No le llegó a EV" },
});

/** @param {{ onLink: (url: string) => void, onCopy: (text: string) => void, onRetry: (entry: object) => void, onExample: (text: string) => void, onOpenChat: () => void }} actions */
export function createChatView(actions) {
  const panel = byId("panel-chat");
  const list = el("ol", { class: "chat-list" });
  const writing = el("div", { class: "bubble ev is-writing", "aria-hidden": "true", hidden: true });
  const jump = el("button", { type: "button", class: "btn jump", hidden: true, onclick: () => scrollToEnd() }, "Ir al último mensaje");
  const empty = el(
    "div",
    { class: "empty" },
    el("p", {}, "Aquí verás tu conversación. Al cambiar de perfil se borra de la pantalla."),
    el("button", { type: "button", class: "example", onclick: () => actions.onExample("Busca información sobre ") }, "Prueba: «busca información sobre…»"),
  );
  const scroller = el("div", { class: "scroll", tabindex: "0", role: "log", "aria-label": "Conversación", "aria-live": "off" }, empty, list, writing);
  panel.append(scroller, jump);

  const replyText = byId("replyText");
  const more = byId("replyMore");
  more.addEventListener("click", actions.onOpenChat);
  const nodes = new Map();

  function nearBottom() {
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < NEAR_BOTTOM_PX;
  }
  function scrollToEnd() {
    following = true;
    scroller.scrollTop = scroller.scrollHeight;
    jump.hidden = true;
  }
  /** Follows the conversation only when the user was already reading the end. */
  function keepPlace(change, force = false) {
    const follow = force || nearBottom();
    change();
    if (follow) scrollToEnd();
    else jump.hidden = false;
  }
  let following = true;
  scroller.addEventListener("scroll", () => {
    following = nearBottom();
    if (following) jump.hidden = true;
  });
  // The question card or the music bar can take room from the conversation: the last message stays visible
  new ResizeObserver(() => following && scrollToEnd()).observe(scroller);

  function richText(text) {
    return splitLinks(text).map((part) =>
      part.url
        ? el("a", { href: part.url, class: "link", title: part.url, onclick: (e) => { e.preventDefault(); actions.onLink(part.url); } }, part.label)
        : document.createTextNode(part.text),
    );
  }

  function flagOf(entry) {
    const flag = FLAGS[entry.status];
    if (!flag) return null;
    return el(
      "span",
      { class: `flag ${entry.status}` },
      icon(flag.icon),
      flag.text,
      entry.status !== "sending" && el("button", { type: "button", class: "link-btn", onclick: () => actions.onRetry(entry) }, "Enviar otra vez"),
    );
  }

  function render(entry) {
    const ev = entry.kind === "ev";
    const node = el(
      "li",
      { class: `message ${ev ? "from-ev" : "from-user"}` },
      el("span", { class: "sr-only" }, ev ? "EV: " : "Tú: "),
      el("div", { class: `bubble ${ev ? "ev" : "user"}` }, ...richText(entry.text)),
      el(
        "div",
        { class: "meta" },
        flagOf(entry),
        el("time", {}, clock(entry.at)),
        ev && el("button", { type: "button", class: "mini-btn", "aria-label": "Copiar respuesta", title: "Copiar respuesta", onclick: () => actions.onCopy(entry.text) }, icon("copy")),
      ),
    );
    return node;
  }

  function measureReply() {
    more.hidden = replyText.scrollHeight <= replyText.clientHeight + 2;
  }
  new ResizeObserver(measureReply).observe(replyText);

  return {
    /** Shows the entries of the session: adds, updates and removes only what changed. */
    sync(entries, { force = false } = {}) {
      keepPlace(() => {
        const ids = new Set(entries.map((e) => e.id));
        for (const [id, item] of nodes) {
          if (ids.has(id)) continue;
          item.node.remove();
          nodes.delete(id);
        }
        for (const entry of entries) {
          const item = nodes.get(entry.id);
          if (item && item.status === entry.status) continue;
          const node = render(entry);
          if (item) item.node.replaceWith(node);
          else list.append(node);
          nodes.set(entry.id, { node, status: entry.status });
        }
        empty.hidden = entries.length > 0;
      }, force);
      if (entries.length === 0) jump.hidden = true;
    },
    /** Partial answer. Only visual: screen readers get the final text once. */
    writing(text) {
      if (text === null && writing.hidden) return;
      keepPlace(() => {
        writing.hidden = text === null;
        writing.textContent = text ?? "";
      });
    },
    /** Compact window: up to three lines, and a way to read the rest. */
    short(text, { live = false } = {}) {
      replyText.classList.toggle("is-writing", live);
      replyText.textContent = text;
      if (live) replyText.scrollTop = replyText.scrollHeight;
      measureReply();
    },
    scrollToEnd,
    /** A reply taller than the panel is read from its beginning. */
    revealReply() {
      const last = list.lastElementChild;
      if (!following || !last || last.offsetHeight <= scroller.clientHeight) return;
      following = false;
      scroller.scrollTop = last.offsetTop - list.offsetTop;
      jump.hidden = false;
    },
  };
}
