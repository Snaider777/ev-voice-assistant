/** Text helpers shared by the intent rules, the confirmations and the memory search. */

/** Lowercase and without accents ("Álbum" → "album", "año" → "ano"). */
export function fold(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

const WAKE_WORD = /^[\s¿¡"]*(?:(?:oye|hola|hey|ok|okay)[\s,]+)?(?:ev|ivi|ivy|evi|e\.v\.)(?![\p{L}\p{N}])[\s,.:;!?¡¿]*/iu;
const COURTESY_START =
  /^[\s¿¡]*(?:(?:por\s+favor|porfa(?:vor)?|please|oye|mira|a\s+ver|hazme\s+(?:el|un)\s+favor(?:\s+(?:y|de))?)[\s,]+)?[\s¿¡]*(?:(?:me\s+)?(?:puedes?|podr[ií]as?)\s+(?:ayudarme\s+a\s+)?(?:intentar\s+)?|quiero\s+que\s+(?:me\s+)?|intenta\s+)?/i;
const COURTESY_END = /[\s,]+(?:por\s+favor|porfa(?:vor)?|please|gracias)[\s.!?]*$/i;

/** For dictation: only the call to EV is removed. */
export function stripWakeWord(input: string): string {
  return input.normalize("NFC").trim().replace(WAKE_WORD, "").trim();
}

/** "Oye EV, ¿puedes abrir Spotify?" → "abrir Spotify?". Keeps accents, case and the final punctuation. */
export function commandText(input: string): string {
  const text = input.normalize("NFC").trim().replace(WAKE_WORD, "").replace(COURTESY_START, "");
  return text.replace(/^[\s¿¡,.:;]+/, "").trim();
}

/** Same, without courtesy or punctuation at the end: for arguments such as names and paths. */
export function commandBody(input: string): string {
  return commandText(input).replace(COURTESY_END, "").replace(/[\s.,;:!?]+$/, "");
}

/** `commandBody` with punctuation turned into spaces. Word by word it matches `phraseOf`. */
export function plainWords(input: string): string {
  return commandBody(input).replace(/[^\p{L}\p{M}\p{N}%\s]+/gu, " ").replace(/\s+/g, " ").trim();
}

/** Folded and without punctuation: for rules that must match the whole utterance. */
export function phraseOf(input: string): string {
  return fold(plainWords(input));
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}
