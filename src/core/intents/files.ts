import { matchFolderAlias } from "../../tools/filesystem/userFolders.js";
import { commandBody } from "../text.js";
import type { ToolIntent } from "./types.js";

const SEARCH = /^(?:(?:puedes\s+)?(?:busca(?:r|me)?|b[uú]scame|encuentra(?:me)?|encontrar|localiza(?:r|me)?)|ay[uú]dame\s+a\s+(?:buscar|encontrar))\s+(.+)$/i;
const FILE_NOUN = /\b(?:archivos?|documentos?|ficheros?|pdfs?|hojas?\s+de\s+c[aá]lculo|excel|powerpoint)\b/i;
const EXTENSION = /\.(?:xlsx?|docx?|pdf|pptx?|txt|csv|json|html?|py|[cm]?[jt]sx?|png|jpe?g|gif|webp|mp[34]|zip|rar|md|log|xml|ya?ml|sql)\b/i;
const OWN_FILE = /\b(?:mis?\s+(?:plantillas?|gu[ií]as?|fotos?|im[aá]genes|presentaci[oó]n(?:es)?|curr[ií]culum|facturas?|apuntes?)|la\s+plantilla)\b/i;
const ELSEWHERE = /\ben\s+(?:google|internet|la\s+web|brave|edge|chrome|chat\s*gpt|gemini|youtube|spotify|amazon)\b|https?:/i;
const ONLINE_TOPIC = /^(?:informaci[oó]n|info|noticias?|precios?)\b/i;
const FOLDER_AT_START = /^en\s+(?:mis?\s+|el\s+|la\s+)?(descargas?|escritorio|documentos)\b/i;

/** Local files only when the sentence says so: "busca información sobre React" is a web search. */
export function detectFileIntent(input: string): ToolIntent | null {
  const text = commandBody(input);
  return searchFiles(text) ?? listFolder(text) ?? copyFile(text) ?? deleteFile(text);
}

function searchFiles(text: string): ToolIntent | null {
  const what = SEARCH.exec(text)?.[1];
  if (!what || ELSEWHERE.test(what) || ONLINE_TOPIC.test(what)) return null;
  const folder = folderIn(what);
  if (!folder && !FILE_NOUN.test(what) && !EXTENSION.test(what) && !OWN_FILE.test(what)) return null;
  // The tool reads terms, extension, dates and people from the whole sentence
  return { name: "search_files_fuzzy", args: { query: text, ...(folder ? { dir: folder } : {}) } };
}

function folderIn(what: string): string | undefined {
  const start = FOLDER_AT_START.exec(what)?.[1];
  if (start) return start;
  const end = /\s+en\s+(la\s+carpeta\s+(?:de\s+)?)?((?:(?!\sen\s).)+)$/i.exec(what);
  if (!end) return undefined;
  const name = end[2]!.replace(/^(?:mis?|el|la)\s+/i, "").trim();
  return end[1] || matchFolderAlias(name) ? name : undefined;
}

function listFolder(text: string): ToolIntent | null {
  const m =
    /^(?:qu[eé]|cu[aá]les)\s+(?:archivos|documentos|ficheros)\s+(?:hay|tengo|est[aá]n)\s+(?:en|dentro\s+de)\s+(.+)$/i.exec(text) ??
    /^(?:lista(?:r|me)?|mu[eé]strame|dime)\s+(?:los\s+)?(?:archivos|documentos)\s+(?:de|en|que\s+hay\s+en)\s+(.+)$/i.exec(text);
  if (m) return guided(m[1]!);
  // Without the word "archivos" it must be a known folder: "qué hay en la agenda" is not
  const loose = /^(?:qu[eé]\s+(?:hay|tengo)\s+en|no\s+recuerdo\s+el\s+nombre,?\s+(?:pero\s+)?(?:est[aá]\s+)?en)\s+(.+)$/i.exec(text)?.[1];
  if (loose && (/^(?:la|mi)\s+carpeta\s/i.test(loose) || matchFolderAlias(loose))) return guided(loose);
  return null;
}

function guided(folder: string): ToolIntent {
  const dir = folder.replace(/^(?:la\s+|mi\s+)?carpeta\s+(?:de\s+)?/i, "").replace(/^(?:mis?|el|la|las|los)\s+/i, "").trim();
  return { name: "list_directory_guided", args: { dir } };
}

function copyFile(text: string): ToolIntent | null {
  const to = "\\s+(?:al?|en)\\s+(?:la\\s+carpeta\\s+(?:de\\s+)?|mis?\\s+|el\\s+)?(.+)$";
  const m =
    new RegExp(`^copia(?:r|me)?\\s+(?:el\\s+(?:archivo|documento)\\s+)?(.+?\\.[a-z0-9]{1,5})${to}`, "i").exec(text) ??
    new RegExp(`^copia(?:r|me)?\\s+el\\s+(?:archivo|documento)\\s+(.+?)${to}`, "i").exec(text);
  return m ? { name: "copy_file", args: { from: unquote(m[1]!), to: unquote(m[2]!) } } : null;
}

/** The whole name counts, spaces included: a cut path could point to a different file. */
function deleteFile(text: string): ToolIntent | null {
  const m =
    /^(?:elimina(?:r)?|borra(?:r)?)\s+(?:el|mi)\s+(?:archivo|documento|fichero)\s+(.+)$/i.exec(text) ??
    /^(?:elimina(?:r)?|borra(?:r)?)\s+(?:el\s+|la\s+|mi\s+)?(.+\.[a-z0-9]{1,5})$/i.exec(text);
  return m ? { name: "delete_file", args: { path: unquote(m[1]!) } } : null;
}

function unquote(name: string): string {
  return name.trim().replace(/^["'“”«]+|["'“”»]+$/g, "").trim();
}
