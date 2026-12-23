// Memory, reminders and notes of the active profile. The engine sends the lists and does the deleting.
import { byId, el, icon } from "./dom.js";

const ANSWER_TIMEOUT_MS = 6000;
const TOPICS = Object.freeze({
  memory: {
    purpose: "Aquí verás lo que EV recuerda de ti.",
    example: "Recuerda que ",
    exampleLabel: "Prueba: «recuerda que prefiero respuestas cortas»",
    one: "este recuerdo",
    count: (n) => (n === 1 ? "1 recuerdo" : `${n} recuerdos`),
  },
  reminders: {
    purpose: "Aquí verás tus recordatorios.",
    example: "Avísame en 20 minutos que ",
    exampleLabel: "Prueba: «avísame en 20 minutos»",
    one: "este recordatorio",
    count: (n) => (n === 1 ? "1 recordatorio" : `${n} recordatorios`),
  },
  notes: {
    purpose: "Aquí verás tus notas.",
    example: "Anota: ",
    exampleLabel: "Prueba: «anota: comprar café»",
    one: "esta nota",
    count: (n) => (n === 1 ? "1 nota" : `${n} notas`),
  },
});
export const LIST_TOPICS = Object.keys(TOPICS);

/** @param {{ send: (action: object) => Promise<{ ok: boolean, error?: string }>, onExample: (text: string) => void, onError: (text: string) => void }} deps */
export function createListView(topic, { send, onExample, onError }) {
  const copy = TOPICS[topic];
  const panel = byId(`panel-${topic}`);
  let timer = null;
  let deleting = null;
  /** The list on screen, or null when there is a message instead. */
  let shown = null;

  function message(text, ...actions) {
    shown = null;
    panel.replaceChildren(el("div", { class: "empty" }, el("p", {}, text), ...actions));
  }

  async function load() {
    clearTimeout(timer);
    if (shown === null) message("Buscando…");
    const result = await send({ type: "query", topic });
    if (!result.ok) return message(result.error, retry());
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (shown === null) message("EV no respondió con tus datos.", retry());
    }, ANSWER_TIMEOUT_MS);
  }
  const retry = () => el("button", { type: "button", class: "btn", onclick: load }, "Buscar otra vez");

  async function remove(item, row) {
    const buttons = row.querySelectorAll("button");
    buttons.forEach((b) => (b.disabled = true));
    deleting = item.id;
    const result = await send({ type: "delete", topic, id: item.id });
    clearTimeout(timer);
    // The list that comes back is the proof: until it arrives nothing is said to be deleted
    if (result.ok) {
      timer = setTimeout(() => {
        if (deleting !== item.id) return;
        deleting = null;
        buttons.forEach((b) => (b.disabled = false));
        onError(`EV no confirmó que borró ${copy.one}.`);
      }, ANSWER_TIMEOUT_MS);
      return;
    }
    deleting = null;
    buttons.forEach((b) => (b.disabled = false));
    onError(result.error);
  }

  function row(item) {
    const node = el("li", { class: "item", "data-id": item.id });
    const ask = () => {
      const keep = el("button", { type: "button", class: "btn small", onclick: () => { rest(); node.querySelector("button")?.focus(); } }, "Conservar");
      node.classList.add("is-asking");
      node.replaceChildren(
        el("p", { class: "item-text" }, item.text),
        el("div", { class: "item-ask", role: "group", "aria-label": `¿Borro ${copy.one}?` },
          el("span", {}, item.shared ? "¿Lo borro para todos?" : `¿Borro ${copy.one}?`),
          keep,
          el("button", { type: "button", class: "btn small danger", onclick: () => remove(item, node) }, "Borrar"),
        ),
      );
      keep.focus();
    };
    const rest = () => {
      node.classList.remove("is-asking");
      node.replaceChildren(
        el("div", { class: "item-main" },
          el("p", { class: "item-text" }, item.text),
          el("p", { class: "item-detail" },
            topic !== "reminders" && el("span", { class: "tag" }, icon(item.shared ? "people" : "lock"), item.shared ? "Para todos" : "Solo tuyo"),
            item.detail && item.detail !== "Compartido" && el("span", {}, item.detail),
          ),
        ),
        el("button", { type: "button", class: "icon-btn quiet", "aria-label": `Borrar: ${item.text.slice(0, 80)}`, title: "Borrar", onclick: ask }, icon("trash")),
      );
    };
    rest();
    return node;
  }

  return {
    load,
    /** The profile changed: nothing of the previous person stays on screen. */
    clear() {
      clearTimeout(timer);
      deleting = null;
      shown = null;
      panel.replaceChildren();
    },
    nobody() {
      this.clear();
      message("Dime quién eres para enseñarte tus cosas.", el("button", { type: "button", class: "example", onclick: () => onExample("Soy ") }, "Prueba: «soy…» y tu nombre"));
    },
    show(items) {
      clearTimeout(timer);
      const key = JSON.stringify(items);
      // Every reply asks for the list again. After a deletion it is always rebuilt: the row waits with its buttons off
      if (deleting === null && key === shown) return;
      const active = document.activeElement;
      const hadFocus = panel.contains(active) || (deleting !== null && active === document.body);
      const focusId = deleting ?? active?.closest(".item")?.dataset.id;
      const scrollTop = panel.querySelector(".scroll")?.scrollTop ?? 0;
      deleting = null;
      if (items.length === 0) {
        message(copy.purpose, el("button", { type: "button", class: "example", onclick: () => onExample(copy.example) }, copy.exampleLabel));
      } else {
        panel.replaceChildren(
          el("div", { class: "scroll", tabindex: "0", role: "region", "aria-label": copy.count(items.length) },
            el("p", { class: "count" }, copy.count(items.length)),
            el("ul", { class: "items" }, ...items.map(row)),
          ),
        );
      }
      shown = key;
      const scroller = panel.querySelector(".scroll");
      if (scroller) scroller.scrollTop = scrollTop;
      if (!hadFocus) return;
      const same = [...panel.querySelectorAll(".item")].find((n) => n.dataset.id === focusId);
      (same?.querySelector("button") ?? scroller ?? panel).focus({ preventScroll: true });
    },
  };
}
