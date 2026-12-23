// Command palette (Ctrl+K): sentences for EV and actions of the window, found by typing.
import { byId, el, icon } from "./dom.js";
import { COMMAND_GROUPS } from "./commands.js";
import { hasPlaceholder, normalize } from "./text.js";

/** @param {{ actions: () => Array<{ text: string, icon?: string, run: () => void }>, onSentence: (item: { text: string, example?: boolean }, send: boolean) => void, onClose: () => void }} deps */
export function createPalette({ actions, onSentence, onClose }) {
  const scrim = byId("palette");
  let options = [];
  let index = 0;
  let opener = null;

  const input = el("input", { type: "text", class: "palette-input", role: "combobox", "aria-expanded": "true", "aria-controls": "paletteList", "aria-autocomplete": "list", "aria-label": "Buscar una orden", placeholder: "¿Qué quieres hacer?", spellcheck: "false", maxlength: "100" });
  const list = el("div", { class: "palette-list", id: "paletteList", role: "listbox", "aria-label": "Órdenes" });
  const none = el("p", { class: "palette-none", role: "status", hidden: true }, "No encontré esa orden. Escríbesela a EV con tus palabras.");
  const box = el("div", { class: "palette", role: "dialog", "aria-modal": "true", "aria-label": "Buscar una orden" },
    el("div", { class: "palette-top" }, icon("search"), input, el("button", { type: "button", class: "win-btn", "aria-label": "Cerrar", title: "Cerrar (Esc)", onclick: () => close() }, icon("close"))),
    list,
    none,
  );
  scrim.append(box);

  function groups() {
    const sentences = COMMAND_GROUPS.map((group) => ({
      title: group.title,
      items: group.items.map((item) => ({ text: item.text, run: () => onSentence(item, !item.review && !hasPlaceholder(item.text)) })),
    }));
    return [...sentences.slice(0, 1), { title: "Esta ventana", items: actions() }, ...sentences.slice(1)];
  }

  function label(text) {
    return text.split(/(<[^<>]+>)/).filter(Boolean).map((part) => (hasPlaceholder(part) ? el("span", { class: "gap" }, part.slice(1, -1)) : part));
  }

  function select(next) {
    options[index]?.node.setAttribute("aria-selected", "false");
    index = options.length ? (next + options.length) % options.length : 0;
    const node = options[index]?.node;
    node?.setAttribute("aria-selected", "true");
    node?.scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", node?.id ?? "");
  }

  function run(option) {
    close();
    option.item.run();
  }

  function render() {
    const words = normalize(input.value).split(" ").filter(Boolean);
    options = [];
    const sections = [];
    for (const group of groups()) {
      const found = group.items.filter((item) => {
        const text = normalize(`${group.title} ${item.text}`);
        return words.every((w) => text.includes(w));
      });
      if (!found.length) continue;
      const nodes = found.map((item) => {
        const node = el("div", { class: "option", role: "option", id: `option-${options.length}`, "aria-selected": "false" }, item.icon && icon(item.icon), el("span", {}, ...label(item.text)));
        const option = { item, node };
        node.addEventListener("click", () => run(option));
        options.push(option);
        return node;
      });
      sections.push(el("div", { role: "group", "aria-label": group.title }, el("p", { class: "option-group" }, group.title), ...nodes));
    }
    list.replaceChildren(...sections);
    list.scrollTop = 0;
    none.hidden = options.length > 0;
    select(0);
  }

  function open() {
    if (!scrim.hidden) return;
    opener = document.activeElement;
    input.value = "";
    scrim.hidden = false;
    render();
    input.focus();
  }

  function close(restore = true) {
    if (scrim.hidden) return;
    scrim.hidden = true;
    // What opened it may have left meanwhile, like the button of a question already answered
    if (restore) (opener?.isConnected && opener !== document.body ? opener : byId("input")).focus();
    onClose();
  }

  input.addEventListener("input", render);
  scrim.addEventListener("pointerdown", (e) => {
    if (e.target === scrim) close();
  });
  // A click on a title would leave the focus outside, and Esc would reach the question behind
  box.addEventListener("mousedown", (e) => {
    if (e.target !== input) e.preventDefault();
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") select(index + 1);
    else if (e.key === "ArrowUp") select(index - 1);
    else if (e.key === "Escape") close();
    else if (e.key === "Enter" && e.target === input) {
      if (options[index]) run(options[index]);
    } else if (e.key === "Tab") (e.target === input ? box.querySelector(".win-btn") : input).focus(); // Focus stays inside
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  return { open, close, isOpen: () => !scrim.hidden, toggle: () => (scrim.hidden ? open() : close()) };
}
