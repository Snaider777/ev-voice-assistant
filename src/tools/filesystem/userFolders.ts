/**
 * Well-known user folders (Spanish aliases) with OneDrive redirection support.
 * e.g. "escritorio" → %USERPROFILE%\OneDrive\Escritorio when Desktop is redirected.
 */
import fs from "node:fs";
import path from "node:path";
import { normalizeString } from "./fuzzy.js";
import type { FolderAlias } from "./queryParser.js";

export type { FolderAlias } from "./queryParser.js";

export const FOLDER_ALIASES_ALL: readonly FolderAlias[] = [
  "descargas",
  "escritorio",
  "documentos",
  "imagenes",
  "musica",
  "videos",
  "proyecto",
];

export interface UserFolderContext {
  homeDir: string;
  projectRoot: string;
  exists?: (p: string) => boolean;
}

const ALIAS_WORDS: ReadonlyArray<[RegExp, FolderAlias]> = [
  [/^(?:descargas?|downloads?)$/, "descargas"],
  [/^(?:escritorio|desktop)$/, "escritorio"],
  [/^(?:documentos|documents|mis documentos)$/, "documentos"],
  [/^(?:imagenes|imagen|fotos|fotografias|pictures)$/, "imagenes"],
  [/^(?:musica|music)$/, "musica"],
  [/^(?:videos|video)$/, "videos"],
  [/^(?:proyecto|proyecto actual|este proyecto)$/, "proyecto"],
];

const ALIAS_FILLERS =
  /\b(?:ev|abre|abrir|abreme|muestra|muestrame|ve|ir|vamos|a|la|el|los|las|carpeta|folder|de|del|en|mi|mis|por|favor)\b/g;

/** "mis descargas", "la carpeta de documentos", "Imágenes" → alias; undefined if not an alias. */
export function matchFolderAlias(text: string): FolderAlias | undefined {
  const normalized = normalizeString(text ?? "")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const candidates = [normalized, normalized.replace(ALIAS_FILLERS, " ").replace(/\s+/g, " ").trim()];
  for (const candidate of candidates) {
    for (const [pattern, alias] of ALIAS_WORDS) if (pattern.test(candidate)) return alias;
  }
  return undefined;
}

/** Candidate directories for an alias, most specific (OneDrive-redirected) first. */
export function folderAliasCandidates(alias: FolderAlias, ctx: UserFolderContext): string[] {
  const h = ctx.homeDir;
  const od = path.join(h, "OneDrive");
  switch (alias) {
    case "descargas":
      return [path.join(h, "Downloads"), path.join(od, "Descargas"), path.join(h, "Descargas")];
    case "escritorio":
      return [path.join(od, "Escritorio"), path.join(od, "Desktop"), path.join(h, "Desktop"), path.join(h, "Escritorio")];
    case "documentos":
      return [path.join(od, "Documentos"), path.join(od, "Documents"), path.join(h, "Documents"), path.join(h, "Documentos")];
    case "imagenes":
      return [path.join(od, "Imágenes"), path.join(od, "Pictures"), path.join(h, "Pictures"), path.join(h, "Imágenes")];
    case "musica":
      return [path.join(od, "Música"), path.join(od, "Music"), path.join(h, "Music"), path.join(h, "Música")];
    case "videos":
      return [path.join(od, "Vídeos"), path.join(od, "Videos"), path.join(h, "Videos"), path.join(h, "Vídeos")];
    case "proyecto":
      return [ctx.projectRoot];
  }
}

/** First existing directory for the alias, or undefined. */
export function resolveFolderAlias(alias: FolderAlias, ctx: UserFolderContext): string | undefined {
  const exists = ctx.exists ?? fs.existsSync;
  return folderAliasCandidates(alias, ctx).find((dir) => exists(dir));
}

/** Folders the walker scans when no folder is given (same set as before: Downloads, Desktop, Documents, project). */
export function defaultSearchFolders(ctx: UserFolderContext): string[] {
  const aliases: FolderAlias[] = ["descargas", "escritorio", "documentos", "proyecto"];
  const dirs: string[] = [];
  for (const alias of aliases) {
    const dir = resolveFolderAlias(alias, ctx);
    if (dir && !dirs.some((d) => d.toLowerCase() === dir.toLowerCase())) dirs.push(dir);
  }
  return dirs;
}
