/**
 * Spoken file-query parser (Spanish-first, accent-insensitive).
 *
 * Turns STT output such as "EV, busca el pdf del segundo parcial en mis descargas"
 * into structured search input:
 *   { terms: ["segundo", "parcial"], extensions: [".pdf"], folderAlias: "descargas" }
 *
 * Pure function: no filesystem or process access.
 */
import { normalizeString } from "./fuzzy.js";

export type FolderAlias = "descargas" | "escritorio" | "documentos" | "imagenes" | "musica" | "videos" | "proyecto";

export interface ParsedFileQuery {
  /** Normalized (lowercase, no diacritics) name fragments; all must match. */
  terms: string[];
  /** Lowercase extensions with leading dot, e.g. [".pdf"]. Empty = any type. */
  extensions: string[];
  /** Well-known user folder mentioned in the query ("en mis descargas"). */
  folderAlias?: FolderAlias;
  /** True when the user asked for a folder ("la carpeta ..."). */
  wantsFolder: boolean;
  /** Non-alias folder name mentioned as "en la carpeta X" (ranking hint only). */
  folderHint?: string;
  /** "el último", "el más reciente": newest first. */
  recent?: boolean;
  /** Modification window ("ayer", "esta semana"): since inclusive, until exclusive. */
  since?: Date;
  until?: Date;
  /** Words read as a file type ("código"). If the type finds nothing they are retried as part of the name. */
  typeWords?: string[];
}

export interface ParseFileQueryOptions {
  /** The caller only wants folders, so words like "fotos" or "scripts" are names, not file types. */
  foldersOnly?: boolean;
  /** Injected clock for tests. */
  now?: Date;
}

const CODE_EXTENSIONS = [".ts", ".js", ".py", ".java"];

/** Type phrases → extensions. Order matters: longer phrases first. */
const TYPE_PHRASES: ReadonlyArray<{ pattern: RegExp; extensions: string[] }> = [
  { pattern: /\b(?:documentos?|archivos?) de word\b/g, extensions: [".docx", ".doc"] },
  { pattern: /\b(?:hojas? de calculo|archivos? de excel)\b/g, extensions: [".xlsx", ".xls", ".csv"] },
  { pattern: /\bpresentacion(?:es)?(?: de power ?point)?\b/g, extensions: [".pptx", ".ppt"] },
  { pattern: /\b(?:archivos?|documentos?|notas?) de texto\b|\btexto plano\b/g, extensions: [".txt", ".md"] },
  { pattern: /\b(?:archivos? de codigo|codigo fuente|scripts?)\b/g, extensions: CODE_EXTENSIONS },
  // Languages are also topics ("mi curso de java"): they are a type only next to "archivos".
  ...["java", "sql", "html", "css"].map((ext) => ({
    pattern: new RegExp(String.raw`\b(?:archivos?|ficheros?)\s+(?:(?:de\s+)?tipo\s+|con\s+extension\s+|de\s+|en\s+)?${ext}\b`, "g"),
    extensions: [`.${ext}`],
  })),
  { pattern: /\bword\b/g, extensions: [".docx", ".doc"] },
  { pattern: /\bexcel\b/g, extensions: [".xlsx", ".xls", ".csv"] },
  { pattern: /\bpower ?point\b/g, extensions: [".pptx", ".ppt"] },
  { pattern: /\b(?:imagen(?:es)?|fotos?|fotografias?)\b/g, extensions: [".png", ".jpg", ".jpeg", ".webp", ".heic", ".gif"] },
  { pattern: /\b(?:videos?|peliculas?)\b/g, extensions: [".mp4", ".mkv", ".mov", ".avi", ".webm"] },
  { pattern: /\b(?:audios?|canciones|cancion|musica)\b/g, extensions: [".mp3", ".wav", ".m4a", ".ogg", ".flac"] },
  { pattern: /\btexto\b/g, extensions: [".txt", ".md"] },
  { pattern: /\bcodigo\b/g, extensions: CODE_EXTENSIONS },
];

/** Bare tokens that are themselves an extension ("segundo parcial pdf"). */
const KNOWN_EXTENSIONS = new Set([
  "pdf", "docx", "doc", "xlsx", "xls", "csv", "pptx", "ppt", "txt", "md", "rtf", "odt",
  "mp3", "wav", "m4a", "ogg", "flac", "mp4", "mkv", "mov", "avi", "webm", "png", "jpg", "jpeg", "webp", "gif", "heic",
  "zip", "rar", "json", "ts", "js", "py", "java", "html", "css", "sql",
]);

/** Extensions that are also common words, so a bare mention is part of the name. */
const TOPIC_EXTENSIONS = new Set(["java", "sql", "html", "css"]);

/** Spoken dates → modification window. Order matters: longer phrases first. */
const DATE_PHRASES: ReadonlyArray<{ pattern: RegExp; window: (today: Date) => { since: Date; until?: Date } }> = [
  { pattern: /\b(?:de\s+)?(?:anteayer|antier|antes de ayer)\b/, window: (t) => ({ since: addDays(t, -2), until: addDays(t, -1) }) },
  { pattern: /\b(?:de\s+)?ayer\b/, window: (t) => ({ since: addDays(t, -1), until: t }) },
  { pattern: /\b(?:de\s+)?hoy\b/, window: (t) => ({ since: t }) },
  { pattern: /\b(?:de\s+)?esta semana\b/, window: (t) => ({ since: monday(t) }) },
  { pattern: /\b(?:de\s+)?la semana pasada\b/, window: (t) => ({ since: addDays(monday(t), -7), until: monday(t) }) },
  { pattern: /\b(?:de\s+)?este mes\b/, window: (t) => ({ since: new Date(t.getFullYear(), t.getMonth(), 1) }) },
  {
    pattern: /\b(?:del?\s+)?(?:el\s+)?mes pasado\b/,
    window: (t) => ({ since: new Date(t.getFullYear(), t.getMonth() - 1, 1), until: new Date(t.getFullYear(), t.getMonth(), 1) }),
  },
];

const RECENT_PHRASE = /\b(?:ultim[oa]s?|mas recientes?|recientes?|mas nuev[oa]s?)\b/g;
const DOWNLOADED_PHRASE = /\b(?:que\s+(?:me\s+)?(?:descargue|baje|descargamos|bajamos)|descargad[oa]s?|bajad[oa]s?)\b/g;
const EDITED_PHRASE = /\bque\s+(?:guarde|cree|hice|modifique|edite|abri|escribi)\b/g;

function addDays(day: Date, days: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + days);
}

function monday(day: Date): Date {
  return addDays(day, -((day.getDay() + 6) % 7));
}

const FOLDER_WORDS: Record<string, FolderAlias> = {
  descarga: "descargas",
  descargas: "descargas",
  downloads: "descargas",
  escritorio: "escritorio",
  desktop: "escritorio",
  documentos: "documentos",
  imagenes: "imagenes",
  fotos: "imagenes",
  pictures: "imagenes",
  musica: "musica",
  videos: "videos",
  proyecto: "proyecto",
};

const FOLDER_WORD_GROUP = "(descargas?|downloads|escritorio|desktop|documentos|imagenes|fotos|pictures|musica|videos|proyecto)";

/**
 * "en (mis) descargas", "en el escritorio", "dentro de documentos", "de mis descargas",
 * "en la carpeta de descargas".
 */
const FOLDER_PHRASE = new RegExp(
  String.raw`\b(?:(?:en|dentro de|desde)\s+(?:la\s+carpeta\s+(?:de\s+)?)?(?:mis\s+|mi\s+|el\s+|la\s+|los\s+|las\s+)?|de\s+(?:mis\s+|la\s+carpeta\s+(?:de\s+)?(?:mis\s+)?))` +
    FOLDER_WORD_GROUP +
    String.raw`\b`,
);

/** "en la carpeta tareas" (non-alias folder name) → folderHint. */
const FOLDER_HINT_PHRASE = /\b(?:en|dentro\s+de|de)\s+la\s+carpeta\s+(?:de\s+|llamada\s+)?([\p{L}\p{N}][\p{L}\p{N}._-]*)/u;

/** Multi-word fillers removed before tokenizing. */
const FILLER_PHRASES: readonly RegExp[] = [
  /\bpor favor\b/g,
  /\bque se llaman?\b/g,
  /\bcon (?:el )?nombre(?: de)?\b/g,
  /\bde nombre\b/g,
  /\bdonde (?:esta|estan|quedo|guarde)\b/g,
  /\bcon (?:la )?extension\b/g,
  /\bde tipo\b/g,
];

const STOPWORDS = new Set([
  // articles, prepositions, pronouns
  "el", "la", "los", "las", "lo", "un", "una", "unos", "unas", "de", "del", "al", "a", "en", "con",
  "para", "por", "y", "o", "que", "se", "me", "mi", "mis", "tu", "tus", "su", "sus", "este", "esta", "ese", "esa",
  // verbs / requests
  "busca", "buscar", "buscame", "buscalo", "buscala", "encuentra", "encontrar", "encuentrame", "localiza",
  "localizar", "localizame", "abre", "abrir", "abreme", "abrelo", "abrela", "muestra", "muestrame", "mostrar",
  "ensename", "dame", "pon", "ponme", "quiero", "necesito", "puedes", "podrias", "ver",
  // assistant / politeness
  "ev", "hola", "oye", "hey", "favor", "porfa", "porfavor",
  // generic nouns
  "archivo", "archivos", "documento", "documentos", "fichero", "ficheros", "carpeta", "carpetas",
  "llamado", "llamada", "llamados", "llamadas", "llama", "nombre", "punto", "extension", "tipo",
]);

function addUnique(target: string[], values: readonly string[]): void {
  for (const v of values) if (!target.includes(v)) target.push(v);
}

function stripPunctuation(text: string): string {
  // Keep letters, digits, whitespace, dots, underscores and hyphens.
  return text.replace(/[^\p{L}\p{N}\s._-]+/gu, " ");
}

/** Extract "nombre.ext" and "punto ext" forms; returns the remaining text. */
function extractExplicitExtensions(text: string, extensions: string[]): string {
  // STT often spells the dot: "segundo parcial punto pdf".
  let rest = text.replace(/\bpunto\s+([a-z][a-z0-9]{0,4})\b/g, (match, ext: string) => {
    if (!KNOWN_EXTENSIONS.has(ext)) return match;
    addUnique(extensions, [`.${ext}`]);
    return " ";
  });
  // Typed/clean names: "informe.pdf", "package.json" (only the last dot-segment of a token).
  rest = rest.replace(/([\p{L}\p{N}_-])\.([a-z][a-z0-9]{0,4})(?=\s|$)/gu, (match, prev: string, ext: string) => {
    if (!KNOWN_EXTENSIONS.has(ext) && ext.length > 4) return match;
    addUnique(extensions, [`.${ext}`]);
    return `${prev} `;
  });
  return rest;
}

function extractFolderAlias(text: string): { rest: string; alias?: FolderAlias } {
  const match = FOLDER_PHRASE.exec(text);
  if (!match || !match[1]) return { rest: text };
  const alias = FOLDER_WORDS[match[1]];
  return { rest: text.replace(match[0], " "), alias };
}

function extractFolderHint(text: string): { rest: string; hint?: string } {
  const match = FOLDER_HINT_PHRASE.exec(text);
  if (!match || !match[1]) return { rest: text };
  return { rest: text.replace(match[0], " "), hint: match[1] };
}

function extractDates(text: string, now: Date): { rest: string; recent: boolean; downloaded: boolean; since?: Date; until?: Date } {
  const today = addDays(now, 0);
  let rest = text;
  let range: { since: Date; until?: Date } | undefined;
  for (const { pattern, window } of DATE_PHRASES) {
    if (!pattern.test(rest)) continue;
    rest = rest.replace(pattern, " ");
    range = window(today);
    break;
  }
  const take = (pattern: RegExp): boolean => {
    const before = rest;
    rest = rest.replace(pattern, " ");
    return rest !== before;
  };
  const recent = take(RECENT_PHRASE);
  const downloaded = take(DOWNLOADED_PHRASE);
  take(EDITED_PHRASE);
  return { rest, recent, downloaded, ...range };
}

/** "abre la carpeta scripts" asks for a folder; "las fotos de la carpeta viaje" does not. */
function startsWithFolder(text: string): boolean {
  for (const token of text.split(/\s+/).filter(Boolean)) {
    if (/^carpetas?$/.test(token)) return true;
    if (!STOPWORDS.has(token)) return false;
  }
  return false;
}

function extractTypePhrases(text: string, extensions: string[], typeWords: string[]): string {
  let rest = text;
  for (const { pattern, extensions: exts } of TYPE_PHRASES) {
    rest = rest.replace(pattern, (match) => {
      addUnique(extensions, exts);
      addUnique(typeWords, match.split(/\s+/).filter((w) => !STOPWORDS.has(w)));
      return " ";
    });
  }
  return rest;
}

function tokenize(text: string, extensions: string[], namesOnly: boolean): string[] {
  const terms: string[] = [];
  for (const raw of text.split(/[\s_-]+/)) {
    const token = raw.replace(/^\.+|\.+$/g, "");
    if (!token || STOPWORDS.has(token)) continue;
    if (!namesOnly && KNOWN_EXTENSIONS.has(token) && !TOPIC_EXTENSIONS.has(token)) {
      addUnique(extensions, [`.${token}`]);
      continue;
    }
    if (!/[\p{L}\p{N}]/u.test(token)) continue;
    addUnique(terms, [token]);
  }
  return terms;
}

/**
 * Parse a spoken (or already clean) file query.
 * Accent- and case-insensitive; never throws.
 */
export function parseFileQuery(spoken: string, options: ParseFileQueryOptions = {}): ParsedFileQuery {
  const extensions: string[] = [];
  const typeWords: string[] = [];
  let text = normalizeString(spoken ?? "");
  text = text.replace(/^(?:hola\s+|oye\s+|hey\s+)?ev\b[\s,:]*/, " ");
  text = stripPunctuation(text);
  // A single "nombre.ext" is a literal file name: "foto.png" or "ayer.mp3" are not types or dates.
  const isFileName = /^\s*\S+\.[a-z][a-z0-9]{0,7}\s*$/.test(text);
  text = extractExplicitExtensions(text, extensions);

  const dates = isFileName ? { rest: text, recent: false, downloaded: false } : extractDates(text, options.now ?? new Date());
  text = dates.rest;
  const folder = extractFolderAlias(text);
  text = folder.rest;
  for (const filler of FILLER_PHRASES) text = text.replace(filler, " ");
  const wantsFolder = options.foldersOnly === true || startsWithFolder(text);
  const hint = wantsFolder ? { rest: text } : extractFolderHint(text);
  text = hint.rest;

  if (!wantsFolder && !isFileName) text = extractTypePhrases(text, extensions, typeWords);
  const terms = tokenize(text, extensions, wantsFolder);
  const folderAlias = folder.alias ?? (dates.downloaded ? "descargas" : undefined);

  return {
    terms,
    extensions,
    ...(folderAlias ? { folderAlias } : {}),
    wantsFolder,
    ...("hint" in hint && hint.hint ? { folderHint: hint.hint } : {}),
    ...(dates.recent ? { recent: true } : {}),
    ...("since" in dates && dates.since ? { since: dates.since } : {}),
    ...("until" in dates && dates.until ? { until: dates.until } : {}),
    ...(typeWords.length > 0 ? { typeWords } : {}),
  };
}
