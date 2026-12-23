import { fragmentToText } from "../../tools/web/html.js";
import { SEARCH_USER_AGENT, parseJson, searchGet } from "./http.js";
import { SearchError, type SearchOptions, type SearchProvider, type SearchResult } from "./types.js";

const FRESHNESS = { day: "pd", week: "pw", month: "pm", year: "py" } as const;

/** Brave Search API. Needs a key (EV_SEARCH_API_KEY). */
export class FetchSearchProvider implements SearchProvider {
  readonly name = "brave";
  private apiKey?: string;
  private baseUrl: string;

  constructor(opts: { apiKey?: string; baseUrl?: string } = {}) {
    this.apiKey = opts.apiKey?.trim() || undefined;
    this.baseUrl = opts.baseUrl ?? "https://api.search.brave.com/res/v1/web/search";
  }

  async search(opts: SearchOptions): Promise<SearchResult[]> {
    if (!this.apiKey) throw new SearchError("SEARCH_NO_KEY");

    const params = new URLSearchParams({ q: opts.query, count: String(opts.count ?? 5), search_lang: opts.lang ?? "es" });
    if (opts.freshness) params.set("freshness", FRESHNESS[opts.freshness]);
    const { status, body } = await searchGet(
      `${this.baseUrl}?${params}`,
      { Accept: "application/json", "User-Agent": SEARCH_USER_AGENT, "X-Subscription-Token": this.apiKey },
      opts.signal,
    );
    // Brave answers 422 to a malformed key
    if (status === 401 || status === 403 || (status === 422 && /SUBSCRIPTION_TOKEN/i.test(body))) throw new SearchError("SEARCH_AUTH");
    if (status === 402 || status === 429) throw new SearchError("SEARCH_QUOTA");
    if (status !== 200) throw new SearchError("SEARCH_FAILED", `HTTP ${status}`);

    const data = parseJson<{ web?: { results?: Array<{ title?: string; url: string; description?: string; age?: string }> } }>(body);
    return (data.web?.results ?? []).map((r) => ({
      title: fragmentToText(r.title ?? ""),
      url: r.url,
      snippet: fragmentToText(r.description ?? ""),
      source: "brave",
      publishedAt: r.age,
    }));
  }
}
