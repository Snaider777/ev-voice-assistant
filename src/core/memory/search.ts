import { fold } from "../text.js";
import type { MemoryEntry } from "./types.js";

/** Turns texts into vectors. Injected by whoever has a local embedding model; memory never calls the network itself. */
export type EmbedFn = (texts: string[], signal?: AbortSignal) => Promise<number[][]>;

export interface MemorySearchOptions {
  limit?: number;
  now?: Date;
  signal?: AbortSignal;
}

export interface RankedMemory {
  entry: MemoryEntry;
  score: number;
}

const STOPWORDS = new Set(
  ("a al algo ante asi aun como con cual cuando de del desde donde dos e el ella ellos en entre era es esa ese eso esta este esto ev fue ha hay " +
    "la las le les lo los mas me mi mis mucho muy no nos o para pero por porque que quien se ser si sin sobre son su sus tambien te tengo ti " +
    "tu tus un una uno unos unas y ya yo recuerdas recuerda sabes dime the of and to is are my what do you about me").split(" "),
);

const RECENCY_WEIGHT = 0.15;
const RECENCY_HALF_LIFE_DAYS = 30;
const MIN_SIMILARITY = 0.35;

/** Words that carry meaning, folded and without plural endings. */
export function searchTokens(text: string): string[] {
  const words = fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.filter((w) => (w.length > 2 || /^\d+$/.test(w)) && !STOPWORDS.has(w)).map(stem);
}

function stem(word: string): string {
  if (/^\d+$/.test(word)) return word;
  if (word.length > 5 && word.endsWith("es")) return word.slice(0, -2);
  return word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word;
}

function wordScore(wanted: string, words: readonly string[]): number {
  if (words.includes(wanted)) return 1;
  const near = words.some((w) => Math.min(w.length, wanted.length) >= 4 && (w.startsWith(wanted) || wanted.startsWith(w)));
  return near ? 0.6 : 0;
}

/** Word matches (rare words weigh more) plus a small bonus for recent memories. Entries without any match are left out. */
export function rankByWords(entries: readonly MemoryEntry[], query: string, now = new Date()): RankedMemory[] {
  const wanted = [...new Set(searchTokens(query))];
  if (wanted.length === 0) return [];
  const docs = entries.map((entry) => ({ entry, words: searchTokens(entry.content) }));
  const weights = wanted.map((t) => Math.log(1 + docs.length / (1 + docs.filter((d) => wordScore(t, d.words) > 0).length)) + 0.1);
  const total = weights.reduce((a, b) => a + b, 0);
  return docs
    .map(({ entry, words }) => {
      const match = wanted.reduce((sum, t, i) => sum + weights[i]! * wordScore(t, words), 0) / total;
      return { entry, score: match > 0 ? match + recency(entry, now) : 0 };
    })
    .filter((r) => r.score > 0)
    .sort(byScore);
}

function recency(entry: MemoryEntry, now: Date): number {
  const days = Math.max(0, (now.getTime() - entry.updatedAt.getTime()) / 86_400_000);
  return RECENCY_WEIGHT * 0.5 ** (days / RECENCY_HALF_LIFE_DAYS);
}

function byScore(a: RankedMemory, b: RankedMemory): number {
  return b.score - a.score || b.entry.updatedAt.getTime() - a.entry.updatedAt.getTime();
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! ** 2;
    nb += b[i]! ** 2;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Hybrid search: words always, meaning too when an embedding function is available. */
export class MemorySearch {
  private readonly vectors = new Map<string, { content: string; vector: number[] }>();

  constructor(private readonly embed?: EmbedFn) {}

  async rank(entries: readonly MemoryEntry[], query: string, opts: MemorySearchOptions = {}): Promise<RankedMemory[]> {
    const now = opts.now ?? new Date();
    const words = rankByWords(entries, query, now);
    const meaning = await this.similarities(entries, query, opts.signal);
    const scores = new Map(words.map((r) => [r.entry.id, r]));
    for (const [entry, similarity] of meaning) {
      const known = scores.get(entry.id);
      const score = (known?.score ?? recency(entry, now)) + similarity;
      scores.set(entry.id, { entry, score });
    }
    return [...scores.values()].sort(byScore).slice(0, opts.limit ?? 10);
  }

  /** Empty when there is no embedding function or it fails: the word search still works. */
  private async similarities(entries: readonly MemoryEntry[], query: string, signal?: AbortSignal): Promise<Map<MemoryEntry, number>> {
    const out = new Map<MemoryEntry, number>();
    if (!this.embed || entries.length === 0 || !query.trim()) return out;
    try {
      const missing = entries.filter((e) => this.vectors.get(e.id)?.content !== e.content);
      const [wanted, ...fresh] = await this.embed([query, ...missing.map((e) => e.content)], signal);
      if (!wanted) return out;
      missing.forEach((e, i) => fresh[i] && this.vectors.set(e.id, { content: e.content, vector: fresh[i]! }));
      for (const e of entries) {
        const vector = this.vectors.get(e.id)?.vector;
        const similarity = vector ? cosine(wanted, vector) : 0;
        if (similarity >= MIN_SIMILARITY) out.set(e, similarity);
      }
    } catch {
      return new Map();
    }
    return out;
  }
}
