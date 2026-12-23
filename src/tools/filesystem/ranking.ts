/**
 * Ranking for file-search candidates (index or walker results).
 *
 * score = 0.8·(0.5·fuzzy(name) + 0.5·termCoverage)
 *       + extension bonus (0.1) / penalty, + recency (≤0.05), + folder hint (0.05)
 *       − folder/file mismatch penalty
 * The weights sum to 1 at best, so strong matches are not flattened by clamping.
 */
import path from "node:path";
import { fuzzyScore, normalizeString } from "./fuzzy.js";
import type { ParsedFileQuery } from "./queryParser.js";

export interface RankableFile {
  name: string;
  fullPath: string;
  isDirectory: boolean;
  modifiedAt?: Date;
  size?: number;
}

export type RankedFile<T extends RankableFile = RankableFile> = T & { score: number };

export interface RankOptions {
  limit?: number;
  /** Candidates scoring below this are dropped. */
  minScore?: number;
  /** Injected clock for deterministic tests. */
  now?: number;
}

const NAME_WEIGHT = 0.8;
const FUZZY_WEIGHT = 0.5;
const COVERAGE_WEIGHT = 0.5;
const NEUTRAL_NAME_SCORE = 0.5; // extension-only queries ("los pdf de descargas")
const PARTIAL_TERM_CREDIT = 0.75;
const PARTIAL_TERM_MIN_FUZZY = 0.8;
const EXTENSION_MATCH_BONUS = 0.1;
const EXTENSION_MISMATCH_PENALTY = 0.35;
const FOLDER_WHEN_FILE_WANTED_PENALTY = 0.15;
const FILE_WHEN_FOLDER_WANTED_PENALTY = 0.25;
const FOLDER_HINT_BONUS = 0.05;
const MAX_RECENCY_BONUS = 0.05;
const RECENCY_WINDOW_DAYS = 365;
/** With "el último ...", weaker name matches than this are not worth being newer. */
const RECENT_SCORE_MARGIN = 0.15;
const MS_PER_DAY = 86_400_000;

function splitName(file: RankableFile): { stem: string; ext: string } {
  if (file.isDirectory) return { stem: file.name, ext: "" };
  const ext = path.extname(file.name).toLowerCase();
  return { stem: ext ? file.name.slice(0, -ext.length) : file.name, ext };
}

/** Fraction of terms present in the name (substring, CamelCase-safe, or close fuzzy token). */
export function termCoverage(terms: readonly string[], stem: string): number {
  if (terms.length === 0) return 0;
  const normalized = normalizeString(stem);
  const compact = normalized.replace(/[\s._\-()[\]]+/g, "");
  const tokens = normalized.split(/[\s._\-()[\]]+/).filter(Boolean);
  let total = 0;
  for (const term of terms) {
    if (normalized.includes(term) || compact.includes(term)) {
      total += 1;
      continue;
    }
    const best = tokens.reduce((max, tok) => Math.max(max, fuzzyScore(term, tok)), 0);
    if (best >= PARTIAL_TERM_MIN_FUZZY) total += PARTIAL_TERM_CREDIT;
  }
  return total / terms.length;
}

function recencyBonus(modifiedAt: Date | undefined, now: number): number {
  if (!modifiedAt || Number.isNaN(modifiedAt.getTime())) return 0;
  const ageDays = Math.max(0, (now - modifiedAt.getTime()) / MS_PER_DAY);
  return MAX_RECENCY_BONUS * Math.max(0, 1 - ageDays / RECENCY_WINDOW_DAYS);
}

export function scoreFile(file: RankableFile, query: ParsedFileQuery, now: number = Date.now()): number {
  const { stem, ext } = splitName(file);

  // "servidor java" also matches servidor.java: the extension already covers that word.
  const terms = query.terms.filter((t) => t !== ext.slice(1));
  const nameScore =
    terms.length === 0
      ? NEUTRAL_NAME_SCORE
      : FUZZY_WEIGHT * fuzzyScore(terms.join(" "), stem) + COVERAGE_WEIGHT * termCoverage(terms, stem);
  let score = NAME_WEIGHT * nameScore;

  if (query.extensions.length > 0) {
    // A folder is never "a pdf": treat it like a type mismatch.
    score += !file.isDirectory && query.extensions.includes(ext) ? EXTENSION_MATCH_BONUS : -EXTENSION_MISMATCH_PENALTY;
  }
  if (file.isDirectory && !query.wantsFolder) score -= FOLDER_WHEN_FILE_WANTED_PENALTY;
  if (!file.isDirectory && query.wantsFolder) score -= FILE_WHEN_FOLDER_WANTED_PENALTY;
  if (query.folderHint && normalizeString(path.dirname(file.fullPath)).includes(query.folderHint)) {
    score += FOLDER_HINT_BONUS;
  }
  score += recencyBonus(file.modifiedAt, now);

  return Math.min(1, Math.max(0, score));
}

/** Score, filter and sort candidates (best first). Does not mutate the input. */
export function rankCandidates<T extends RankableFile>(
  candidates: readonly T[],
  query: ParsedFileQuery,
  options: RankOptions = {},
): RankedFile<T>[] {
  const { limit = 10, minScore = 0, now = Date.now() } = options;
  const seen = new Set<string>();
  const ranked: RankedFile<T>[] = [];
  for (const candidate of candidates) {
    const key = candidate.fullPath.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const score = scoreFile(candidate, query, now);
    if (score >= minScore) ranked.push({ ...candidate, score });
  }
  // "el último pdf": among the files that match, the date decides.
  const newest = (a: RankableFile, b: RankableFile) => (b.modifiedAt?.getTime() ?? 0) - (a.modifiedAt?.getTime() ?? 0);
  ranked.sort((a, b) => b.score - a.score || newest(a, b));
  if (!query.recent) return ranked.slice(0, limit);
  const best = ranked[0]?.score ?? 0;
  return ranked.filter((r) => r.score >= best - RECENT_SCORE_MARGIN).sort(newest).slice(0, limit);
}
