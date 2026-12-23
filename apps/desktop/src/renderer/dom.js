// Small DOM helpers. Text always goes in through textContent, never as HTML.

const SVG = "http://www.w3.org/2000/svg";

export const byId = (id) => document.getElementById(id);

/** el("button", { class: "x", onclick: fn, "aria-label": "…" }, "text", node, null) */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? "" : String(value));
  }
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

/** Icon from the sprite of index.html. */
export function icon(name, size = "small") {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", `ico ${size}`);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

export function setIcon(use, name) {
  use.setAttribute("href", `#i-${name}`);
}

export function setLabel(button, label) {
  button.setAttribute("aria-label", label);
  button.title = label;
}

export const store = {
  get(key) {
    try {
      return window.localStorage.getItem(`ev.${key}`);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      window.localStorage.setItem(`ev.${key}`, value);
    } catch {
      /* Only the preference is lost */
    }
  },
};

const timeFormat = new Intl.DateTimeFormat("es", { hour: "2-digit", minute: "2-digit" });
export const clock = (at) => timeFormat.format(new Date(at));
