import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DuckDuckGoSearchProvider, FetchSearchProvider, KeylessSearchProvider, SearchError, WikipediaSearchProvider, createSearchProvider,
  type SearchProvider, type SearchResult,
} from "../../src/providers/search/index.js";

function stubFetch(reply: Response | Error) {
  const sent: Array<{ url: URL; init: RequestInit }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    sent.push({ url: new URL(url), init });
    if (reply instanceof Error) throw reply;
    return reply;
  });
  return sent;
}
const codeOf = (p: Promise<unknown>) => p.then(() => "OK", (e) => (e instanceof SearchError ? e.code : `not a SearchError: ${e}`));
const failed = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });

afterEach(() => vi.unstubAllGlobals());

describe("createSearchProvider", () => {
  it("never returns invented results, even with an old 'mock' configuration", () => {
    const name = (provider: string, apiKey: string | null = null) => createSearchProvider({ search: { provider, apiKey } } as never).name;
    expect(name("mock")).toBe("keyless");
    expect(name("fetch")).toBe("keyless");
    expect(name("mock", "k")).toBe("brave");
    expect(name("brave")).toBe("brave");
  });
});

describe("Brave", () => {
  const brave = new FetchSearchProvider({ apiKey: "test-key" });

  it("cleans titles and snippets and passes the freshness filter", async () => {
    const sent = stubFetch(Response.json({ web: { results: [{ title: "D&oacute;lar", url: "https://a.example", description: "El <strong>precio</strong>" }] } }));
    expect(await brave.search({ query: "dólar hoy", freshness: "day" })).toMatchObject([{ title: "Dólar", snippet: "El precio", source: "brave" }]);
    expect(sent[0]!.url.searchParams.get("q")).toBe("dólar hoy");
    expect(sent[0]!.url.searchParams.get("freshness")).toBe("pd");
  });

  it("tells apart no key, bad key, quota, offline and server failure", async () => {
    expect(await codeOf(new FetchSearchProvider().search({ query: "x" }))).toBe("SEARCH_NO_KEY");
    for (const [status, code] of [[401, "SEARCH_AUTH"], [429, "SEARCH_QUOTA"], [500, "SEARCH_FAILED"]] as const) {
      stubFetch(new Response("{}", { status }));
      expect(await codeOf(brave.search({ query: "x" }))).toBe(code);
    }
    stubFetch(failed("ENOTFOUND"));
    expect(await codeOf(brave.search({ query: "x" }))).toBe("SEARCH_OFFLINE");
    stubFetch(failed("ECONNRESET"));
    expect(await codeOf(brave.search({ query: "x" }))).toBe("SEARCH_FAILED");
    expect(await codeOf(brave.search({ query: "x", signal: AbortSignal.abort() }))).toBe("ABORTED");
    stubFetch(Response.json({ web: { results: [] } }));
    expect(await brave.search({ query: "x" })).toEqual([]);
  });
});

describe("Wikipedia", () => {
  it("searches by key words, in order, on a fixed host", async () => {
    const sent = stubFetch(Response.json({ query: { pages: [
      { title: "B", index: 2, extract: "b", fullurl: "https://es.wikipedia.org/wiki/B" },
      { title: "A", index: 1, extract: "a", fullurl: "https://es.wikipedia.org/wiki/A" },
    ] } }));
    const res = await new WikipediaSearchProvider().search({ query: "¿Quién es el presidente de Francia?", lang: "evil.example/" });
    expect(res.map((r) => [r.title, r.source])).toEqual([["A", "wikipedia"], ["B", "wikipedia"]]);
    expect(sent[0]!.url.hostname).toBe("es.wikipedia.org");
    expect(sent[0]!.url.searchParams.get("gsrsearch")).toBe("presidente francia");
  });
});

describe("DuckDuckGo", () => {
  const ddg = new DuckDuckGoSearchProvider();
  const link = (cls: string, href: string, text: string) => `<a rel="nofollow" class="${cls}" href="${href}">${text}</a>`;
  const target = (url: string) => `//duckduckgo.com/l/?uddg=${encodeURIComponent(url)}&amp;rut=abc`;

  it("reads results with their real address and skips ads", async () => {
    stubFetch(new Response(
      link("result__a", "https://duckduckgo.com/y.js?ad_domain=x", "Anuncio") + link("result__snippet", "x", "publicidad") +
      link("result__a", target("https://www.postgresql.org/?a=1&b=2"), "PostgreSQL&#x27;s") + link("result__snippet", target("https://www.postgresql.org/"), "Base de <b>datos</b> libre"),
    ));
    expect(await ddg.search({ query: "postgresql" })).toEqual([{ title: "PostgreSQL's", url: "https://www.postgresql.org/?a=1&b=2", snippet: "Base de datos libre", source: "duckduckgo" }]);
  });

  it("tells apart blocked, an unknown page and no results", async () => {
    stubFetch(new Response("", { status: 202 }));
    expect(await codeOf(ddg.search({ query: "x" }))).toBe("SEARCH_BLOCKED");
    stubFetch(new Response('<div class="anomaly-modal__title">'));
    expect(await codeOf(ddg.search({ query: "x" }))).toBe("SEARCH_BLOCKED");
    stubFetch(new Response("<html>otra cosa</html>"));
    expect(await codeOf(ddg.search({ query: "x" }))).toBe("SEARCH_FAILED");
    stubFetch(new Response('<div class="no-results">No results.</div>'));
    expect(await ddg.search({ query: "x" })).toEqual([]);
  });
});

describe("KeylessSearchProvider", () => {
  const engine = (name: string, out: SearchResult[] | SearchError): SearchProvider => ({ name, search: async () => { if (out instanceof SearchError) throw out; return out; } });
  const hit = (url: string, source: string) => ({ title: url, url, snippet: "", source });

  it("joins both engines without repeating a page", async () => {
    const p = new KeylessSearchProvider(engine("d", [hit("https://es.wikipedia.org/wiki/A", "duckduckgo")]), engine("w", [hit("https://es.wikipedia.org/wiki/A", "wikipedia"), hit("https://es.wikipedia.org/wiki/B", "wikipedia")]));
    expect((await p.search({ query: "x" })).map((r) => r.source)).toEqual(["duckduckgo", "wikipedia"]);
  });

  it("uses Wikipedia when the web engine is blocked, and never calls that 'no results'", async () => {
    const blocked = engine("d", new SearchError("SEARCH_BLOCKED"));
    expect(await new KeylessSearchProvider(blocked, engine("w", [hit("https://es.wikipedia.org/wiki/B", "wikipedia")])).search({ query: "x" })).toHaveLength(1);
    expect(await codeOf(new KeylessSearchProvider(blocked, engine("w", [])).search({ query: "x" }))).toBe("SEARCH_BLOCKED");
    expect(await new KeylessSearchProvider(engine("d", []), engine("w", new SearchError("SEARCH_FAILED"))).search({ query: "x" })).toEqual([]);
  });
});
