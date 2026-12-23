import fs from "node:fs";
import path from "node:path";

/**
 * Calibración de transcripciones (Vosk + Whisper).
 *
 * Centraliza en un solo lugar:
 *  - correcciones fonéticas genéricas (wake word, nombres de apps, formas "usted" de Whisper);
 *  - correcciones editables en config/voice-corrections.json (y las personales en voice-corrections.local.json);
 *  - detección de wake word, pausa, cierre e identidad (antes repartidas en src/index.ts);
 *  - fusión del texto de Vosk (rápido, en streaming) con el de Whisper (preciso);
 *  - filtro de "alucinaciones" típicas de Whisper ante silencio o ruido.
 */

export interface Correction {
  re: RegExp;
  replacement: string;
}

interface CorrectionFileEntry {
  de: string;
  a: string;
  nota?: string;
}

/** Lower case without accents, for comparing. */
export function fold(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/** "Escribe a Sam que ponga la mesa" keeps its verb: it is part of the message. "Quiero que ponga música" is an order. */
const NOT_DICTATED = String.raw`(?<!(?<!\b(?:quiero|quisiera|necesito)\s+)\b(?:que|cuando)\s+(?:(?!y\s)\S+\s+){0,2})`;
const polite = (verb: string) => new RegExp(String.raw`${NOT_DICTATED}\b${verb}\b`, "gi");

/** Correcciones base (siempre activas). Orden importa. */
const BASE_CORRECTIONS: Array<[RegExp, string]> = [
  // Wake word: variantes acústicas de "Oye EV" / "Ivi"
  // Solo al inicio y tras un saludo: "quiero ir y ve por agua" y "Y ve por pan" son habla normal
  [/^(?:oye|hey|hola)\s+(?:y\s+vi|y\s+ve)\b/i, "oye EV"],
  [/\b(?:o\s+y\s+vi|oigan\s+vi|oye\s+y\s+si\s+es)\b/gi, "oye EV"],
  // Verbo abrir
  [/\b(?:a\s+bri|waabri|habr[eé])\b/gi, "abre"],
  // Formas de cortesía/subjuntivo que Whisper suele producir → imperativo que entienden las reglas
  [polite("escriba"), "escribe"],
  [polite("abra"), "abre"],
  [polite("busque"), "busca"],
  [polite("ponga(?:me)?"), "pon"],
  [polite("reproduzca"), "reproduce"],
  // Apps / servicios
  [/\b(?:anti\s*gravity|ante\s*gravity|mente\s*gravity|antigravedad)\b/gi, "antigravity"],
  [/\b(?:cha\s*gpt|chat\s*g\s*p\s*t|chay\s*gpt|chet\s*gpt|chat\s*jipiti|chat\s*gepete|chatgepete)\b/gi, "ChatGPT"],
  [/\b(?:y[eé]mini|ll[eé]mini|jemini)\b/gi, "Gemini"],
  // Palabras reales: "el premio Emmy" y "el horóscopo de Géminis" no son la app
  [/(?<=\b(?:abre|cierra|usa|en|a|con)\s+)(?:g[eé]minis|emmy)\b/gi, "Gemini"],
  // "Escribe en ChatGPT, hola" → "Escribe en ChatGPT: hola" (las reglas de redacción esperan ':')
  [/\b(en|a)\s+(ChatGPT|Gemini|antigravity)\s*[,.]\s+/gi, "$1 $2: "],
  // Confirmaciones
  [/\benv[ií]elo\b/gi, "envíalo"],
  [/\b(?:con\s+un\s+)(?:round|rom|pront|prount)\b/gi, "con un prompt"],
];

const correctionsCache = new Map<string, { mtimeMs: number; list: Correction[] }>();

/** Archivos de correcciones: el general (en git) y el personal config/voice-corrections.local.json (ignorado por git). */
export const DEFAULT_CORRECTION_FILES = ["config/voice-corrections.json", "config/voice-corrections.local.json"];

function loadCorrectionsFile(file: string): Correction[] {
  try {
    const st = fs.statSync(file);
    const cached = correctionsCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached.list;
    const raw = JSON.parse(fs.readFileSync(file, "utf-8").replace(/^\uFEFF/, "")) as { correcciones?: CorrectionFileEntry[] };
    const list: Correction[] = [];
    for (const entry of raw.correcciones ?? []) {
      if (!entry || typeof entry.de !== "string" || typeof entry.a !== "string" || entry.de.length > 300) continue;
      try {
        list.push({ re: new RegExp(entry.de, "gi"), replacement: entry.a });
      } catch {
        // regex inválida → se ignora sin romper la voz
      }
    }
    correctionsCache.set(file, { mtimeMs: st.mtimeMs, list });
    return list;
  } catch {
    return [];
  }
}

/** Carga (y re-carga si cambiaron) las correcciones editables. Entradas inválidas o archivos ausentes se ignoran. */
export function loadUserCorrections(files: string | string[] = DEFAULT_CORRECTION_FILES): Correction[] {
  const list = Array.isArray(files) ? files : [files];
  return list.flatMap((f) => loadCorrectionsFile(path.resolve(f)));
}

/** Limpia y corrige una transcripción (Vosk o Whisper). */
export function normalizeTranscript(input: string, userCorrections: Correction[] = loadUserCorrections()): string {
  let s = (input ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  s = s.replace(/^[¿¡"'«\s]+/, "").replace(/[.…!"'»\s]+$/, "").trim();
  for (const [re, rep] of BASE_CORRECTIONS) s = s.replace(re, rep);
  for (const c of userCorrections) s = s.replace(c.re, c.replacement);
  // "Oye, pon…" → "Oye pon…" (las reglas no esperan coma tras el saludo)
  s = s.replace(/^(oye|hola|hey)\s*,\s*/i, "$1 ");
  return s.replace(/\s+/g, " ").trim();
}

// ── Wake word / estados ──────────────────────────────────────────────────

const WAKE_NAME = "(?:ev|ivi|ivy|ibi|eve|evi|heidi|heydi|y\\s+vi|y\\s+ve|y\\s+bi)";
const WAKE_WITH_GREETING = new RegExp(`\\b(?:oye|hola|hey|ey)\\s+${WAKE_NAME}\\b`);
const WAKE_ALONE = /\b(?:ivi|ivy|ibi|eve|ev)\b/;
/**
 * What Vosk also writes for "Oye EV" or "Ivi". These are everyday words ("Oye, vi a tu mamá", "Hola David",
 * "Y ve por pan"), so they count only before an order and when no better transcription denies them.
 */
const WEAK_CALL = /^(?:(?:oye|hola|hey|ey|ok|bueno)\s+(?:vi|di|beat|(david|gaby))|(?:y|ay|ai)\s+vi|y\s+ve)(?![\p{L}\p{N}])\s*/iu;
/** Orders that people give to a PC. */
const PC_ORDER = /^(?:abre|cierra|busca|investiga|pon|sube|baja|pausa|reanuda|reproduce|silencia|apaga)(?:me|lo|la|le)?\b/;
/** Orders and questions that are also said to people. "Qué" with its accent: "oye vi que llegaste" is not a question. */
const ANY_ORDER = new RegExp(
  "^(?:(?:quita|dime|da|haz|crea|anota|apunta|recuerda|avisa|lee|muestra|ensena|manda|envia|escribe|explica|cuentame|borra|elimina|olvida|compara|resume|traduce|revisa|calcula|" +
    "cambia|ponte|descansa|cancela|detente|callate|silencio|soy|quiero|necesito|puedes|open|search|play|stop)(?:me|nos|le|lo|la)?\\b|para(?:$|\\s+(?:ya|la\\s+musica|el\\s+video)\\b))",
);
const QUESTION = /^(?:qué|cuál(?:es)?|quién(?:es)?|cuándo|dónde|cuánt[oa]s?)(?!\p{L})/iu;
export function startsLikeOrder(text: string): boolean {
  const order = text.replace(/^[\s,.:;¿¡-]+/, "");
  return PC_ORDER.test(fold(order)) || ANY_ORDER.test(fold(order)) || QUESTION.test(order);
}

/**
 * What the recognizers write when "Ivi" is said slowly: "oye alivia y…" in Vosk, "Oye ahí, vi ahí, …" in Whisper.
 * "Vi" alone and nicknames such as "Vivi" are normal speech, so Vosk must have written one of the distorted forms.
 */
const FILLER = String.raw`(?:a|ah[ií]|ay|hay|y|ii?|e)`;
const DISTORTED = "alivia|viv[ií]a|evi|ibis";
const similarCall = (name: string) => new RegExp(String.raw`^[\s¿¡]*(?:(oye|hola|hey|ey)[\s,]+)?(?:${name})(?![\p{L}\p{N}])[\s,.:;¿¡-]*`, "iu");
const VOSK_SIMILAR = similarCall(String.raw`(?:${FILLER}[\s,]+)*(?:${DISTORTED})(?:[\s,]+${FILLER}(?![\p{L}\p{N}]))*`);
const WHISPER_SIMILAR = similarCall(String.raw`(?:${FILLER}[\s,]+)*(?:${DISTORTED}|[vb]i[\s,]+${FILLER})(?:[\s,]+${FILLER}(?![\p{L}\p{N}]))*`);

/** What follows something that sounds like "Oye EV", or null. */
function afterSimilarCall(text: string, form: RegExp): { order: string; greeted: boolean } | null {
  const call = form.exec(text);
  if (!call) return null;
  return { order: text.slice(call[0].length), greeted: call[1] !== undefined };
}

/** "oye vi abre Spotify" → "abre Spotify". Null when it is normal speech, such as "hola David, soy Sam". */
function afterWeakCall(text: string): string | null {
  const call = WEAK_CALL.exec(text);
  if (!call) return null;
  const rest = text.slice(call[0].length);
  const isPersonName = call[1] !== undefined;
  return (isPersonName ? PC_ORDER.test(fold(rest)) : !rest || startsLikeOrder(rest)) ? rest : null;
}

/** ¿El texto contiene la palabra de activación? ("oye EV", "hola Ivi", "Ivi", "despierta"...) */
export function hasWakeWord(text: string): boolean {
  const l = fold(text);
  return WAKE_WITH_GREETING.test(l) || WAKE_ALONE.test(l) || /^(?:despierta|despiertate|heidi|heydi)\b/.test(l.trim());
}

const WAKE_PREFIX = new RegExp(`^[\\s¿¡]*(?:(?:oye|hola|hey|ey|ok|bueno)[\\s,]+)?(?:${WAKE_NAME}|e\\s+uve|i\\s+v\\s+i)(?![\\wáéíóúñ])[\\s,.:;!?\\-]*`, "i");
const WAKE_SUFFIX = /[\s,]+(?:oye\s+)?(?:ev|ivi|ivy|ibi)[\s.!?]*$/i;

/** Quita la palabra de activación del inicio o del final y deja solo la orden. */
export function stripWakeWord(text: string): string {
  return text.trim().replace(WAKE_PREFIX, "").replace(WAKE_SUFFIX, "").trim();
}

/** Variante usada para reanudar desde pausa (incluye "buenos días", "arriba"). */
export function isResumeWake(text: string): boolean {
  return hasWakeWord(text) || /^(?:arriba|buenos\s+dias|reanuda(?:\s+la\s+escucha)?|ya\s+puedes\s+escuchar)$/.test(command(text));
}

/** Orden sin palabra de activación, tildes, signos ni cortesías. */
function command(text: string): string {
  return fold(stripWakeWord(text))
    .replace(/[^a-z0-9ñ\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:ya|bueno|ok|por\s+favor)\s+(?=\S)/, "")
    .replace(/\s+(?:por\s+favor|ya|un\s+rato|un\s+momento|ev|ivi)$/, "")
    .trim();
}

/** Solo la frase completa: "el perro duerme mucho" o "pausa la música" no pausan a EV. */
export function isPauseCommand(text: string): boolean {
  return /^(?:ponte\s+en\s+pausa|pon\s+en\s+pausa|pausate|pausa|pausa\s+temporal|(?:toma|tomate)\s+un\s+descanso|descansa|(?:ve|vete)\s+a\s+dormir|a\s+dormir|duermete|duerme|hora\s+de\s+dormir|(?:pausa|deja)\s+(?:de\s+)?(?:la\s+)?escuch(?:a|ar))$/.test(command(text));
}

export function isCloseCommand(text: string): boolean {
  return /^(?:cierrate|apagate|(?:eso\s+)?es\s+todo\s+por\s+hoy|hasta\s+luego|nos\s+vemos)(?:\s+(?:gracias|cierrate|apagate|hasta\s+luego|nos\s+vemos))*$/.test(command(text));
}

/** "¿Estás ahí?", "¿qué pasó?" como frase completa; "qué pasó con el partido" es una pregunta normal. */
export function isStatusQuery(text: string): boolean {
  return /^(?:que\s+te\s+pasa|(?:y\s+)?que\s+paso|(?:aun\s+|todavia\s+)?(?:estas|sigues)\s+ahi|me\s+(?:escuchas|oyes)|como\s+vas)$/.test(command(text));
}

/** Controles de música que funcionan sin la palabra de activación. Siempre la frase completa. */
export function isMediaShortcut(text: string): boolean {
  return /^(?:(?:pon\s+)?(?:la\s+)?siguiente(?:\s+(?:cancion|video))?|(?:pon\s+)?(?:la\s+)?(?:cancion\s+)?anterior|salta(?:\s+(?:esta|la)(?:\s+cancion)?)?|(?:pausa|para|reanuda|continua)\s+(?:la\s+musica|la\s+cancion|el\s+video)|(?:sube|baja)(?:le)?\s+(?:el\s+volumen|al\s+volumen)(?:\s+(?:al?\s+)?\d{1,3}(?:\s+por\s+ciento)?)?|que\s+(?:cancion\s+)?(?:esta\s+)?(?:sonando|suena)|(?:activa|quita)\s+el\s+aleatorio)$/.test(command(text));
}

// Los nombres de los perfiles y sus variantes fonéticas ("aliases") viven en la configuración:
// ver UserRegistry.matchInText y `profiles[].aliases` en config/local.json.

// ── Whisper ──────────────────────────────────────────────────────────────

const HALLUCINATIONS = [
  /subt[ií]tulos?\s+(?:realizados|hechos|creados)\s+por/i,
  /amara\.org/i,
  /gracias\s+por\s+(?:ver|mirar|su\s+atenci[oó]n)/i,
  /suscr[ií]bete/i,
  /^(?:\[|\()?(?:m[uú]sica|music|aplausos|risas|silencio)(?:\]|\))?$/i,
  /^(?:gracias|muchas\s+gracias|adi[oó]s|ok)\.?$/i,
];

/** Detecta textos que Whisper inventa ante silencio/ruido. */
export function isLikelyHallucination(text: string): boolean {
  const t = (text ?? "").trim();
  if (!t || !/[a-záéíóúñ0-9]/i.test(t)) return true;
  return HALLUCINATIONS.some((re) => re.test(t));
}

/**
 * Combina Vosk (rápido, buen detector de wake word) con Whisper (preciso en el contenido).
 * - Si Whisper falla o alucina → Vosk. Con `weakCalls` cuentan también sus formas dudosas de "Oye EV".
 * - Si Vosk detectó la wake word (`called`) y Whisper la omitió → se antepone "oye EV" al texto de Whisper. Con una
 *   forma dudosa, solo si Whisper no puso otra palabra en su lugar: "Oye, abre Spotify" sí, "Hola David, abre…" no.
 */
export function mergeTranscripts(
  voskText: string,
  whisperText: string | null | undefined,
  userCorrections?: Correction[],
  weakCalls = false,
  called?: boolean,
): string {
  const vosk = normalizeTranscript(voskText, userCorrections);
  const whisper = whisperText && !isLikelyHallucination(whisperText) ? normalizeTranscript(whisperText, userCorrections) : "";
  const weak = weakCalls ? afterWeakCall(vosk) : null;
  if (!whisper) return weak === null ? vosk : `oye EV ${weak}`.trim();
  if (hasWakeWord(whisper)) return whisper;
  // Both must agree, and without the greeting only an order for a PC counts
  const heard = weakCalls ? afterSimilarCall(vosk, VOSK_SIMILAR) : null;
  const similar = heard && startsLikeOrder(heard.order) ? afterSimilarCall(whisper, WHISPER_SIMILAR) : null;
  // Whisper may leave out an accent of the question ("que recuerdas"), but not change the words
  const sameWords = (a: string, b: string) => fold(a).replace(/[^a-z0-9]+/g, " ").trim() === fold(b).replace(/[^a-z0-9]+/g, " ").trim();
  const agreed = similar && (startsLikeOrder(similar.order) || sameWords(similar.order, heard!.order));
  if (agreed && (similar.greeted || PC_ORDER.test(fold(similar.order)))) return `oye EV ${similar.order}`;
  const order = whisper.replace(/^(?:oye|hola|hey)\s+/i, "");
  return (called ?? hasWakeWord(vosk)) || (weak && startsLikeOrder(order)) ? `oye EV ${order}` : whisper;
}
