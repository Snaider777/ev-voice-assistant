// Active profile and the menu to change it. A menu fits any number of people and any length of name.
import { byId, el, icon } from "./dom.js";

const PENDING_MS = 8000;

/** @param {{ onChoose: (user: object) => Promise<boolean>, onError: (text: string) => void, onClose: () => boolean }} deps `onClose` returns true when it moves the focus. */
export function createProfileMenu({ onChoose, onError, onClose }) {
  const button = byId("profileBtn");
  const menu = byId("profileMenu");
  let users = [];
  let activeId = null;
  let pending = null;

  const nameOf = (id) => users.find((u) => u.id === id)?.name ?? (id ? id.charAt(0).toUpperCase() + id.slice(1) : null);

  function render() {
    const name = nameOf(activeId);
    const next = pending && nameOf(pending.id);
    byId("profileName").textContent = next ? `${next}…` : (name ?? "Elige perfil");
    byId("profileInitial").textContent = name ? name.charAt(0).toUpperCase() : "?";
    // The profile is still the previous one until the engine changes it
    if (next) button.title = `Cambiando a ${next}${name ? `; el perfil activo es ${name}` : ""}`;
    else button.title = name ? `Perfil: ${name}. Pulsa para cambiar` : "Elige quién usa EV";
    button.setAttribute("aria-label", button.title);
  }

  function close(focus = true) {
    if (menu.hidden) return false;
    menu.hidden = true;
    button.setAttribute("aria-expanded", "false");
    if (focus) button.focus();
    return onClose();
  }

  async function choose(user) {
    close();
    if (user.id === activeId) return;
    clearTimeout(pending?.timer);
    pending = {
      id: user.id,
      timer: setTimeout(() => {
        pending = null;
        render();
        onError(`EV no confirmó el cambio a ${user.name}.`);
      }, PENDING_MS),
    };
    render();
    if (await onChoose(user)) return;
    clearTimeout(pending?.timer);
    pending = null;
    render();
  }

  function open() {
    const items = users.map((user) =>
      el(
        "button",
        { type: "button", role: "menuitemradio", "aria-checked": String(user.id === activeId), tabindex: "-1", class: "menu-item", onclick: () => choose(user) },
        el("span", { class: "initial", "aria-hidden": "true" }, user.name.charAt(0).toUpperCase()),
        el("span", { class: "menu-label" }, user.name),
        user.id === activeId && icon("check"),
      ),
    );
    menu.replaceChildren(...items);
    menu.hidden = false;
    button.setAttribute("aria-expanded", "true");
    (items[users.findIndex((u) => u.id === activeId)] ?? items[0])?.focus();
  }

  button.addEventListener("click", () => (menu.hidden ? open() : close()));
  button.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" || !menu.hidden) return;
    e.preventDefault();
    open();
  });
  menu.addEventListener("keydown", (e) => {
    const items = [...menu.children];
    const at = items.indexOf(document.activeElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[e.key];
    if (to !== undefined) items[(to + items.length) % items.length]?.focus();
    else if (e.key === "Escape") close();
    else if (e.key !== "Tab" || !close()) return; // Tab goes on from the button, or to the question
    e.preventDefault();
    e.stopPropagation();
  });
  document.addEventListener("pointerdown", (e) => {
    if (!menu.contains(e.target) && !button.contains(e.target)) close(false);
  });

  return {
    close,
    isOpen: () => !menu.hidden,
    nameOf,
    users: () => users,
    setUsers(list) {
      users = list;
      render();
    },
    setActive(id) {
      activeId = id;
      if (pending?.id === id) {
        clearTimeout(pending.timer);
        pending = null;
      }
      render();
    },
    setEnabled(enabled) {
      button.disabled = !enabled;
      if (!enabled) close(false);
    },
  };
}
