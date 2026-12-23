import { fold, stripWakeWord } from "./transcript.js";

/**
 * Interruption §35 — EV must stop speaking immediately.
 * Only a whole utterance counts ("EV, para", "cancela por favor"): "para qué sirve Docker",
 * "cancela la reunión" and "gracias, ahora abre Spotify" are normal requests.
 */

const HARD_STOP = "(?:para|parate|para\\s+ya|ya\\s+para|silencio|callate|detente|alto|basta|ya\\s+basta|stop|stop\\s+(?:speaking|talking)|shut\\s+up|deja\\s+de\\s+hablar)";
const CANCEL = "(?:cancela|cancelar|cancelalo|cancela\\s+(?:eso|todo|la\\s+tarea)|cancel|cancel\\s+(?:that|it|(?:the\\s+)?task))";
const POLITE_STOP = "(?:(?:ya\\s+)?(?:muchas\\s+)?gracias(?:\\s+por\\s+la\\s+informacion)?|(?:gracias\\s+)?eso\\s+es\\s+todo(?:\\s+gracias)?|ya\\s+entendi(?:\\s+gracias)?|ya\\s+esta(?:\\s+bien)?)";

const HARD_RE = new RegExp(`^${HARD_STOP}$`);
const CANCEL_RE = new RegExp(`^${CANCEL}$`);
const POLITE_RE = new RegExp(`^${POLITE_STOP}$`);

/** "stop": be quiet. "cancel": also drop the task or question. "polite": the answer was enough. */
export type InterruptionKind = "stop" | "cancel" | "polite";

function core(text: string): string {
  const plain = fold(stripWakeWord(text)).replace(/[^a-z0-9ñ\s]/g, " ").replace(/\s+/g, " ").trim();
  return plain
    .replace(/^(?:ya\s+)?(?:oye|hey|por\s+favor|please|no)\s+(?=\S)/, "")
    .replace(/\s+(?:por\s+favor|please|ya|ahora|ev|ivi|ivy|ibi|eve)$/, "")
    .trim();
}

export function interruptionKind(text: string): InterruptionKind | null {
  const phrase = core(text);
  if (HARD_RE.test(phrase)) return "stop";
  if (CANCEL_RE.test(phrase)) return "cancel";
  if (POLITE_RE.test(phrase)) return "polite";
  return null;
}

export function isInterruptionCommand(text: string): boolean {
  return interruptionKind(text) !== null;
}
