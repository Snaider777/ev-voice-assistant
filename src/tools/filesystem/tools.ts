import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import type { EVTool } from "../types.js";
import type { Allowlist } from "../../security/allowlist.js";
import { FileSearchEngine } from "./search.js";
import { SmartFileSearch, type FileSearchSource } from "./fileSearchService.js";
import { FileLocator } from "./locator.js";
import { OfficeDocumentExtractor } from "./officeExtractor.js";
import { isExecutablePath, isOpenablePath, launchWithShell, type OpenMode } from "./opener.js";
import type { FolderAlias, ParsedFileQuery } from "./queryParser.js";
import type { RecycleBin, RecycleFailure } from "./recycleBin.js";
import { assertAllowed, guarded, ToolError } from "./toolError.js";
import { FOLDER_ALIASES_ALL, matchFolderAlias, resolveFolderAlias } from "./userFolders.js";
import type { IndexSearcher } from "./windowsIndex.js";

export interface FilesystemToolsOptions {
  /**
   * Windows Search index searcher. Omitted/null → recursive walker only (keeps tests hermetic).
   * Production wiring: `createFilesystemTools(allowlist, { windowsIndex: createWindowsIndexSearcher() })`.
   */
  windowsIndex?: IndexSearcher | null;
  /**
   * Recycle Bin used by delete_file. Omitted/null → delete_file refuses to act (keeps tests hermetic).
   * Production wiring: `recycleBin: createRecycleBin()`.
   */
  recycleBin?: RecycleBin | null;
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

/** read_file limits: bytes read from disk and characters returned. */
const READ_MAX_BYTES = 256 * 1024;
const READ_MAX_CHARS = 8000;
const OFFICE_MAX_BYTES = 20 * 1024 * 1024;

const RECYCLE_ERRORS: Record<RecycleFailure, string> = {
  DISABLED: "La Papelera está desactivada en esa unidad, así que no lo borré: se perdería para siempre.",
  DRIVE: "Esa unidad no tiene Papelera, así que no lo borré: se perdería para siempre.",
  TOOBIG: "El archivo no cabe en la Papelera, así que no lo borré: se perdería para siempre.",
  MISSING: "Ese archivo ya no existe.",
  FAILED: "No pude enviarlo a la Papelera. Puede que esté abierto en otro programa.",
};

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

  const locator = new FileLocator(allowlist, smartSearch.folders);

  /** Exact path if it exists, otherwise the best match for the text as a spoken query. */
  async function resolveExistingTarget(requested: string): Promise<{ path: string; source: ResolutionSource }> {
    const literal = path.resolve(projectRoot, requested);
    // Checked before touching the disk: the path may be on another computer. A name without folders is always local.
    if (path.isAbsolute(requested)) assertAllowed(allowlist, literal, "open");
    if (fs.existsSync(literal)) return { path: literal, source: "path" };
    const found = await smartSearch.search({ query: requested, maxResults: 1 });
    const top = found.results[0];
    const askedForNewest = found.parsed.recent === true && found.parsed.terms.length === 0;
    if (top && (askedForNewest || top.score >= OPEN_BY_NAME_MIN_SCORE)) return { path: top.fullPath, source: found.source };
    throw new ToolError("ARCHIVO_NO_EXISTE", `No encontré ningún archivo que coincida con "${requested}".`);
  }

  /** Refuse to touch a root, a personal folder, EV's own folder or any folder that contains one of them. */
  function assertNotCriticalFolder(target: string): void {
    const critical = [
      ...allowlist.getAllowedRoots(),
      smartSearch.folders.homeDir,
      projectRoot,
      ...FOLDER_ALIASES_ALL.map((alias) => resolveFolderAlias(alias, smartSearch.folders)),
    ].filter((p): p is string => typeof p === "string" && p.length > 0);
    const isInside = (p: string): boolean => {
      const rel = path.relative(target.toLowerCase(), path.resolve(p).toLowerCase());
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    };
    if (critical.some(isInside)) {
      throw new ToolError("RUTA_PROTEGIDA", "Esa es una carpeta principal o contiene carpetas personales. No la modifico.");
    }
  }

  function launch(target: string, mode: OpenMode): void {
    if (!launchWithShell(target, mode, platform)) throw new ToolError("NO_SE_PUDO_ABRIR", "No pude iniciar el Explorador de Windows.");
  }

  function assertFree(target: string): void {
    if (fs.existsSync(target)) {
      throw new ToolError("ARCHIVO_YA_EXISTE", `Ya existe ${locator.describe(target)}. No lo reemplacé. Dime otro nombre.`, { path: target });
    }
  }

  const isFolder = (target: string): boolean => fs.statSync(target).isDirectory();

  /** File to delete. Folders are refused: a path cut short by the speech recognizer must not take a whole folder. */
  function deleteTarget(requested: string): string {
    const target = locator.existing(requested, "delete");
    assertNotCriticalFolder(target);
    const st = fs.lstatSync(target);
    if (st.isDirectory()) throw new ToolError("ES_CARPETA", `"${path.basename(target)}" es una carpeta y solo borro archivos sueltos.`);
    if (!st.isFile()) throw new ToolError("NO_ES_ARCHIVO", `"${path.basename(target)}" es un enlace, no un archivo normal. No lo borré.`);
    return target;
  }

  /** Source and destination of a copy or a move, checked against the allowlist. */
  function transferTargets(input: { from: string; to: string }, op: "copy" | "write"): { from: string; to: string } {
    const from = locator.existing(input.from, op);
    const to = locator.destination(input.to, from);
    assertAllowed(allowlist, to, "write");
    return { from, to };
  }

  /** The question names the exact file. If it cannot be resolved yet, running the tool will explain why. */
  function question(build: () => string, fallback: string): string {
    try {
      return build();
    } catch {
      return fallback;
    }
  }

  const openFile: EVTool<{ path: string }, { path: string; exists: boolean; opened: boolean; source: ResolutionSource }> = {
    name: "open_file",
    description:
      "Abre un archivo con su aplicación predeterminada (explorer.exe, sin shell). Acepta ruta o nombre hablado; nunca abre ejecutables/scripts (LOW)",
    inputSchema: z.object({ path: z.string().min(1) }),
    riskLevel: "LOW",
    confirmation: (input) => `Voy a abrir "${path.basename(input.path)}". ¿Lo abro?`,
    describe: (out) => `Listo, abrí ${locator.describe(out.path)}.`,
    execute: guarded("open_file", async (input) => {
      const target = await resolveExistingTarget(input.path);
      assertAllowed(allowlist, target.path, "open");
      if (!isFolder(target.path)) {
        // A link called "tarea.pdf" may point to a program: the real file decides.
        const real = fs.realpathSync.native(target.path);
        const name = path.basename(target.path);
        if (isExecutablePath(target.path) || isExecutablePath(real)) {
          throw new ToolError(
            "EJECUTABLE_BLOQUEADO",
            `Por seguridad no abro programas ni scripts como "${name}". Puedo mostrarte dónde está o abrirlo en Visual Studio Code.`,
          );
        }
        if (!isOpenablePath(target.path) || !isOpenablePath(real)) {
          throw new ToolError("TIPO_NO_PERMITIDO", `No reconozco el tipo de "${name}", así que no lo abro. Puedo mostrarte dónde está.`);
        }
      }
      launch(target.path, "open");
      return { path: target.path, exists: true, opened: true, source: target.source };
    }),
  };

  const revealInExplorer: EVTool<{ path: string }, { path: string; revealed: boolean; source: ResolutionSource }> = {
    name: "reveal_in_explorer",
    description: "Muestra un archivo seleccionado en el Explorador de Windows (explorer /select). Acepta ruta o nombre hablado (LOW)",
    inputSchema: z.object({ path: z.string().min(1) }),
    riskLevel: "LOW",
    confirmation: (input) => `Voy a mostrar "${path.basename(input.path)}" en el Explorador. ¿Lo muestro?`,
    describe: (out) => `Listo, te muestro ${locator.describe(out.path)}.`,
    execute: guarded("reveal_in_explorer", async (input) => {
      const target = await resolveExistingTarget(input.path);
      assertAllowed(allowlist, target.path, "open");
      launch(target.path, "reveal");
      return { path: target.path, revealed: true, source: target.source };
    }),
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
    confirmation: (input) => `Voy a abrir la carpeta "${path.basename(input.folder)}". ¿La abro?`,
    describe: (out) => `Listo, abrí la carpeta ${path.basename(out.path)}.`,
    execute: guarded("open_user_folder", async (input) => {
      const alias = matchFolderAlias(input.folder);
      const resolved = await resolveFolder(input.folder);
      if (!resolved) throw new ToolError("CARPETA_NO_EXISTE", `No encontré la carpeta "${input.folder}".`);
      assertAllowed(allowlist, resolved.path, "open");
      if (!isFolder(resolved.path)) throw new ToolError("CARPETA_NO_EXISTE", `"${path.basename(resolved.path)}" no es una carpeta.`);
      launch(resolved.path, "open");
      return { folder: input.folder, path: resolved.path, ...(alias ? { alias } : {}), opened: true, source: resolved.source };
    }),
  };

  /** Personal folder, exact path or a folder found by name. */
  async function resolveFolder(requested: string): Promise<{ path: string; source: "alias" | ResolutionSource } | undefined> {
    const alias = matchFolderAlias(requested);
    if (alias) {
      const dir = resolveFolderAlias(alias, smartSearch.folders);
      return dir ? { path: dir, source: "alias" } : undefined;
    }
    if (path.isAbsolute(requested)) {
      assertAllowed(allowlist, requested, "open");
      return fs.existsSync(requested) ? { path: path.resolve(requested), source: "path" } : undefined;
    }
    const found = await smartSearch.search({ query: requested, foldersOnly: true, maxResults: 1 });
    const top = found.results[0];
    return top && top.score >= OPEN_BY_NAME_MIN_SCORE ? { path: top.fullPath, source: found.source } : undefined;
  }

  /** Like resolveFolder, but a folder inside the project ("./docs") wins over a similar name elsewhere. */
  async function resolveListedFolder(requested: string): Promise<string> {
    const exact = smartSearch.resolveDirArgument(requested);
    if (exact) return exact;
    if (/[\\/]|^\.+$/.test(requested)) assertAllowed(allowlist, path.resolve(projectRoot, requested), "list");
    const found = await resolveFolder(requested);
    if (!found) throw new ToolError("CARPETA_NO_EXISTE", `No encontré la carpeta "${requested}".`);
    assertAllowed(allowlist, found.path, "list");
    return found.path;
  }

  const createFile: EVTool<{ path: string; content?: string }, { path: string; created: boolean }> = {
    name: "create_file",
    description: "Crea un archivo nuevo con contenido; un nombre sin carpeta va a Documentos. Nunca reemplaza uno existente (MEDIUM)",
    inputSchema: z.object({ path: z.string().min(1), content: z.string().optional() }),
    riskLevel: "MEDIUM",
    confirmation: (input) =>
      question(() => `Voy a crear ${locator.describe(locator.newFile(input.path))}. ¿Lo creo?`, `Voy a crear "${input.path}". ¿Lo creo?`),
    describe: (out) => `Listo, creé ${locator.describe(out.path)}.`,
    execute: guarded("create_file", async (input) => {
      const target = locator.newFile(input.path);
      assertAllowed(allowlist, target, "write");
      assertFree(target);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      // "wx" fails if the file appears in the meantime.
      await fs.promises.writeFile(target, input.content ?? "", { encoding: "utf-8", flag: "wx" });
      return { path: target, created: true };
    }),
  };

  const readFile: EVTool<{ path: string }, { path: string; content: string; truncated: boolean }> = {
    name: "read_file",
    description: "Lee el texto de un archivo local, también Word (.docx) y Excel (.xlsx) (READ_ONLY)",
    inputSchema: z.object({ path: z.string().min(1) }),
    riskLevel: "READ_ONLY",
    execute: guarded("read_file", async (input) => {
      const target = locator.existing(input.path, "read");
      if (isFolder(target)) throw new ToolError("ES_CARPETA", `"${path.basename(target)}" es una carpeta, no un archivo.`);
      const text = await readText(target);
      return { path: target, content: text.content.slice(0, READ_MAX_CHARS), truncated: text.partial || text.content.length > READ_MAX_CHARS };
    }),
  };

  const listFiles: EVTool<{ dir: string }, { dir: string; files: string[]; total: number }> = {
    name: "search_files",
    description: "Lista archivos en directorio (READ_ONLY)",
    inputSchema: z.object({ dir: z.string().min(1) }),
    riskLevel: "READ_ONLY",
    describe: (out) => {
      if (out.total === 0) return `La carpeta ${path.basename(out.dir)} está vacía.`;
      const shown = out.files.slice(0, 5);
      const rest = out.total > shown.length ? ` y ${out.total - shown.length} más` : "";
      return `En ${path.basename(out.dir)} hay ${out.total} elemento${out.total === 1 ? "" : "s"}: ${shown.join(", ")}${rest}.`;
    },
    execute: guarded("search_files", async (input) => {
      const dir = await resolveListedFolder(input.dir);
      const entries = await fs.promises.readdir(dir);
      return { dir, files: entries.slice(0, 50), total: entries.length };
    }),
  };

  const renameFile: EVTool<{ from: string; to: string }, { from: string; to: string }> = {
    name: "rename_file",
    description: "Renombra o mueve un archivo sin reemplazar otro (MEDIUM)",
    inputSchema: z.object({ from: z.string().min(1), to: z.string().min(1) }),
    riskLevel: "MEDIUM",
    confirmation: (input) =>
      question(() => {
        const { from, to } = transferTargets(input, "write");
        return path.dirname(from) === path.dirname(to)
          ? `Voy a cambiar el nombre de ${locator.describe(from)} a "${path.basename(to)}". ¿Lo cambio?`
          : `Voy a mover ${locator.describe(from)} a ${locator.folderLabel(to)} como "${path.basename(to)}". ¿Lo muevo?`;
      }, `Voy a mover "${input.from}" a "${input.to}". ¿Lo muevo?`),
    describe: (out) =>
      path.dirname(out.from) === path.dirname(out.to)
        ? `Listo, "${path.basename(out.from)}" ahora se llama "${path.basename(out.to)}".`
        : `Listo, moví "${path.basename(out.from)}" a ${locator.folderLabel(out.to)}.`,
    execute: guarded("rename_file", async (input) => {
      const { from, to } = transferTargets(input, "write");
      assertNotCriticalFolder(from);
      // Changing only upper/lower case points to the same file on Windows.
      if (from === to || from.toLowerCase() !== to.toLowerCase()) assertFree(to);
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      await fs.promises.rename(from, to);
      return { from, to };
    }),
  };

  const copyFile: EVTool<{ from: string; to: string }, { from: string; to: string; copied: boolean }> = {
    name: "copy_file",
    description: "Copia un archivo a otra carpeta o con otro nombre, sin reemplazar otro (MEDIUM)",
    inputSchema: z.object({ from: z.string().min(1), to: z.string().min(1) }),
    riskLevel: "MEDIUM",
    confirmation: (input) =>
      question(() => {
        const { from, to } = transferTargets(input, "copy");
        const newName = path.basename(from) === path.basename(to) ? "" : ` como "${path.basename(to)}"`;
        return `Voy a copiar ${locator.describe(from)} a ${locator.folderLabel(to)}${newName}. ¿Lo copio?`;
      }, `Voy a copiar "${input.from}" a "${input.to}". ¿Lo copio?`),
    describe: (out) => `Listo, copié "${path.basename(out.from)}": la copia es ${locator.describe(out.to)}.`,
    execute: guarded("copy_file", async (input) => {
      const { from, to } = transferTargets(input, "copy");
      if (isFolder(from)) throw new ToolError("ES_CARPETA", `"${path.basename(from)}" es una carpeta y solo copio archivos sueltos.`);
      assertFree(to);
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
      return { from, to, copied: true };
    }),
  };

  const deleteFile: EVTool<{ path: string }, { path: string; deleted: boolean; recycled: boolean }> = {
    name: "delete_file",
    description: "Envía un archivo a la Papelera de reciclaje; nunca borra de forma permanente ni borra carpetas (HIGH, siempre pide confirmación)",
    inputSchema: z.object({ path: z.string().min(1) }),
    riskLevel: "HIGH",
    confirmation: (input) =>
      question(
        () => `Voy a enviar ${locator.describe(deleteTarget(input.path))} a la Papelera. ¿Lo borro?`,
        `Voy a enviar "${input.path}" a la Papelera. ¿Lo borro?`,
      ),
    describe: (out) => `Listo, envié "${path.basename(out.path)}" a la Papelera. Puedes recuperarlo desde ahí.`,
    execute: guarded("delete_file", async (input) => {
      const target = deleteTarget(input.path);
      if (!options.recycleBin) throw new ToolError("PAPELERA_NO_DISPONIBLE", "No puedo usar la Papelera en este equipo, así que no borré nada.");
      const result = await options.recycleBin.trash(target);
      if (!result.ok) throw new ToolError(`PAPELERA_${result.reason}`, RECYCLE_ERRORS[result.reason]);
      return { path: target, deleted: true, recycled: true };
    }),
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
    describe: (out) => {
      if (out.results.length === 0) return "No encontré ningún archivo que coincida.";
      const top = out.results.slice(0, 3).map((r) => locator.describe(r.fullPath));
      return out.results.length === 1 ? `Encontré ${top[0]}.` : `Encontré ${out.results.length} resultados. Los primeros son: ${top.join("; ")}.`;
    },
    execute: guarded("search_files_fuzzy", async (input) => {
      const found = await smartSearch.search({
        query: input.query,
        dir: input.dir,
        recursive: input.recursive,
        maxResults: input.maxResults,
      });
      return { query: input.query, results: found.results.map(toResultItem), source: found.source, parsed: found.parsed };
    }),
  };

  const listDirectoryGuided: EVTool<
    { dir: string },
    { dir: string; speechSummary: string; totalFiles: number; totalFolders: number; recentFiles: string[] }
  > = {
    name: "list_directory_guided",
    description: "Explora y clasifica archivos en un directorio con resumen hablado (READ_ONLY)",
    inputSchema: z.object({ dir: z.string().min(1) }),
    riskLevel: "READ_ONLY",
    describe: (out) => out.speechSummary,
    execute: guarded("list_directory_guided", async (input) => {
      const { dir, speechSummary, totalFiles, totalFolders, recentFiles } = await searchEngine.listDirectoryGuided(
        await resolveListedFolder(input.dir),
      );
      return { dir, speechSummary, totalFiles, totalFolders, recentFiles };
    }),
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

/** Text of a file. Binary files are refused instead of returning garbage. */
async function readText(target: string): Promise<{ content: string; partial: boolean }> {
  const ext = path.extname(target).toLowerCase();
  const { size } = await fs.promises.stat(target);
  if (ext === ".docx" || ext === ".xlsx") {
    if (size > OFFICE_MAX_BYTES) throw new ToolError("ARCHIVO_MUY_GRANDE", "Ese documento es demasiado grande para leerlo.");
    if (ext === ".docx") {
      const { fullText, truncated } = await OfficeDocumentExtractor.extractDocx(target);
      return { content: fullText, partial: truncated };
    }
    const { sheets, truncated } = await OfficeDocumentExtractor.extractXlsx(target);
    return { content: sheets.map((s) => `${s.sheetName}\n${s.markdownTable}`).join("\n"), partial: truncated };
  }

  const handle = await fs.promises.open(target, "r");
  try {
    const buffer = Buffer.alloc(Math.min(size, READ_MAX_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, bytesRead);
    const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
    if (!utf16 && bytes.includes(0)) throw new ToolError("NO_ES_TEXTO", `"${path.basename(target)}" no es un archivo de texto, no puedo leerlo.`);
    return { content: bytes.toString(utf16 ? "utf16le" : "utf-8").replace(/^\uFEFF/, ""), partial: size > bytesRead };
  } finally {
    await handle.close();
  }
}
