import type { SearchProvider, SearchOptions, SearchResult } from "./types.js";

/**
 * Fetch-based search stub (FASE 3).
 * Real implementation would call Brave Search API, SerpAPI, or DuckDuckGo.
 * For now, uses DuckDuckGo Instant Answer + fallback to mock logic with real fetch for webpage.
 * If EV_SEARCH_API_KEY is set, will attempt Brave API; else returns empty to trigger mock fallback in service.
 */
export class FetchSearchProvider implements SearchProvider {
  readonly name = "fetch";
  private apiKey?: string;
  private baseUrl: string;

  constructor(opts: { apiKey?: string; baseUrl?: string } = {}) {
    this.apiKey = opts.apiKey ?? process.env["EV_SEARCH_API_KEY"];
    this.baseUrl = opts.baseUrl ?? "https://api.search.brave.com/res/v1/web/search";
  }

  async search(opts: SearchOptions): Promise<SearchResult[]> {
    if (!this.apiKey) {
      // No API key — indicate no reliable source (§23)
      return [];
    }

    const url = `${this.baseUrl}?q=${encodeURIComponent(opts.query)}&count=${opts.count ?? 5}&search_lang=${opts.lang ?? "es"}`;
    const res = await fetch(url, {
      headers: {
        Accept: "application/json",
        "X-Subscription-Token": this.apiKey,
      },
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Search API failed ${res.status}: ${text.slice(0, 200)}`);
    }

    const data = (await res.json()) as {
      web?: { results?: Array<{ title: string; url: string; description: string; age?: string }> };
    };

    const results = data.web?.results ?? [];
    return results.map((r) => ({
      title: r.title,
      url: r.url,
      snippet: r.description,
      source: "brave",
      publishedAt: r.age,
    }));
  }
}
