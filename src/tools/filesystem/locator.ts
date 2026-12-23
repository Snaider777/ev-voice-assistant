/**
 * Turns what the user said ("notas.txt", "Documentos", "descargas/foto.png") into one exact path.
 * Synchronous, so the confirmation question and the action resolve to the same file. It never guesses
 * by similarity: changing or deleting a file needs an exact name.
 */
import fs from "node:fs";
import path from "node:path";
import type { Allowlist, PathOperation } from "../../security/allowlist.js";
import { assertAllowed, ToolError } from "./toolError.js";
import { FOLDER_ALIASES_ALL, matchFolderAlias, resolveFolderAlias, type FolderAlias, type UserFolderContext } from "./userFolders.js";

const FOLDER_LABELS: Record<FolderAlias, string> = {
  descargas: "Descargas",
  escritorio: "el Escritorio",
  documentos: "Documentos",
  imagenes: "Imágenes",
  musica: "Música",
  videos: "Videos",
  proyecto: "la carpeta de EV",
};

function clean(text: string): string {
  return text.trim().replace(/^["'«“]+|["'»”]+$/g, "").trim();
}

function hasFolderPart(text: string): boolean {
  return /[\\/]/.test(text);
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export class FileLocator {
  constructor(
    private readonly allowlist: Allowlist,
    private readonly folders: UserFolderContext,
  ) {}

  /** Exact path of an existing file. A bare name is looked up in the personal folders and in EV's folder. */
  existing(requested: string, op: PathOperation): string {
    const text = clean(requested);
    if (path.isAbsolute(text) || hasFolderPart(text)) {
      const target = this.expand(text);
      assertAllowed(this.allowlist, target, op);
      if (!fs.existsSync(target)) throw new ToolError("ARCHIVO_NO_EXISTE", `No encontré "${path.basename(target)}" en ${this.folderLabel(target)}.`);
      return target;
    }

    const matches = new Map<string, string>();
    let denied: string | undefined;
    for (const alias of FOLDER_ALIASES_ALL) {
      const dir = resolveFolderAlias(alias, this.folders);
      if (!dir) continue;
      const candidate = path.join(dir, text);
      if (!this.allowlist.isPathAllowed(candidate, op)) {
        denied ??= candidate;
        continue;
      }
      if (fs.existsSync(candidate)) matches.set(candidate.toLowerCase(), candidate);
    }
    const found = [...matches.values()];
    if (found.length === 1) return found[0]!;
    if (found.length > 1) {
      const places = found.map((p) => this.folderLabel(p)).join(" y en ");
      throw new ToolError("ARCHIVO_AMBIGUO", `Hay varios "${text}": en ${places}. Dime en qué carpeta está el que quieres.`, { matches: found });
    }
    if (denied) assertAllowed(this.allowlist, denied, op);
    throw new ToolError("ARCHIVO_NO_EXISTE", `No encontré "${text}" en tus carpetas. Dime la ruta completa o pídeme que lo busque.`);
  }

  /** Path for a new file. A bare name goes to Documentos. */
  newFile(requested: string): string {
    const text = clean(requested);
    if (path.isAbsolute(text) || hasFolderPart(text)) return this.expand(text);
    return path.join(resolveFolderAlias("documentos", this.folders) ?? this.folders.projectRoot, text);
  }

  /** Where a copy or move ends: a folder keeps the file's name; a bare file name stays next to the source. */
  destination(requested: string, source: string): string {
    const text = clean(requested);
    const alias = matchFolderAlias(text);
    if (alias) {
      const dir = resolveFolderAlias(alias, this.folders);
      if (!dir) throw new ToolError("CARPETA_NO_EXISTE", `No encontré la carpeta ${FOLDER_LABELS[alias]}.`);
      return path.join(dir, path.basename(source));
    }
    if (path.isAbsolute(text) || hasFolderPart(text)) {
      const target = this.expand(text);
      assertAllowed(this.allowlist, target, "write");
      return /[\\/]$/.test(text) || isDirectory(target) ? path.join(target, path.basename(source)) : target;
    }
    const sibling = path.join(path.dirname(source), text);
    if (isDirectory(sibling)) return path.join(sibling, path.basename(source));
    // "copia notas.txt a Tareas" names a folder; a file called "Tareas" is never what was meant.
    if (path.extname(source) && !path.extname(text)) {
      throw new ToolError("CARPETA_NO_EXISTE", `No encontré la carpeta "${text}". Dime la ruta completa.`);
    }
    return sibling;
  }

  /** "Documentos" for a personal folder, the full path for any other. */
  folderLabel(target: string): string {
    const dir = path.dirname(target);
    const alias = FOLDER_ALIASES_ALL.find((a) => resolveFolderAlias(a, this.folders)?.toLowerCase() === dir.toLowerCase());
    return alias ? FOLDER_LABELS[alias] : dir;
  }

  /** `"notas.txt" en Documentos` */
  describe(target: string): string {
    return `"${path.basename(target)}" en ${this.folderLabel(target)}`;
  }

  /** Absolute path; "descargas/foto.png" starts at the personal folder. */
  private expand(text: string): string {
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(text)) throw new ToolError("PATH_NOT_ALLOWED", "Ese nombre o ruta no está permitido por seguridad.");
    if (path.isAbsolute(text)) return path.resolve(text);
    const literal = path.resolve(this.folders.projectRoot, text);
    const [first = "", ...rest] = text.split(/[\\/]+/);
    const alias = matchFolderAlias(first);
    const dir = alias && !fs.existsSync(literal) ? resolveFolderAlias(alias, this.folders) : undefined;
    return dir ? path.join(dir, ...rest) : literal;
  }
}
