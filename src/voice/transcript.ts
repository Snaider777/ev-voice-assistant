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

function fold(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/** Correcciones base (siempre activas). Orden importa. */
const BASE_CORRECTIONS: Array<[RegExp, string]> = [
  // Wake word: variantes acústicas de "Oye EV" / "Ivi"
  [/\b(?:y\s+vi|y\s+ve|o\s+y\s+vi|oigan\s+vi|oye\s+y\s+si\s+es)\b/gi, "oye EV"],
  // Verbo abrir
  [/\b(?:a\s+bri|waabri|habr[eé])\b/gi, "abre"],
  // Formas de cortesía/subjuntivo que Whisper suele producir → imperativo que entienden las reglas
  [/\bescriba\b/gi, "escribe"],
  [/\babra\b/gi, "abre"],
  [/\bbusque\b/gi, "busca"],
  [/\bponga(?:me)?\b/gi, "pon"],
  [/\breproduzca\b/gi, "reproduce"],
  // Apps / servicios
  [/\b(?:anti\s*gravity|ante\s*gravity|mente\s*gravity|antigravedad)\b/gi, "antigravity"],
  [/\b(?:cha\s*gpt|chat\s*g\s*p\s*t|chay\s*gpt|chet\s*gpt|chat\s*jipiti|chat\s*gepete|chatgepete)\b/gi, "ChatGPT"],
  [/\b(?:g[eé]minis|y[eé]mini|ll[eé]mini|jemini|emmy)\b/gi, "Gemini"],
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
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as { correcciones?: CorrectionFileEntry[] };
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

const WAKE_NAME = "(?:ev|ivi|ivy|ibi|eve|evi|heidi|heydi|y\\s+vi|y\\s+ve|y\\s+bi|gaby)";
const WAKE_WITH_GREETING = new RegExp(`\\b(?:oye|hola|hey|ey)\\s+${WAKE_NAME}\\b`);
const WAKE_ALONE = /\b(?:ivi|ivy|ibi|eve|ev)\b/;

/** ¿El texto contiene la palabra de activación? ("oye EV", "hola Ivi", "Ivi", "despierta"...) */
export function hasWakeWord(text: string): boolean {
  const l = fold(text);
  return WAKE_WITH_GREETING.test(l) || WAKE_ALONE.test(l) || /\b(?:despierta|despiertate|heidi|heydi)\b/.test(l);
}

/** Variante usada para reanudar desde pausa (incluye "buenos días", "arriba"). */
export function isResumeWake(text: string): boolean {
  return hasWakeWord(text) || /\b(?:arriba|buenos\s+dias)\b/.test(fold(text));
}

export function isPauseCommand(text: string): boolean {
  const l = fold(text).trim();
  return /\bpon(?:te)?\s+en\s+pausa\b/.test(l) || /\bpausate\b/.test(l) ||
    /\btoma\s+un\s+descanso\b/.test(l) || /\bdescansa\b/.test(l) || /\ba\s+dormir\b/.test(l) ||
    /\bduermete\b/.test(l) || /\bduerme\b/.test(l) || /\bhora\s+de\s+dormir\b/.test(l) ||
    l === "pausa" || /\bpausa\s+temporal\b/.test(l);
}

export function isCloseCommand(text: string): boolean {
  const l = fold(text);
  return /\bcierrate\b/.test(l) || /\bes\s+todo\s+por\s+hoy\b/.test(l) || /\bhasta\s+luego\b/.test(l) ||
    /\bnos\s+vemos\b/.test(l) || /\bapagate\b/.test(l);
}

export function isStatusQuery(text: string): boolean {
  const l = fold(text);
  return /\bque\s+te\s+pasa\b/.test(l) || /\bque\s+paso\b/.test(l) || /\bestas\s+ahi\b/.test(l) || /\bsigues\s+ahi\b/.test(l);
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
 * - Si Whisper falla o alucina → Vosk.
 * - Si Vosk detectó la wake word y Whisper la omitió → se antepone "oye EV" al texto de Whisper.
 */
export function mergeTranscripts(voskText: string, whisperText: string | null | undefined, userCorrections?: Correction[]): string {
  const vosk = normalizeTranscript(voskText, userCorrections);
  if (!whisperText || isLikelyHallucination(whisperText)) return vosk;
  let whisper = normalizeTranscript(whisperText, userCorrections);
  if (!whisper) return vosk;
  if (hasWakeWord(vosk) && !hasWakeWord(whisper)) {
    whisper = `oye EV ${whisper.replace(/^(?:oye|hola|hey)\s+/i, "")}`;
  }
  return whisper;
}
