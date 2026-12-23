import type { Logger } from "../../logging/index.js";
import { SearchError, type SearchOptions, type SearchProvider, type SearchResult } from "../../providers/search/types.js";
import { WebFetcher, type WebPage } from "./fetcher.js";
import { selectPassages, wantsRecent } from "./passages.js";
import type { ResearchSummarizer } from "./summarize.js";
import { detectLanguage } from "./text.js";

export interface ResearchOptions {
  maxSources?: number; // default 3
  fetchPages?: boolean; // default true
  /** Defaults to the language of the question. */
  lang?: string;
  detailLevel?: "concise" | "detailed" | "auto";
  explicitDetailRequest?: boolean; // true if user said "detallado" etc.
  freshness?: SearchOptions["freshness"];
  signal?: AbortSignal;
  /** Writes the answer from the passages, e.g. createLLMSummarizer(llm). Overrides the one of the service. */
  summarize?: ResearchSummarizer;
}

export interface ResearchSource {
  title: string;
  url: string;
  snippet: string;
  page?: WebPage;
  /** "page" when the page was opened and read; "snippet" when only the search excerpt was seen. */
  readStatus: "page" | "snippet";
  /** Engine that found it. */
  engine?: string;
}

export interface ResearchPassage {
  /** 1-based number of the source, as in the "Fuentes" list and the [n] citations. */
  source: number;
  text: string;
}

export interface ResearchResult {
  query: string;
  /** Answer without citation marks, ready to speak. */
  summary: string;
  /** Same answer with [n] marks when a summarizer wrote it. */
  citedSummary: string;
  /** Only the sources the answer uses. */
  sources: ResearchSource[];
  /** Found but not used in the answer. */
  otherResults: Array<{ title: string; url: string; snippet: string }>;
  /** Text behind the answer. Untrusted web content (§53). */
  passages: ResearchPassage[];
  method: "summarizer" | "extract" | "none";
  /** Limitation the user should know, e.g. that only Wikipedia could be searched. */
  notice?: string;
  /** @deprecated Always false. The old check compared unrelated numbers; the summarizer reports real disagreements in the text. */
  hasConflictingInfo: boolean;
  fetchedAt: Date;
}

export const NO_RELIABLE_SOURCE = "No encontré una fuente suficientemente confiable para confirmarlo.";
const PAGES_BUDGET_MS = 8000;
const MAX_PARALLEL_PAGES = 4;

/**
 * WebResearchService §23: search, open pages in parallel, keep the passages about the question, answer from them.
 * Throws SearchError when the search could not run; an answer is never invented.
 */
export class WebResearchService {
  private searchProvider: SearchProvider;
  private fetcher: WebFetcher;
  private logger: Logger;
  private summarizer?: ResearchSummarizer;

  constructor(opts: { searchProvider: SearchProvider; fetcher?: WebFetcher; logger: Logger; summarize?: ResearchSummarizer }) {
    this.searchProvider = opts.searchProvider;
    this.fetcher = opts.fetcher ?? new WebFetcher();
    this.logger = opts.logger.child("web-research");
    this.summarizer = opts.summarize;
  }

  /** Determine if query needs fresh web search (§23) */
  static needsWebSearch(input: string): boolean {
    const text = input.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    // Explicit triggers
    if (/\b(?:busca(?:r|me)?|investiga(?:r|me)?|search|look ?up)\b/.test(text)) return true;
    // Current events / fresh info triggers
    if (/\b(?:precios?|cuanto (?:cuesta|vale)|hoy|ayer|actual(?:es|mente)?|ultim[oa]s?|latest|version(?:es)?|noticias?|news|horarios?|schedule)\b/.test(text)) return true;
    // Factual questions that likely need web
    return text.length > 20 && /\b(?:que es|quien (?:es|fue|gano)|what is|who (?:is|was|won)|diferencia entre|how to|como hacer)\b/.test(text);
  }

  static extractQuery(input: string): string {
    const q = input
      .slice(0, 1000) // long runs of spaces or dots would take seconds below
      .replace(/^[\s¿¡]*(?:(?:hola|hey|oye)\s+)?ev\b[,.:\s]*/i, "")
      .replace(/^[\s¿¡]*(?:busca(?:r|me)?|investiga(?:r|me)?|search(?:\s+for)?)\s+/i, "")
      .replace(/^(?:en\s+(?:internet|la\s+web)\s+)?(?:(?:informaci[oó]n|info)\s+(?:sobre|de|about)|sobre|about)\s+/i, "")
      // Trailing filler, e.g. "que es React busca informacion"
      .replace(/\s+(?:busca|buscar|investiga)(?:\s+informaci[oó]n)?\s*$/i, "")
      .replace(/^[\s¿¡]+|[\s?!.]+$/g, "")
      .slice(0, 200);
    return q || input.trim().slice(0, 100);
  }

  async research(rawInput: string, opts: ResearchOptions = {}): Promise<ResearchResult> {
    const query = WebResearchService.extractQuery(rawInput);
    const maxSources = opts.maxSources ?? 3;
    const lang = opts.lang ?? detectLanguage(rawInput);
    this.logger.debug("Research start", { engine: this.searchProvider.name, lang });

    let results: SearchResult[];
    try {
      results = await this.searchProvider.search({ query, count: Math.max(maxSources, 5), lang, freshness: opts.freshness ?? (wantsRecent(query) ? "year" : undefined), signal: opts.signal });
    } catch (e) {
      const error = opts.signal?.aborted ? new SearchError("ABORTED") : e instanceof SearchError ? e : new SearchError("SEARCH_FAILED", e);
      this.logger.warn("Search failed", { code: error.code });
      throw error;
    }
    const candidates = results.slice(0, maxSources);
    const pages = opts.fetchPages === false ? [] : await this.readPages(candidates.map((r) => r.url), opts.signal);
    if (opts.signal?.aborted) throw new SearchError("ABORTED");

    const passages = selectPassages(query, candidates.map((r, i) => ({ title: r.title, snippet: r.snippet, text: pages[i]?.text })));
    const base = { query, hasConflictingInfo: false, fetchedAt: new Date(), ...this.notice(results) };
    const others = (used: Set<number>) => results.filter((_, i) => !used.has(i)).map(({ title, url, snippet }) => ({ title, url, snippet }));
    const nothing = (): ResearchResult => ({ ...base, summary: NO_RELIABLE_SOURCE, citedSummary: NO_RELIABLE_SOURCE, sources: [], otherResults: others(new Set()), passages: [], method: "none" });
    if (passages.length === 0) return nothing();

    // Sources in order of their best passage
    let order = [...new Set(passages.map((p) => p.sourceIndex))];
    const detailed = opts.detailLevel === "detailed" || opts.explicitDetailRequest === true;
    let answer: string | undefined;
    // A quick search answers from the excerpts; the model is worth its time only after reading pages
    const summarize = opts.summarize ?? (opts.fetchPages === false ? undefined : this.summarizer);
    if (summarize) {
      try {
        const out = await summarize({
          question: query, lang, detailed, signal: opts.signal,
          sources: order.map((i, k) => ({ n: k + 1, title: candidates[i]!.title, url: candidates[i]!.url, passages: passages.filter((p) => p.sourceIndex === i).map((p) => p.text) })),
        });
        if (out.answer === null) return nothing();
        const cited = renumber(out.answer, order.length);
        answer = cited.text;
        // A model that cites nothing still answered from everything it was given
        if (cited.used.length > 0) order = cited.used.map((n) => order[n - 1]!);
      } catch (e) {
        if (opts.signal?.aborted) throw new SearchError("ABORTED");
        this.logger.warn("Summary failed, using extracts", { error: (e as Error).message });
      }
    }

    let kept = passages;
    if (answer === undefined) {
      kept = fitLength(passages, detailed ? 800 : opts.detailLevel === "concise" ? 350 : 550);
      order = order.filter((i) => kept.some((p) => p.sourceIndex === i));
    }
    const summary = answer ?? order.flatMap((i) => kept.filter((p) => p.sourceIndex === i)).map((p) => (/[.!?…]$/.test(p.text) ? p.text : `${p.text}.`)).join(" ");
    return {
      ...base,
      summary: summary.replace(/\s*\[\d+\]/g, "").trim(),
      citedSummary: summary,
      sources: order.map((i) => {
        const r = candidates[i]!;
        // Read the page but used only the search excerpt: say so
        const page = kept.some((p) => p.sourceIndex === i && p.from === "page") ? pages[i] : undefined;
        return { title: r.title || page?.title || r.url, url: page?.url ?? r.url, snippet: r.snippet || page?.excerpt || "", page, readStatus: page ? "page" : "snippet", engine: r.source };
      }),
      otherResults: others(new Set(order)),
      passages: kept.filter((p) => order.includes(p.sourceIndex)).map((p) => ({ source: order.indexOf(p.sourceIndex) + 1, text: p.text })),
      method: answer === undefined ? "extract" : "summarizer",
    };
  }

  /** Reads pages in parallel under one time budget and returns the ones that arrived. */
  private async readPages(urls: string[], signal?: AbortSignal): Promise<Array<WebPage | undefined>> {
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(), PAGES_BUDGET_MS);
    const limit = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
    const pages: Array<WebPage | undefined> = new Array(urls.length).fill(undefined);
    let next = 0;
    const worker = async () => {
      while (next < urls.length && !limit.aborted) {
        const i = next++;
        try {
          pages[i] = await this.fetcher.fetch(urls[i]!, { signal: limit });
        } catch (e) {
          this.logger.debug("Page not read, using snippet", { url: urls[i], error: (e as Error).message });
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_PAGES, urls.length) }, worker));
    } finally {
      clearTimeout(timer);
    }
    return pages;
  }

  private notice(results: SearchResult[]): { notice?: string } {
    const onlyWiki = results.length > 0 && results.every((r) => r.source === "wikipedia");
    return onlyWiki ? { notice: "Solo pude consultar Wikipedia, así que puede faltar información reciente." } : {};
  }
}

/** Drops citations to sources that do not exist and numbers the rest in order of appearance. */
function renumber(answer: string, count: number): { text: string; used: number[] } {
  const used: number[] = [];
  const text = answer.replace(/\s*\[(\d+(?:\s*,\s*\d+)*)\]/g, (_, list: string) => {
    const marks = list.split(",").map(Number).filter((n) => n >= 1 && n <= count);
    return marks.map((n) => {
      if (!used.includes(n)) used.push(n);
      return ` [${used.indexOf(n) + 1}]`;
    }).join("");
  });
  return { text: text.trim(), used };
}

/** Best passages that fit in the length, never cut in the middle. The first one always stays. */
function fitLength<T extends { text: string }>(passages: T[], max: number): T[] {
  let size = 0;
  return passages.filter((p, i) => {
    if (i > 0 && size + p.text.length > max) return false;
    size += p.text.length + 1;
    return true;
  });
}
