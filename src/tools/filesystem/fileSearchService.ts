/**
 * Smart file search: spoken query → Windows Search index (whole profile or a folder)
 * → fallback recursive walker → allowlist filter → ranking.
 */
import fs from "node:fs";
import path from "node:path";
import type { Allowlist } from "../../security/allowlist.js";
import { normalizeString } from "./fuzzy.js";
import { parseFileQuery, type ParsedFileQuery } from "./queryParser.js";
import { rankCandidates, type RankableFile, type RankedFile } from "./ranking.js";
import { FileSearchEngine } from "./search.js";
import { defaultSearchFolders, matchFolderAlias, resolveFolderAlias, type UserFolderContext } from "./userFolders.js";
import type { IndexSearcher } from "./windowsIndex.js";

export type FileSearchSource = "index" | "walk";

export interface SmartSearchInput {
  /** Raw spoken text ("busca el pdf del segundo parcial") or a clean name ("informe.pdf"). */
  query: string;
  /** Folder alias ("descargas"), absolute path, or project-relative path. */
  dir?: string;
  recursive?: boolean;
  maxResults?: number;
  /** Only return directories (open_user_folder). */
  foldersOnly?: boolean;
}

export interface SmartSearchOutput {
  parsed: ParsedFileQuery;
  results: RankedFile<RankableFile>[];
  source: FileSearchSource;
  /** Directories that were searched. */
  scope: string[];
}

export interface SmartFileSearchOptions {
  allowlist: Allowlist;
  index?: IndexSearcher | null;
  walker?: FileSearchEngine;
  homeDir?: string;
  projectRoot?: string;
}

interface SearchScope {
  dirs: string[];
  indexScope?: string;
  folderHint?: string;
}

const DEFAULT_MAX_RESULTS = 10;
const MAX_RESULTS_CAP = 50;
const INDEX_CANDIDATES = 50;
const WALKER_CANDIDATES_PER_DIR = 40;
/** Date windows are applied afterwards, so more candidates are needed. */
const WALKER_CANDIDATES_WITH_DATES = 1000;
/** Ranked results below this are noise. */
const MIN_RANK_SCORE = 0.35;

export class SmartFileSearch {
  private readonly allowlist: Allowlist;
  private readonly index: IndexSearcher | null;
  private readonly walker: FileSearchEngine;
  readonly folders: UserFolderContext;

  constructor(options: SmartFileSearchOptions) {
    this.allowlist = options.allowlist;
    this.index = options.index ?? null;
    this.walker = options.walker ?? new FileSearchEngine(options.allowlist);
    this.folders = {
      homeDir: options.homeDir ?? process.env.USERPROFILE ?? "",
      projectRoot: options.projectRoot ?? path.resolve("."),
    };
  }

  async search(input: SmartSearchInput): Promise<SmartSearchOutput> {
    const parsedRaw = parseFileQuery(input.query, { foldersOnly: input.foldersOnly });
    const scope = this.resolveScope(input.dir, parsedRaw);
    const parsed: ParsedFileQuery = {
      ...parsedRaw,
      wantsFolder: parsedRaw.wantsFolder || input.foldersOnly === true,
      ...(scope.folderHint && !parsedRaw.folderHint ? { folderHint: scope.folderHint } : {}),
    };
    const limit = Math.min(MAX_RESULTS_CAP, Math.max(1, input.maxResults ?? DEFAULT_MAX_RESULTS));

    const found = await this.find(parsed, scope, limit, input);
    if (found.results.length > 0 || !parsed.typeWords || parsed.wantsFolder) return { ...found, parsed };

    // "código postal": the word was not a file type but part of the name.
    const { typeWords, ...rest } = parsed;
    const byName: ParsedFileQuery = { ...rest, terms: [...new Set([...parsed.terms, ...typeWords])], extensions: [] };
    const retry = await this.find(byName, scope, limit, input);
    const results = retry.results.filter((r) => typeWords.every((w) => normalizeString(r.name).includes(w)));
    return results.length > 0 ? { ...retry, results, parsed: byName } : { ...found, parsed };
  }

  private async find(
    parsed: ParsedFileQuery,
    scope: SearchScope,
    limit: number,
    input: SmartSearchInput,
  ): Promise<Omit<SmartSearchOutput, "parsed">> {
    const foldersOnly = input.foldersOnly === true;
    const hasName = parsed.terms.length > 0 || parsed.extensions.length > 0;
    if (!hasName && !parsed.recent && !parsed.since) return { results: [], source: "walk", scope: scope.dirs };

    if (hasName && this.index && scope.indexScope) {
      const rows = await this.index.search({
        terms: parsed.terms,
        extensions: parsed.extensions,
        scope: scope.indexScope,
        maxResults: INDEX_CANDIDATES,
      });
      if (rows) {
        const ranked = this.rankAllowed(rows, parsed, limit, foldersOnly);
        if (ranked.length > 0) return { results: ranked, source: "index", scope: [scope.indexScope] };
      }
    }

    const walked = await this.walk(parsed, scope.dirs, input.recursive ?? true);
    return { results: this.rankAllowed(walked, parsed, limit, foldersOnly), source: "walk", scope: scope.dirs };
  }

  /**
   * Resolve a `dir` argument (alias, absolute or project-relative) to an existing, allowed
   * directory. Returns undefined when it is not a known/existing folder.
   */
  resolveDirArgument(dir: string): string | undefined {
    const trimmed = dir.trim();
    if (!trimmed) return undefined;
    const alias = matchFolderAlias(trimmed);
    const candidate = alias
      ? resolveFolderAlias(alias, this.folders)
      : path.isAbsolute(trimmed)
        ? trimmed
        : path.resolve(this.folders.projectRoot, trimmed);
    // Checked before touching the disk: the path may be on another computer.
    return candidate && this.allowlist.isPathAllowed(candidate, "list") && isDirectory(candidate) ? candidate : undefined;
  }

  private resolveScope(dir: string | undefined, parsed: ParsedFileQuery): SearchScope {
    if (dir && dir.trim() && dir.trim() !== ".") {
      const resolved = this.resolveDirArgument(dir);
      if (resolved) return { dirs: [resolved], indexScope: resolved };
      // Explicit but unusable absolute path → nothing to search (previous behavior).
      if (path.isAbsolute(dir.trim())) return { dirs: [] };
      // Unknown folder name ("tareas") → default scope, ranked towards that folder.
      return { ...this.defaultScope(), folderHint: normalizeString(dir) };
    }
    if (parsed.folderAlias) {
      const aliasDir = resolveFolderAlias(parsed.folderAlias, this.folders);
      if (aliasDir) return { dirs: [aliasDir], indexScope: aliasDir };
    }
    return this.defaultScope();
  }

  private defaultScope(): SearchScope {
    const home = this.folders.homeDir;
    return { dirs: defaultSearchFolders(this.folders), ...(path.isAbsolute(home) ? { indexScope: home } : {}) };
  }

  private async walk(parsed: ParsedFileQuery, dirs: readonly string[], recursive: boolean): Promise<RankableFile[]> {
    const query = parsed.terms.join(" ");
    const found: RankableFile[] = [];
    for (const dir of dirs) {
      try {
        const hits = await this.walker.search(query, dir, {
          recursive,
          maxResults: parsed.since ? WALKER_CANDIDATES_WITH_DATES : WALKER_CANDIDATES_PER_DIR,
          extensions: parsed.extensions,
          anyFile: parsed.recent === true || parsed.since !== undefined,
        });
        for (const hit of hits) {
          found.push({ name: hit.name, fullPath: hit.fullPath, isDirectory: hit.isDirectory, modifiedAt: hit.modifiedAt, size: hit.size });
        }
      } catch {
        // Directory not allowed or unreadable: skip it, keep searching the others.
      }
    }
    return found;
  }

  private rankAllowed(
    candidates: readonly RankableFile[],
    parsed: ParsedFileQuery,
    limit: number,
    foldersOnly: boolean,
  ): RankedFile<RankableFile>[] {
    const filtered = candidates.filter((c) => {
      if (foldersOnly && !c.isDirectory) return false;
      if (parsed.since && !(c.modifiedAt && c.modifiedAt >= parsed.since)) return false;
      if (parsed.until && !(c.modifiedAt && c.modifiedAt < parsed.until)) return false;
      if (parsed.extensions.length > 0 && !parsed.wantsFolder) {
        if (c.isDirectory || !parsed.extensions.includes(path.extname(c.name).toLowerCase())) return false;
      }
      return this.allowlist.isPathAllowed(c.fullPath, "list");
    });
    return rankCandidates(filtered, parsed, { limit, minScore: MIN_RANK_SCORE });
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
