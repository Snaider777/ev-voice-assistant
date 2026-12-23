import { cleanText, scanHtml } from "../../tools/web/html.js";
import { keywords } from "../../tools/web/text.js";
import { SEARCH_USER_AGENT, parseJson, searchGet } from "./http.js";
import { SearchError, type SearchOptions, type SearchProvider, type SearchResult } from "./types.js";

/** Wikipedia's public search API. Good for people, places and concepts; it has no prices or news. */
export class WikipediaSearchProvider implements SearchProvider {
  readonly name = "wikipedia";

  async search(opts: SearchOptions): Promise<SearchResult[]> {
    const lang = /^[a-z]{2,3}$/.test(opts.lang ?? "") ? opts.lang : "es";
    const params = new URLSearchParams({
      action: "query", format: "json", formatversion: "2", generator: "search", gsrlimit: String(opts.count ?? 5),
      // Its engine requires every word, so question words would rule out good articles
      gsrsearch: keywords(opts.query).join(" ") || opts.query,
      prop: "extracts|info", exintro: "1", explaintext: "1", exsentences: "3", exlimit: "max", inprop: "url",
    });
    const { status, body } = await searchGet(`https://${lang}.wikipedia.org/w/api.php?${params}`, { "User-Agent": SEARCH_USER_AGENT }, opts.signal);
    if (status === 429) throw new SearchError("SEARCH_QUOTA");
    if (status !== 200) throw new SearchError("SEARCH_FAILED", `HTTP ${status}`);
    const data = parseJson<{ error?: unknown; query?: { pages?: Array<{ title: string; index: number; extract?: string; fullurl: string }> } }>(body);
    if (data.error) throw new SearchError("SEARCH_FAILED", data.error);
    return (data.query?.pages ?? [])
      .sort((a, b) => a.index - b.index)
      .map((p) => ({ title: p.title, url: p.fullurl, snippet: cleanText(p.extract ?? ""), source: "wikipedia" }));
  }
}

const DDG_FRESHNESS = { day: "d", week: "w", month: "m", year: "y" } as const;

/** DuckDuckGo's page for browsers without JavaScript. It has no contract and may block automated use; that is reported as such. */
export class DuckDuckGoSearchProvider implements SearchProvider {
  readonly name = "duckduckgo";

  async search(opts: SearchOptions): Promise<SearchResult[]> {
    const params = new URLSearchParams({ q: opts.query, kl: opts.lang === "en" ? "us-en" : "es-es" });
    if (opts.freshness) params.set("df", DDG_FRESHNESS[opts.freshness]);
    const { status, body } = await searchGet(`https://html.duckduckgo.com/html/?${params}`, { "User-Agent": SEARCH_USER_AGENT, Accept: "text/html" }, opts.signal);
    if (status === 202 || status === 403 || status === 429 || /anomaly[-.]modal|anomaly\.js/.test(body)) throw new SearchError("SEARCH_BLOCKED");
    if (status !== 200) throw new SearchError("SEARCH_FAILED", `HTTP ${status}`);
    const results = parseDuckDuckGo(body);
    // An unknown page is not the same as "nothing found"
    if (results.length === 0 && !/no-results|No results\./i.test(body)) throw new SearchError("SEARCH_FAILED", "unknown page");
    return results.slice(0, opts.count ?? 5);
  }
}

export function parseDuckDuckGo(html: string): SearchResult[] {
  const results: SearchResult[] = [];
  let field: "title" | "snippet" | null = null;
  let current: SearchResult | null = null;
  scanHtml(
    html,
    (tag) => {
      if (tag.name !== "a") return;
      const classes = (tag.attrs.get("class") ?? "").split(/\s+/);
      if (tag.closing) field = null;
      else if (classes.includes("result__a")) {
        const url = targetUrl(tag.attrs.get("href") ?? "");
        // Ads point to DuckDuckGo's own redirector and are skipped
        current = url ? { title: "", url, snippet: "", source: "duckduckgo" } : null;
        if (current) results.push(current);
        field = "title";
      } else if (classes.includes("result__snippet")) field = "snippet";
    },
    (text) => {
      if (current && field) current[field] += text;
    },
  );
  return results.map((r) => ({ ...r, title: cleanText(r.title), snippet: cleanText(r.snippet) }));
}

function targetUrl(href: string): string | null {
  try {
    const url = new URL(cleanText(href), "https://duckduckgo.com");
    const target = url.hostname.endsWith("duckduckgo.com") ? url.searchParams.get("uddg") : url.href;
    if (!target || !/^https?:$/.test(new URL(target).protocol) || new URL(target).hostname.endsWith("duckduckgo.com")) return null;
    return target;
  } catch {
    return null;
  }
}

/** Default without a key: DuckDuckGo and Wikipedia together, each result labelled with its engine. */
export class KeylessSearchProvider implements SearchProvider {
  readonly name = "keyless";

  constructor(private web: SearchProvider = new DuckDuckGoSearchProvider(), private wiki: SearchProvider = new WikipediaSearchProvider()) {}

  async search(opts: SearchOptions): Promise<SearchResult[]> {
    const [web, wiki] = await Promise.allSettled([this.web.search(opts), this.wiki.search({ ...opts, count: 3 })]);
    const seen = new Set<string>();
    const found = [web, wiki]
      .flatMap((r) => (r.status === "fulfilled" ? r.value : []))
      .filter((r) => {
        const key = r.url.replace(/^https?:\/\/(?:www\.)?/, "").replace(/\/$/, "");
        return !seen.has(key) && seen.add(key);
      });
    // Without the general engine, "nothing found" would be false: only Wikipedia was checked
    if (found.length === 0 && web.status === "rejected") throw web.reason;
    return found.slice(0, opts.count ?? 5);
  }
}
