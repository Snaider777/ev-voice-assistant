import fs from "node:fs";
import path from "node:path";
import { fuzzyScore, normalizeString } from "./fuzzy.js";
import type { Allowlist } from "../../security/allowlist.js";

export interface FileSearchResult {
  name: string;
  fullPath: string;
  relativePath: string;
  score: number;
  isDirectory: boolean;
  size: number;
  modifiedAt: Date;
}

export interface DirectoryCategorySummary {
  dir: string;
  totalFiles: number;
  totalFolders: number;
  documents: string[];
  code: string[];
  media: string[];
  folders: string[];
  other: string[];
  recentFiles: string[];
  speechSummary: string;
}

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  ".gemini",
  "$recycle.bin",
  "system volume information",
  "appdata"
]);

/** Score given to extension-only matches (no name terms), above the default minScore. */
const EXTENSION_ONLY_SCORE = 0.5;

/** Folders Windows keeps for itself; they are not part of what the user sees. */
const SYSTEM_DIRS = new Set(["$recycle.bin", "system volume information"]);

/** Files examined at the same time in a folder summary. */
const STAT_BATCH = 64;

const DOCUMENT_EXTS = new Set([".docx", ".doc", ".xlsx", ".xls", ".pdf", ".txt", ".csv", ".md", ".pptx", ".ppt", ".odt", ".rtf"]);
const CODE_EXTS = new Set([".ts", ".js", ".json", ".py", ".html", ".css", ".java", ".c", ".cpp", ".rs", ".go", ".sql"]);
const MEDIA_EXTS = new Set([".png", ".jpg", ".jpeg", ".mp3", ".mp4", ".wav", ".gif", ".webp", ".svg", ".heic", ".avi", ".mkv", ".mov", ".webm", ".m4a", ".ogg", ".flac"]);

export class FileSearchEngine {
  constructor(private allowlist?: Allowlist) {}

  /**
   * Busca archivos y carpetas por nombre o similitud difusa (fuzzy)
   */
  async search(
    query: string,
    startDir: string,
    options: {
      maxResults?: number;
      recursive?: boolean;
      maxDepth?: number;
      minScore?: number;
      /** With an empty query, list files having one of these extensions (".pdf"). */
      extensions?: string[];
      /** With an empty query and no extensions, list every file ("lo último que descargué"). */
      anyFile?: boolean;
    } = {}
  ): Promise<FileSearchResult[]> {
    const { maxResults = 10, recursive = true, maxDepth = 4, minScore = 0.45, extensions = [], anyFile = false } = options;
    const extensionFilter = new Set(extensions.map((e) => e.toLowerCase()));
    const emptyQuery = normalizeString(query).length === 0;
    const extensionOnly = emptyQuery && extensionFilter.size > 0;
    const scoreEntry = (name: string, isDir: boolean): number => {
      if (emptyQuery && !extensionOnly) return anyFile && !isDir ? EXTENSION_ONLY_SCORE : 0;
      if (!extensionOnly) return fuzzyScore(query, name);
      return !isDir && extensionFilter.has(path.extname(name).toLowerCase()) ? EXTENSION_ONLY_SCORE : 0;
    };

    const resolvedStart = path.resolve(startDir);
    if (this.allowlist) {
      this.allowlist.assertPathAllowed(resolvedStart, "list");
    }

    if (!fs.existsSync(resolvedStart)) {
      return [];
    }

    const results: FileSearchResult[] = [];

    const walk = async (currentDir: string, currentDepth: number) => {
      if (currentDepth > maxDepth) return;

      let entries: fs.Dirent[] = [];
      try {
        entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
      } catch {
        return; // Sin permisos o inaccesible
      }

      for (const entry of entries) {
        const lowerName = entry.name.toLowerCase();
        if (IGNORED_DIRS.has(lowerName)) continue;
        if (entry.name.startsWith("~$") || entry.name.startsWith(".")) continue;

        const fullPath = path.join(currentDir, entry.name);
        const isDir = entry.isDirectory();

        const score = scoreEntry(entry.name, isDir);
        if (score >= minScore) {
          try {
            const stats = await fs.promises.stat(fullPath);
            results.push({
              name: entry.name,
              fullPath,
              relativePath: path.relative(resolvedStart, fullPath),
              score,
              isDirectory: isDir,
              size: stats.size,
              modifiedAt: stats.mtime,
            });
          } catch {
            // Error leyendo stats
          }
        }

        if (isDir && recursive) {
          await walk(fullPath, currentDepth + 1);
        }
      }
    };

    await walk(resolvedStart, 0);

    // Ordenar de mayor a menor puntuación y luego por fecha más reciente
    results.sort((a, b) => {
      if (Math.abs(b.score - a.score) > 0.05) {
        return b.score - a.score;
      }
      return b.modifiedAt.getTime() - a.modifiedAt.getTime();
    });

    return results.slice(0, maxResults);
  }

  /**
   * Explora un directorio y genera un resumen estructurado y narrable por voz
   */
  async listDirectoryGuided(
    targetDir: string,
    options: { maxItems?: number } = {}
  ): Promise<DirectoryCategorySummary> {
    const { maxItems = 100 } = options;
    const resolved = path.resolve(targetDir);

    if (this.allowlist) {
      this.allowlist.assertPathAllowed(resolved, "list");
    }

    if (!fs.existsSync(resolved)) {
      throw new Error(`DIRECTORIO_NO_EXISTE: El directorio ${resolved} no existe.`);
    }

    const visible = (await fs.promises.readdir(resolved, { withFileTypes: true })).filter(
      (e) => !SYSTEM_DIRS.has(e.name.toLowerCase()) && !e.name.startsWith("~$") && !e.name.startsWith(".")
    );
    const documents: string[] = [];
    const code: string[] = [];
    const media: string[] = [];
    const folders: string[] = [];
    const other: string[] = [];
    const items: Array<{ name: string; isDirectory: boolean; mtime: number }> = [];

    // Every entry is counted; maxItems only trims the returned lists.
    for (let i = 0; i < visible.length; i += STAT_BATCH) {
      const batch = visible.slice(i, i + STAT_BATCH).map(async (entry) => {
        try {
          const st = await fs.promises.stat(path.join(resolved, entry.name));
          return { name: entry.name, isDirectory: st.isDirectory(), mtime: st.mtimeMs };
        } catch {
          return { name: entry.name, isDirectory: entry.isDirectory(), mtime: 0 };
        }
      });
      items.push(...(await Promise.all(batch)));
    }

    // Los más recientes primero
    items.sort((a, b) => b.mtime - a.mtime);
    for (const item of items) {
      const ext = path.extname(item.name).toLowerCase();
      const group = item.isDirectory
        ? folders
        : DOCUMENT_EXTS.has(ext)
          ? documents
          : CODE_EXTS.has(ext)
            ? code
            : MEDIA_EXTS.has(ext)
              ? media
              : other;
      group.push(item.name);
    }
    const recentFiles = items.filter((i) => !i.isDirectory && i.mtime > 0).slice(0, 5).map((i) => i.name);

    // Construir resumen natural para voz
    const totalFiles = documents.length + code.length + media.length + other.length;
    const totalFolders = folders.length;
    const baseName = path.basename(resolved) || resolved;

    const parts: string[] = [];
    if (documents.length > 0) parts.push(`${documents.length} documento${documents.length > 1 ? "s" : ""}`);
    if (code.length > 0) parts.push(`${code.length} archivo${code.length > 1 ? "s" : ""} de código`);
    if (media.length > 0) parts.push(`${media.length} multimedia`);
    if (other.length > 0) parts.push(`${other.length} otro${other.length > 1 ? "s" : ""}`);
    if (totalFolders > 0) parts.push(`${totalFolders} carpeta${totalFolders > 1 ? "s" : ""}`);

    let speechSummary = `En la carpeta ${baseName} encontré `;
    if (parts.length === 0) {
      speechSummary = `La carpeta ${baseName} está vacía.`;
    } else {
      speechSummary += `${parts.join(", ")}. `;
      if (recentFiles.length > 0) {
        speechSummary += `Los más recientes son: ${recentFiles.slice(0, 3).join(", ")}. ¿Deseas que abra o copie alguno de ellos?`;
      } else {
        speechSummary += `¿Qué deseas hacer con ellos?`;
      }
    }

    return {
      dir: resolved,
      totalFiles,
      totalFolders,
      documents: documents.slice(0, maxItems),
      code: code.slice(0, maxItems),
      media: media.slice(0, maxItems),
      folders: folders.slice(0, maxItems),
      other: other.slice(0, maxItems),
      recentFiles,
      speechSummary,
    };
  }
}
