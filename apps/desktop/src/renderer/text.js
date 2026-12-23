// Pure text helpers of the interface. No DOM here, so tests can import them.

/** Same rule as cleanCommand() of main/packets.js, so the screen, the packet and the engine's echo match. */
export const cleanSentence = (text) => text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();

export function normalize(text) {
  return String(text)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[¿?¡!.,;:"“”«»]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Speech uses the pronunciation of a name; the screen shows how it is written. */
export function spokenToWritten(text, users) {
  const fixed = users
    .filter((u) => u.spoken && u.spoken !== u.name)
    .reduce((acc, u) => acc.replace(new RegExp(`(^|[^\\p{L}])${escapeRegExp(u.spoken)}(?![\\p{L}])`, "gu"), (_m, before) => before + u.name), text);
  return fixed.replace(/\bIvi\b/g, "EV");
}

const URL_PATTERN = /https?:\/\/[^\s<>"'«»]+/g;
const MAX_LABEL = 46;

/** Drops the punctuation of the sentence, but keeps a closing bracket that belongs to the address. */
function trimUrl(raw) {
  let url = raw;
  for (;;) {
    const last = url.at(-1);
    const unbalanced = last === ")" && url.split(")").length > url.split("(").length;
    if (!/[.,;:!?\]*]/.test(last ?? "") && !unbalanced) return url;
    url = url.slice(0, -1);
  }
}

/** The label always starts with the real host, so a link cannot pretend to go somewhere else. */
export function linkLabel(url) {
  const { host, pathname, search } = new URL(url);
  const rest = pathname === "/" ? "" : pathname;
  const full = host.replace(/^www\./, "") + rest + search;
  return full.length > MAX_LABEL ? `${full.slice(0, MAX_LABEL - 1)}…` : full;
}

/** "Fuente: https://x.com/a." → [{ text: "Fuente: " }, { url, label }, { text: "." }] */
export function splitLinks(text) {
  const parts = [];
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = trimUrl(match[0]);
    if (!URL.canParse(url)) continue;
    if (match.index > last) parts.push({ text: text.slice(last, match.index) });
    parts.push({ url, label: linkLabel(url) });
    last = match.index + url.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

// "¿Lo borro?" → "Borrar". EV asks with the verb of the action, so the button can repeat it.
const VERBS = {
  abro: "Abrir",
  bajo: "Bajar",
  borro: "Borrar",
  cambio: "Cambiar",
  cierro: "Cerrar",
  copio: "Copiar",
  creo: "Crear",
  elimino: "Eliminar",
  envio: "Enviar",
  guardo: "Guardar",
  mando: "Mandar",
  muestro: "Mostrar",
  muevo: "Mover",
  olvido: "Olvidar",
  pego: "Pegar",
  pulso: "Pulsar",
  subo: "Subir",
};
const DESTRUCTIVE = new Set(["Borrar", "Eliminar", "Olvidar"]);

export function confirmLabels(message) {
  const question = /¿([^¿?]*)\?\s*$/.exec(message)?.[1] ?? "";
  const accept = normalize(question).split(" ").map((word) => VERBS[word]).find(Boolean);
  const destructive = DESTRUCTIVE.has(accept) || /\b(?:borrar|eliminar)\b/i.test(message);
  return { accept: accept ?? "Confirmar", cancel: destructive ? "Conservar" : "Cancelar", destructive };
}

/** "45 s" or "2 min", never a negative time. */
export function remaining(ms) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return seconds > 90 ? `${Math.round(seconds / 60)} min` : `${seconds} s`;
}

/** True when a reply that used a tool tells a result: not a question, and not a failure. */
export function isDone(text, usedTool) {
  if (!usedTool || text.trim().endsWith("?")) return false;
  return !/^(?:no\b|lo siento|todavia no|aun no|falta|hubo un|cancelad|algo fall)/.test(normalize(text));
}

/** "Abriendo Spotify" describes work under way; "Tarea cancelada" does not. */
export const isUnderWay = (text) => /…$|^\p{L}+ndo\b/u.test(text.trim());

const PLACEHOLDER = /<[^<>]+>/g;
export const hasPlaceholder = (text) => text.search(PLACEHOLDER) >= 0;

/** Range of the next "<…>" gap after `from`, going back to the first one. */
export function nextPlaceholder(text, from) {
  const gaps = [...text.matchAll(PLACEHOLDER)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
  return gaps.find((g) => g.start >= from) ?? gaps[0] ?? null;
}

/**
 * A palette sentence when it is sent. `template` is the original: only its own gaps count, so "Escribe: <div>" is valid.
 * Example values lose their brackets; any other gap still has to be filled in, and `missing` is its range.
 */
export function fillGaps(text, template) {
  const gaps = template?.text.match(PLACEHOLDER) ?? [];
  if (template?.example) {
    // The value may have been changed inside the brackets: "<50>"
    const isEdited = text.startsWith(template.text.slice(0, template.text.indexOf("<")));
    return { text: text.replace(PLACEHOLDER, (gap) => (isEdited || gaps.includes(gap) ? gap.slice(1, -1) : gap)), missing: null };
  }
  const start = Math.min(...gaps.map((gap) => text.indexOf(gap)).filter((at) => at >= 0));
  return { text, missing: Number.isFinite(start) ? nextPlaceholder(text, start) : null };
}
