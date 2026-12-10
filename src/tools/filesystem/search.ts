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

const DOCUMENT_EXTS = new Set([".docx", ".doc", ".xlsx", ".xls", ".pdf", ".txt", ".csv", ".md", ".pptx", ".odt"]);
const CODE_EXTS = new Set([".ts", ".js", ".json", ".py", ".html", ".css", ".java", ".c", ".cpp", ".rs", ".go", ".sql"]);
const MEDIA_EXTS = new Set([".png", ".jpg", ".jpeg", ".mp3", ".mp4", ".wav", ".gif", ".webp", ".svg"]);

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
    } = {}
  ): Promise<FileSearchResult[]> {
    const { maxResults = 10, recursive = true, maxDepth = 4, minScore = 0.45, extensions = [] } = options;
    const extensionFilter = new Set(extensions.map((e) => e.toLowerCase()));
    const extensionOnly = normalizeString(query).length === 0 && extensionFilter.size > 0;
    const scoreEntry = (name: string, isDir: boolean): number => {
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

    const entries = await fs.promises.readdir(resolved, { withFileTypes: true });
    const documents: string[] = [];
    const code: string[] = [];
    const media: string[] = [];
    const folders: string[] = [];
    const other: string[] = [];
    const statsList: Array<{ name: string; mtime: Date }> = [];

    for (const entry of entries.slice(0, maxItems)) {
      const lower = entry.name.toLowerCase();
      if (IGNORED_DIRS.has(lower)) continue;
      if (entry.name.startsWith("~$") || entry.name.startsWith(".")) continue;

      if (entry.isDirectory()) {
        folders.push(entry.name);
      } else {
        const ext = path.extname(lower);
        if (DOCUMENT_EXTS.has(ext)) {
          documents.push(entry.name);
        } else if (CODE_EXTS.has(ext)) {
          code.push(entry.name);
        } else if (MEDIA_EXTS.has(ext)) {
          media.push(entry.name);
        } else {
          other.push(entry.name);
        }

        try {
          const st = fs.statSync(path.join(resolved, entry.name));
          statsList.push({ name: entry.name, mtime: st.mtime });
        } catch {
          // Ignore stat fail
        }
      }
    }

    // Ordenar los más recientes
    statsList.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
    const recentFiles = statsList.slice(0, 5).map(s => s.name);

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
      speechSummary += `que está vacía.`;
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
      documents,
      code,
      media,
      folders,
      other,
      recentFiles,
      speechSummary,
    };
  }
}
