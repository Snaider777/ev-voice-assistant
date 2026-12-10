import type { Logger } from "../../logging/index.js";
import type { SearchProvider, SearchResult } from "../../providers/search/types.js";
import { WebFetcher, type WebPage } from "./fetcher.js";

export interface ResearchOptions {
  maxSources?: number; // default 3
  fetchPages?: boolean; // default true
  lang?: string;
  detailLevel?: "concise" | "detailed" | "auto";
  explicitDetailRequest?: boolean; // true if user said "detallado" etc.
}

export interface ResearchSource {
  title: string;
  url: string;
  snippet: string;
  page?: WebPage;
}

export interface ResearchResult {
  query: string;
  summary: string;
  sources: ResearchSource[];
  hasConflictingInfo: boolean;
  fetchedAt: Date;
}

/**
 * WebResearchService §23
 * 1. Generate queries, 2. Search, 3. Open pages, 4. Extract, 5. Compare, 6. Summarize, 7. Source links
 * Never fabricates — if no reliable source, says so.
 */
export class WebResearchService {
  private searchProvider: SearchProvider;
  private fetcher: WebFetcher;
  private logger: Logger;

  constructor(opts: { searchProvider: SearchProvider; fetcher?: WebFetcher; logger: Logger }) {
    this.searchProvider = opts.searchProvider;
    this.fetcher = opts.fetcher ?? new WebFetcher();
    this.logger = opts.logger.child("web-research");
  }

  /** Determine if query needs fresh web search (§23) */
  static needsWebSearch(input: string): boolean {
    const lower = input.toLowerCase();
    // Explicit triggers
    if (/(busca|buscar|investiga|busca en internet|busca información|search|lookup)/i.test(lower)) return true;
    // Current events / fresh info triggers
    if (/(precio|cuánto cuesta|hoy|ayer|actual|último|latest|versión|version|noticias|news|horario|schedule)/i.test(lower)) return true;
    // Factual questions that likely need web
    if (/(qué es|quién es|quien es|what is|who is|diferencia entre|how to|cómo hacer)/i.test(lower) && lower.length > 20) return true;
    return false;
  }

  static extractQuery(input: string): string {
    let q = input
      .replace(/^(hola\s+)?ev[,\s]*/i, "")
      .replace(/^(hey\s+)?ev[,\s]*/i, "")
      .replace(/^(busca|buscar|investiga|search for|search)\s+(información\s+sobre|info\s+sobre|about)?\s*/i, "")
      .trim();
    q = q.replace(/^información\s+sobre\s+/i, "").trim();
    q = q.replace(/^informaci[oó]n\s+sobre\s+/i, "").trim();
    // Remove trailing filler like "busca informacion" — e.g. "que es React busca informacion" → "que es React"
    q = q.replace(/\s+(busca|buscar|investiga)\s*(informaci[oó]n)?\s*$/i, "").trim();
    q = q.replace(/\s+busca\s+informaci[oó]n\s*$/i, "").trim();
    // Normalize question: "que es React" stays, but ensure not empty
    if (q.length > 200) q = q.slice(0, 200);
    return q || input.slice(0, 100);
  }

  async research(rawInput: string, opts: ResearchOptions = {}): Promise<ResearchResult> {
    const query = WebResearchService.extractQuery(rawInput);
    const maxSources = opts.maxSources ?? 3;

    this.logger.info("Research start", { query });

    // 2. Search
    let results: SearchResult[] = [];
    try {
      results = await this.searchProvider.search({ query, count: maxSources, lang: opts.lang ?? "es" });
    } catch (e) {
      this.logger.warn("Search failed", { error: (e as Error).message });
      results = [];
    }

    if (results.length === 0) {
      return {
        query,
        summary: "No encontré una fuente suficientemente confiable para confirmarlo.",
        sources: [],
        hasConflictingInfo: false,
        fetchedAt: new Date(),
      };
    }

    // 3-4. Fetch pages (best effort, untrusted content §53)
    const sources: ResearchSource[] = [];
    for (const r of results.slice(0, maxSources)) {
      let page: WebPage | undefined;
      if (opts.fetchPages !== false) {
        try {
          page = await this.fetcher.fetch(r.url);
        } catch (e) {
          this.logger.debug("Fetch failed, using snippet", { url: r.url, error: (e as Error).message });
          page = undefined;
        }
      }
      sources.push({
        title: r.title || page?.title || r.url,
        url: r.url,
        snippet: r.snippet || page?.excerpt || "",
        page,
      });
    }

    // 5. Detect conflicting info — naive: check if snippets contradict on numbers/dates
    const hasConflictingInfo = this.detectConflicts(sources);

    // 6. Summarize — extractive, no fabrication, respects detailLevel
    const summary = this.summarize(query, sources, hasConflictingInfo, opts);

    return {
      query,
      summary,
      sources,
      hasConflictingInfo,
      fetchedAt: new Date(),
    };
  }

  private detectConflicts(sources: ResearchSource[]): boolean {
    // Naive: if snippets contain different years/numbers for same query, flag
    const numbers = sources
      .map((s) => s.snippet.match(/\b\d{4}\b/g) ?? [])
      .map((arr) => new Set(arr));
    if (numbers.length < 2) return false;
    // If first source's numbers none overlap with second's, possible conflict
    const first = numbers[0]!;
    const second = numbers[1]!;
    if (first.size === 0 || second.size === 0) return false;
    for (const n of first) if (second.has(n)) return false;
    // No overlap and both have numbers → potential conflict
    return true;
  }

  private summarize(query: string, sources: ResearchSource[], hasConflict: boolean, opts: ResearchOptions = {}): string {
    if (sources.length === 0) return "No encontré una fuente suficientemente confiable para confirmarlo.";

    // Rank sources by relevance to query
    const queryTerms = query.toLowerCase().split(/\s+/).filter((w) => w.length > 2 && !["que", "qué", "es", "son", "para", "con", "los", "las", "del"].includes(w));
    const mainTerm = queryTerms[0] ?? query.toLowerCase().slice(0, 8);

    const scored = sources.map((s) => {
      const text = `${s.title} ${s.snippet} ${s.page?.text ?? ""}`.toLowerCase();
      let score = 0;
      for (const term of queryTerms) if (text.includes(term)) score += 10;
      if (s.title.toLowerCase().includes(mainTerm)) score += 15;
      if (s.page?.text && s.page.text.toLowerCase().includes(`${mainTerm} es`)) score += 20; // definition
      // Prefer es.react.dev and wikipedia for React
      if (s.url.includes("react.dev") || s.url.includes("wikipedia.org")) score += 5;
      return { source: s, score };
    });
    scored.sort((a, b) => b.score - a.score);

    // Build summary from best paragraphs containing query terms
    const bestSources = scored.slice(0, 3).map((s) => s.source);
    const snippets = bestSources.map((s) => s.snippet).filter(Boolean).join(" ");

    // Try to extract most relevant paragraphs from best pages
    let bestParagraphs: string[] = [];
    for (const s of bestSources) {
      if (!s.page?.text) continue;
      // Split page text into sentences/paragraphs
      const sentences = s.page.text.split(/(?<=[.!?])\s+/);
      for (const sent of sentences) {
        const lower = sent.toLowerCase();
        // Keep sentences that mention main term or look like definition
        if (lower.includes(mainTerm) && sent.length > 40 && sent.length < 300) {
          // Filter out nav-like sentences
          if (/inicio|menú|menu|footer|cookie|suscríbete/i.test(sent)) continue;
          bestParagraphs.push(sent.trim());
          if (bestParagraphs.length >= 6) break;
        }
      }
      if (bestParagraphs.length >= 3) break;
    }

    let base: string;
    if (bestParagraphs.length > 0) {
      base = bestParagraphs.join(" ");
    } else {
      // Fallback to snippets or first page text
      const pageText = bestSources.find((s) => s.page?.text)?.page?.text?.slice(0, 800);
      base = pageText ? pageText.slice(0, 600) : snippets.slice(0, 600);
      // If still nav-heavy, use snippets
      if (/^Open main menu/i.test(base) || base.length < 80) base = snippets.slice(0, 600) || base;
    }

    // Determine length based on detailLevel
    const isDetailed = opts.detailLevel === "detailed" || opts.explicitDetailRequest === true;
    const isConcise = opts.detailLevel === "concise";

    let maxLen: number;
    if (isDetailed) maxLen = 800;
    else if (isConcise) maxLen = 350;
    else maxLen = 550; // auto/default

    // Ensure we have a proper intro for "que es X" queries
    const isDefinitionQuery = /qué\s+es|que\s+es|what\s+is/i.test(query);
    if (isDefinitionQuery && !base.toLowerCase().includes(`${mainTerm} es`)) {
      // Try to prepend definition from snippets
      const defSnippet = scored.find((s) => s.source.snippet.toLowerCase().includes(`${mainTerm} es`))?.source.snippet;
      if (defSnippet) base = defSnippet.slice(0, 300) + " " + base;
    }

    let summary = base.slice(0, maxLen);
    // Don't cut mid-sentence if possible
    if (summary.length === maxLen) {
      const lastDot = summary.lastIndexOf(".");
      if (lastDot > maxLen * 0.6) summary = summary.slice(0, lastDot + 1);
      else summary += "…";
    }

    if (hasConflict) {
      summary += " Nota: encontré información que podría ser contradictoria entre fuentes; verifica las fuentes.";
    }

    return summary.trim();
  }
}
