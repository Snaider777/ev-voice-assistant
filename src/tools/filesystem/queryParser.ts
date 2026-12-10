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
}

const CODE_EXTENSIONS = [".ts", ".js", ".py", ".java"];

/** Type phrases → extensions. Order matters: longer phrases first. */
const TYPE_PHRASES: ReadonlyArray<{ pattern: RegExp; extensions: string[] }> = [
  { pattern: /\b(?:documentos?|archivos?) de word\b/g, extensions: [".docx", ".doc"] },
  { pattern: /\b(?:hojas? de calculo|archivos? de excel)\b/g, extensions: [".xlsx", ".xls", ".csv"] },
  { pattern: /\bpresentacion(?:es)?(?: de power ?point)?\b/g, extensions: [".pptx", ".ppt"] },
  { pattern: /\b(?:archivos?|documentos?|notas?) de texto\b|\btexto plano\b/g, extensions: [".txt", ".md"] },
  { pattern: /\b(?:archivos? de codigo|codigo fuente|scripts?)\b/g, extensions: CODE_EXTENSIONS },
  { pattern: /\bword\b/g, extensions: [".docx", ".doc"] },
  { pattern: /\bexcel\b/g, extensions: [".xlsx", ".xls", ".csv"] },
  { pattern: /\bpower ?point\b/g, extensions: [".pptx", ".ppt"] },
  { pattern: /\b(?:imagen(?:es)?|fotos?|fotografias?)\b/g, extensions: [".png", ".jpg", ".jpeg", ".webp"] },
  { pattern: /\b(?:videos?|peliculas?)\b/g, extensions: [".mp4", ".mkv", ".mov"] },
  { pattern: /\b(?:audios?|canciones|cancion|musica)\b/g, extensions: [".mp3", ".wav", ".m4a"] },
  { pattern: /\btexto\b/g, extensions: [".txt", ".md"] },
  { pattern: /\bcodigo\b/g, extensions: CODE_EXTENSIONS },
];

/** Bare tokens that are themselves an extension ("segundo parcial pdf"). */
const KNOWN_EXTENSIONS = new Set([
  "pdf", "docx", "doc", "xlsx", "xls", "csv", "pptx", "ppt", "txt", "md", "rtf", "odt",
  "mp3", "wav", "m4a", "mp4", "mkv", "mov", "avi", "png", "jpg", "jpeg", "webp", "gif",
  "zip", "rar", "json", "ts", "js", "py", "java", "html", "css", "sql",
]);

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
const FOLDER_HINT_PHRASE = /\ben\s+la\s+carpeta\s+(?:de\s+|llamada\s+)?([\p{L}\p{N}][\p{L}\p{N}._-]*)/u;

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

function extractTypePhrases(text: string, extensions: string[]): string {
  let rest = text;
  for (const { pattern, extensions: exts } of TYPE_PHRASES) {
    rest = rest.replace(pattern, () => {
      addUnique(extensions, exts);
      return " ";
    });
  }
  return rest;
}

function tokenize(text: string, extensions: string[]): string[] {
  const terms: string[] = [];
  for (const raw of text.split(/[\s_-]+/)) {
    const token = raw.replace(/^\.+|\.+$/g, "");
    if (!token || STOPWORDS.has(token)) continue;
    if (KNOWN_EXTENSIONS.has(token)) {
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
export function parseFileQuery(spoken: string): ParsedFileQuery {
  const extensions: string[] = [];
  let text = normalizeString(spoken ?? "");
  text = text.replace(/^(?:hola\s+|oye\s+|hey\s+)?ev\b[\s,:]*/, " ");
  text = stripPunctuation(text);
  text = extractExplicitExtensions(text, extensions);

  const folder = extractFolderAlias(text);
  text = folder.rest;
  const hint = extractFolderHint(text);
  text = hint.rest;

  for (const filler of FILLER_PHRASES) text = text.replace(filler, " ");
  text = extractTypePhrases(text, extensions);

  const wantsFolder = /\bcarpetas?\b/.test(text);
  const terms = tokenize(text, extensions);

  return {
    terms,
    extensions,
    ...(folder.alias ? { folderAlias: folder.alias } : {}),
    wantsFolder,
    ...(hint.hint ? { folderHint: hint.hint } : {}),
  };
}
