import { keywords, sameWord, stem, tokens } from "./text.js";

export interface PassageSource {
  title: string;
  snippet: string;
  /** Page text, one block per line. */
  text?: string;
}

export interface Passage {
  /** Index in the list given to `selectPassages`. */
  sourceIndex: number;
  text: string;
  from: "page" | "snippet";
  score: number;
}

const MAX_SENTENCES_PER_SOURCE = 400;
const NOISE = /\b(?:cookies?|suscr[ií]bete|newsletter|inicia(?:r)? sesi[oó]n|reg[ií]strate|todos los derechos|(?:activa|habilita|enable) javascript|sign (?:in|up)|privacy policy|pol[ií]tica de privacidad)\b/i;
const WANTS_NUMBER = /\b(?:precio|cu[aá]nt[oa]s?|cuesta|vale|fecha|cu[aá]ndo|a[ñn]o|versi[oó]n|temperatura|price|how (?:much|many|old)|when|version|date)\b/i;

const RECENCY = /^(?:ultim[oa]|actual|actualmente|nuev[oa]|reciente|hoy|ayer|latest|current|newest|today|yesterday|news|noticia)$/;

/** True for questions whose answer changes with time. */
export function wantsRecent(question: string): boolean {
  return tokens(question).map(stem).some((w) => RECENCY.test(w));
}

/**
 * Sentences that really talk about the question, best first. Empty when no source covers at least half of its
 * key words: that is "no reliable source", not a reason to return something unrelated (§23).
 */
export function selectPassages(question: string, sources: PassageSource[], max = 8): Passage[] {
  const all = keywords(question).map(stem);
  // "última" says when, not what: a good answer rarely repeats it
  const topic = all.filter((w) => !RECENCY.test(w));
  const terms = topic.length > 0 ? topic : all;
  if (terms.length === 0) return [];
  const recent = wantsRecent(question);
  const thisYear = new Date().getFullYear();
  const wantsNumber = WANTS_NUMBER.test(question);
  // "qué son las cookies" is a real question: then the filter does not apply
  const filterNoise = !NOISE.test(question);

  const candidates: Array<Passage & { hits: Set<number>; titleHits: Set<number>; position: number }> = [];
  sources.forEach((source, sourceIndex) => {
    const titleHits = matches(terms, source.title);
    const covered = new Set([...titleHits, ...matches(terms, `${source.snippet} ${source.text ?? ""}`)]);
    if (covered.size < terms.length / 2) return;
    const seen = new Set<string>();
    const add = (text: string, from: Passage["from"], position: number) => {
      const key = tokens(text).join(" ");
      // A question in the page (FAQ headings) is not an answer
      if (seen.has(key) || text.endsWith("?") || (filterNoise && NOISE.test(text))) return;
      seen.add(key);
      candidates.push({ sourceIndex, text, from, position, score: 0, hits: matches(terms, text), titleHits });
    };
    if (source.snippet) add(source.snippet, "snippet", 0);
    splitSentences(source.text ?? "").slice(0, MAX_SENTENCES_PER_SOURCE).forEach((s, i) => add(s, "page", i));
  });

  // A word that appears everywhere says little about which sentence answers the question
  const weights = terms.map((_, t) => Math.log(1 + candidates.length / (1 + candidates.filter((c) => c.hits.has(t)).length)) + 0.1);
  const total = weights.reduce((a, b) => a + b, 0);
  const sum = (hits: Set<number>) => [...hits].reduce((n, t) => n + weights[t]!, 0) / total;

  for (const c of candidates) {
    if (c.hits.size === 0 || new Set([...c.hits, ...c.titleHits]).size < terms.length / 2) continue;
    c.score = sum(c.hits) + 0.3 * sum(c.titleHits) + (wantsNumber && /\d/.test(c.text) ? 0.3 : 0) + 0.2 / (1 + c.position);
    const years = (c.text.match(/\b(?:19|20)\d{2}\b/g) ?? []).map(Number);
    if (recent && years.length > 0 && Math.max(...years) < thisYear - 1) c.score *= 0.2;
  }
  const ranked = candidates.filter((c) => c.score > 0).sort((a, b) => b.score - a.score);
  const best = ranked[0]?.score ?? 0;
  const perSource = new Map<number, number>();
  const chosen: Passage[] = [];
  for (const { sourceIndex, text, from, score } of ranked) {
    const used = perSource.get(sourceIndex) ?? 0;
    if (score < best * 0.4 || used >= 3 || chosen.some((c) => repeats(text, c.text))) continue;
    perSource.set(sourceIndex, used + 1);
    chosen.push({ sourceIndex, text, from, score: Math.round(score * 100) / 100 });
    if (chosen.length >= max) break;
  }
  return chosen;
}

/** Nearly every word of the shorter text is also in the other one. */
function repeats(a: string, b: string): boolean {
  const [x, y] = [new Set(tokens(a)), new Set(tokens(b))];
  const [small, large] = x.size < y.size ? [x, y] : [y, x];
  return small.size >= 4 && [...small].filter((w) => large.has(w)).length >= small.size * 0.8;
}

function matches(terms: string[], text: string): Set<number> {
  const list = [...new Set(tokens(text).map(stem))];
  const exact = new Set(list);
  return new Set(terms.flatMap((term, i) => (exact.has(term) || list.some((w) => sameWord(term, w)) ? [i] : [])));
}

function splitSentences(text: string): string[] {
  return text
    .split("\n")
    .flatMap((line) => line.split(/(?<=[.!?])\s+(?=[\p{Lu}\d¿¡"“(])/u))
    .map((s) => s.trim())
    .filter((s) => s.length >= 25)
    .map((s) => (s.length > 400 ? s.slice(0, 400).replace(/\s+\S*$/, "") + "…" : s));
}
