import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import type { EVTool } from "../types.js";
import type { Allowlist } from "../../security/allowlist.js";
import { FileSearchEngine } from "./search.js";
import { SmartFileSearch, type FileSearchSource } from "./fileSearchService.js";
import { isExecutablePath, launchWithShell } from "./opener.js";
import type { FolderAlias, ParsedFileQuery } from "./queryParser.js";
import { FOLDER_ALIASES_ALL, matchFolderAlias, resolveFolderAlias } from "./userFolders.js";
import type { IndexSearcher } from "./windowsIndex.js";

export interface FilesystemToolsOptions {
  /**
   * Windows Search index searcher. Omitted/null → recursive walker only (keeps tests hermetic).
   * Production wiring: `createFilesystemTools(allowlist, { windowsIndex: createWindowsIndexSearcher() })`.
   */
  windowsIndex?: IndexSearcher | null;
  /** Defaults to %USERPROFILE%. */
  homeDir?: string;
  /** Defaults to process.cwd(). */
  projectRoot?: string;
  /** Defaults to process.platform (selects explorer.exe vs open/xdg-open). */
  platform?: NodeJS.Platform;
}

export interface FileSearchResultItem {
  name: string;
  fullPath: string;
  score: number;
  isDirectory: boolean;
  size?: number;
  /** ISO 8601 */
  modifiedAt?: string;
}

export interface FileSearchToolOutput {
  query: string;
  results: FileSearchResultItem[];
  source: FileSearchSource;
  parsed: ParsedFileQuery;
}

type ResolutionSource = "path" | FileSearchSource;

/** Minimum ranking score to open/reveal a file found by name instead of an exact path. */
const OPEN_BY_NAME_MIN_SCORE = 0.5;

function toResultItem(f: { name: string; fullPath: string; score: number; isDirectory: boolean; size?: number; modifiedAt?: Date }): FileSearchResultItem {
  return {
    name: f.name,
    fullPath: f.fullPath,
    score: Number(f.score.toFixed(2)),
    isDirectory: f.isDirectory,
    ...(typeof f.size === "number" ? { size: f.size } : {}),
    ...(f.modifiedAt && !Number.isNaN(f.modifiedAt.getTime()) ? { modifiedAt: f.modifiedAt.toISOString() } : {}),
  };
}

export function createFilesystemTools(allowlist: Allowlist, options: FilesystemToolsOptions = {}): Record<string, EVTool> {
  const searchEngine = new FileSearchEngine(allowlist);
  const smartSearch = new SmartFileSearch({
    allowlist,
    index: options.windowsIndex ?? null,
    walker: searchEngine,
    homeDir: options.homeDir,
    projectRoot: options.projectRoot,
  });
  const platform = options.platform ?? process.platform;
  const projectRoot = smartSearch.folders.projectRoot;

  /** Exact path if it exists, otherwise the best match for the text as a spoken query. */
  async function resolveExistingTarget(requested: string): Promise<{ path: string; source: ResolutionSource }> {
    const literal = path.resolve(projectRoot, requested);
    if (fs.existsSync(literal)) return { path: literal, source: "path" };
    const found = await smartSearch.search({ query: requested, maxResults: 1 });
    const top = found.results[0];
    if (top && top.score >= OPEN_BY_NAME_MIN_SCORE) return { path: top.fullPath, source: found.source };
    throw new Error(`ARCHIVO_NO_EXISTE: No se encontró el archivo "${requested}".`);
  }

  /** Refuse to delete an allowed root or a well-known user folder (rm -rf of the whole profile). */
  function assertNotCriticalFolder(target: string): void {
    const critical = [
      ...allowlist.getAllowedRoots(),
      smartSearch.folders.homeDir,
      projectRoot,
      ...FOLDER_ALIASES_ALL.map((alias) => resolveFolderAlias(alias, smartSearch.folders)),
    ].filter((p): p is string => typeof p === "string" && p.length > 0);
    const normalized = path.resolve(target).toLowerCase();
    if (critical.some((p) => path.resolve(p).toLowerCase() === normalized)) {
      throw new Error(`RUTA_PROTEGIDA: No elimino carpetas raíz o carpetas personales (${target}).`);
    }
  }

  const openFile: EVTool<{ path: string }, { path: string; exists: boolean; opened: boolean; source: ResolutionSource }> = {
    name: "open_file",
    description:
      "Abre un archivo con su aplicación predeterminada (explorer.exe, sin shell). Acepta ruta o nombre hablado; nunca abre ejecutables/scripts (LOW)",
    inputSchema: z.object({ path: z.string().min(1) }),
    riskLevel: "LOW",
    async execute(input) {
      const target = await resolveExistingTarget(input.path);
      allowlist.assertPathAllowed(target.path, "open");
      if (!fs.statSync(target.path).isDirectory() && isExecutablePath(target.path)) {
        throw new Error(
          `EJECUTABLE_BLOQUEADO: Por seguridad no abro programas ni scripts (${path.basename(target.path)}). Usa una aplicación permitida.`,
        );
      }
      launchWithShell(target.path, "open", platform);
      return { success: true, tool: "open_file", data: { path: target.path, exists: true, opened: true, source: target.source } };
    },
  };

  const revealInExplorer: EVTool<{ path: string }, { path: string; revealed: boolean; source: ResolutionSource }> = {
    name: "reveal_in_explorer",
    description: "Muestra un archivo seleccionado en el Explorador de Windows (explorer /select). Acepta ruta o nombre hablado (LOW)",
    inputSchema: z.object({ path: z.string().min(1) }),
    riskLevel: "LOW",
    async execute(input) {
      const target = await resolveExistingTarget(input.path);
      allowlist.assertPathAllowed(target.path, "open");
      launchWithShell(target.path, "reveal", platform);
      return { success: true, tool: "reveal_in_explorer", data: { path: target.path, revealed: true, source: target.source } };
    },
  };

  const openUserFolder: EVTool<
    { folder: string },
    { folder: string; path: string; alias?: FolderAlias; opened: boolean; source: "alias" | ResolutionSource }
  > = {
    name: "open_user_folder",
    description:
      "Abre una carpeta en el Explorador: alias (descargas, escritorio, documentos, imágenes, música, videos, proyecto), ruta o nombre de carpeta (LOW)",
    inputSchema: z.object({ folder: z.string().min(1) }),
    riskLevel: "LOW",
    async execute(input) {
      const alias = matchFolderAlias(input.folder);
      let resolved: { path: string; source: "alias" | ResolutionSource } | undefined;
      if (alias) {
        const dir = resolveFolderAlias(alias, smartSearch.folders);
        if (dir) resolved = { path: dir, source: "alias" };
      } else if (path.isAbsolute(input.folder) && fs.existsSync(input.folder)) {
        resolved = { path: path.resolve(input.folder), source: "path" };
      } else {
        const found = await smartSearch.search({ query: input.folder, foldersOnly: true, maxResults: 1 });
        const top = found.results[0];
        if (top && top.score >= OPEN_BY_NAME_MIN_SCORE) resolved = { path: top.fullPath, source: found.source };
      }
      if (!resolved) throw new Error(`CARPETA_NO_EXISTE: No encontré la carpeta "${input.folder}".`);
      allowlist.assertPathAllowed(resolved.path, "open");
      if (!fs.statSync(resolved.path).isDirectory()) {
        throw new Error(`CARPETA_NO_EXISTE: "${resolved.path}" no es una carpeta.`);
      }
      launchWithShell(resolved.path, "open", platform);
      return {
        success: true,
        tool: "open_user_folder",
        data: { folder: input.folder, path: resolved.path, ...(alias ? { alias } : {}), opened: true, source: resolved.source },
      };
    },
  };

  const createFile: EVTool<{ path: string; content?: string }, { path: string; created: boolean }> = {
    name: "create_file",
    description: "Crea archivo con contenido (MEDIUM)",
    inputSchema: z.object({ path: z.string().min(1), content: z.string().optional() }),
    riskLevel: "MEDIUM",
    async execute(input) {
      allowlist.assertPathAllowed(input.path, "write");
      const resolved = path.resolve(input.path);
      await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
      await fs.promises.writeFile(resolved, input.content ?? "", "utf-8");
      return { success: true, tool: "create_file", data: { path: resolved, created: true } };
    },
  };

  const readFile: EVTool<{ path: string }, { path: string; content: string }> = {
    name: "read_file",
    description: "Lee archivo local (READ_ONLY) — solo proyecto/data",
    inputSchema: z.object({ path: z.string().min(1) }),
    riskLevel: "READ_ONLY",
    async execute(input) {
      allowlist.assertPathAllowed(input.path, "read");
      const resolved = path.resolve(input.path);
      const content = await fs.promises.readFile(resolved, "utf-8");
      return { success: true, tool: "read_file", data: { path: resolved, content: content.slice(0, 8000) } };
    },
  };

  const listFiles: EVTool<{ dir: string }, { dir: string; files: string[] }> = {
    name: "search_files",
    description: "Lista archivos en directorio (READ_ONLY)",
    inputSchema: z.object({ dir: z.string().min(1) }),
    riskLevel: "READ_ONLY",
    async execute(input) {
      allowlist.assertPathAllowed(input.dir, "list");
      const resolved = path.resolve(input.dir);
      const entries = await fs.promises.readdir(resolved);
      return { success: true, tool: "search_files", data: { dir: resolved, files: entries.slice(0, 50) } };
    },
  };

  const renameFile: EVTool<{ from: string; to: string }, { from: string; to: string }> = {
    name: "rename_file",
    description: "Renombra/mueve archivo (MEDIUM)",
    inputSchema: z.object({ from: z.string().min(1), to: z.string().min(1) }),
    riskLevel: "MEDIUM",
    async execute(input) {
      allowlist.assertPathAllowed(input.from, "write");
      allowlist.assertPathAllowed(input.to, "write");
      const from = path.resolve(input.from);
      const to = path.resolve(input.to);
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      await fs.promises.rename(from, to);
      return { success: true, tool: "rename_file", data: { from, to } };
    },
  };

  const copyFile: EVTool<{ from: string; to: string }, { from: string; to: string; copied: boolean }> = {
    name: "copy_file",
    description: "Copia un archivo a otra ubicación (MEDIUM)",
    inputSchema: z.object({ from: z.string().min(1), to: z.string().min(1) }),
    riskLevel: "MEDIUM",
    async execute(input) {
      allowlist.assertPathAllowed(input.from, "copy");
      allowlist.assertPathAllowed(input.to, "write");
      const from = path.resolve(input.from);
      const to = path.resolve(input.to);
      if (!fs.existsSync(from)) {
        throw new Error(`ARCHIVO_NO_EXISTE: El archivo de origen ${from} no existe.`);
      }
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      await fs.promises.copyFile(from, to);
      return { success: true, tool: "copy_file", data: { from, to, copied: true } };
    },
  };

  const deleteFile: EVTool<{ path: string }, { path: string; deleted: boolean }> = {
    name: "delete_file",
    description: "Elimina permanentemente un archivo (HIGH — requiere confirmación obligatoria del usuario)",
    inputSchema: z.object({ path: z.string().min(1) }),
    riskLevel: "HIGH",
    async execute(input) {
      allowlist.assertPathAllowed(input.path, "delete");
      const resolved = path.resolve(input.path);
      if (!fs.existsSync(resolved)) {
        throw new Error(`ARCHIVO_NO_EXISTE: El archivo ${resolved} no existe.`);
      }
      assertNotCriticalFolder(resolved);
      const st = await fs.promises.stat(resolved);
      if (st.isDirectory()) {
        await fs.promises.rm(resolved, { recursive: true, force: true });
      } else {
        await fs.promises.unlink(resolved);
      }
      return { success: true, tool: "delete_file", data: { path: resolved, deleted: true } };
    },
  };

  const searchFilesFuzzy: EVTool<{ query: string; dir?: string; recursive?: boolean; maxResults?: number }, FileSearchToolOutput> = {
    name: "search_files_fuzzy",
    description:
      "Busca archivos por nombre (frase hablada o nombre limpio): índice de Windows en todo el perfil y, si falla, recorrido de carpetas (READ_ONLY)",
    inputSchema: z.object({
      query: z.string().min(1),
      dir: z.string().optional(),
      recursive: z.boolean().optional(),
      maxResults: z.number().optional(),
    }),
    riskLevel: "READ_ONLY",
    async execute(input) {
      const found = await smartSearch.search({
        query: input.query,
        dir: input.dir,
        recursive: input.recursive,
        maxResults: input.maxResults,
      });
      return {
        success: true,
        tool: "search_files_fuzzy",
        data: { query: input.query, results: found.results.map(toResultItem), source: found.source, parsed: found.parsed },
      };
    },
  };

  const listDirectoryGuided: EVTool<
    { dir: string },
    { dir: string; speechSummary: string; totalFiles: number; totalFolders: number; recentFiles: string[] }
  > = {
    name: "list_directory_guided",
    description: "Explora y clasifica archivos en un directorio con resumen hablado (READ_ONLY)",
    inputSchema: z.object({ dir: z.string().min(1) }),
    riskLevel: "READ_ONLY",
    async execute(input) {
      const targetDir = smartSearch.resolveDirArgument(input.dir) ?? path.resolve(input.dir);
      allowlist.assertPathAllowed(targetDir, "list");
      const summary = await searchEngine.listDirectoryGuided(targetDir);
      return {
        success: true,
        tool: "list_directory_guided",
        data: {
          dir: summary.dir,
          speechSummary: summary.speechSummary,
          totalFiles: summary.totalFiles,
          totalFolders: summary.totalFolders,
          recentFiles: summary.recentFiles,
        },
      };
    },
  };

  return {
    open_file: openFile,
    reveal_in_explorer: revealInExplorer,
    open_user_folder: openUserFolder,
    create_file: createFile,
    read_file: readFile,
    search_files: listFiles,
    rename_file: renameFile,
    copy_file: copyFile,
    delete_file: deleteFile,
    search_files_fuzzy: searchFilesFuzzy,
    list_directory_guided: listDirectoryGuided,
  };
}
