import { commandBody, fold } from "../text.js";

const CONNECTOR = "(?:y|luego|despues|ademas|tambien|entonces|and|then)";
const VERB =
  "(?:abr[ei]|busca|crea|pon|haz|dime|di|guarda|anota|apunta|recuerda|avisa|envia|manda|escribe|lee|resume|compara|cierra|sube|baja|silencia|pausa|copia|borra|elimina|muestra|reproduce|explica|dame|cuenta|open|save|tell|send)";
/** "Anota: sube el volumen y pon música": after the colon everything is the note. */
const NOTE_WITH_COLON = /^(?:anota|anotame|apunta|apuntame|(?:toma|crea|haz|guarda|agrega|anade|escribe)\s+(?:una\s+)?nota)\b[^:]{0,30}:/;
const SECOND_ORDER = new RegExp(`\\b${CONNECTOR}\\s+${VERB}`);

/** Two orders in one sentence: "busca X y anótalo", "pon el volumen al 20 y abre Word". */
export function asksTwoThings(input: string): boolean {
  return SECOND_ORDER.test(fold(input));
}

/** "Pon el volumen al 20 y abre Word" → ["Pon el volumen al 20", "abre Word"]. */
export function splitOrders(input: string): string[] {
  const text = commandBody(input);
  const plain = fold(text);
  if (NOTE_WITH_COLON.test(plain)) return [text];
  // Folding keeps one character per letter, so the positions are the same
  if (plain.length !== text.length) return [text];
  const cuts = [...plain.matchAll(new RegExp(`[\\s,]+(?:${CONNECTOR}\\s+)+(?=${VERB})`, "g"))];
  const parts: string[] = [];
  let from = 0;
  for (const cut of cuts) {
    parts.push(text.slice(from, cut.index));
    from = cut.index + cut[0].length;
  }
  return [...parts, text.slice(from)].map((p) => p.trim()).filter(Boolean);
}
