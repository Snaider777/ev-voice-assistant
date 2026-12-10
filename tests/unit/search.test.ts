import { describe, it, expect } from "vitest";
import { MockSearchProvider } from "../../src/providers/search/mock.js";
import { WebResearchService } from "../../src/tools/web/research.js";

describe("SearchProvider §23", () => {
  it("MockSearchProvider returns canned and default", async () => {
    const p = new MockSearchProvider();
    p.setResults("react", [
      { title: "React Docs", url: "https://react.dev", snippet: "React is a JS library", source: "mock" },
    ]);
    let res = await p.search({ query: "información sobre React", count: 3 });
    expect(res[0]!.title).toBe("React Docs");
    res = await p.search({ query: "algo desconocido xyz" });
    expect(res.length).toBeGreaterThan(0);
    expect(res[0]!.url).toContain("example.com/mock");
  });
});

describe("WebResearchService §23", () => {
  it("needsWebSearch heuristic", () => {
    expect(WebResearchService.needsWebSearch("EV, busca información sobre React")).toBe(true);
    expect(WebResearchService.needsWebSearch("EV, busca información sobre PostgreSQL")).toBe(true);
    expect(WebResearchService.needsWebSearch("EV, investiga esto en internet")).toBe(true);
    expect(WebResearchService.needsWebSearch("hola como estas")).toBe(false);
    expect(WebResearchService.needsWebSearch("EV, recuerda que me gusta el café")).toBe(false);
  });

  it("extractQuery strips wake and filler", () => {
    expect(WebResearchService.extractQuery("EV, busca información sobre React")).toBe("React");
    expect(WebResearchService.extractQuery("Hola EV, search for Next.js")).toMatch(/Next\.js/);
    expect(WebResearchService.extractQuery("EV, investiga tres laptops")).toBe("tres laptops");
  });

  it("research returns summary and sources, no fabrication without results", async () => {
    const mock = new MockSearchProvider();
    // Empty mock will return default; override to return empty by using FetchSearch without key
    const { FetchSearchProvider } = await import("../../src/providers/search/fetch.js");
    const emptyProvider = new FetchSearchProvider({ apiKey: undefined });
    // Force empty by mocking search to return []
    const provider = { name: "empty", search: async () => [] as never } as unknown as typeof mock;
    const { createLogger } = await import("../../src/logging/index.js");
    const logger = createLogger({ debugEnabled: false });
    const fetcher = { fetch: async () => { throw new Error("not called"); } } as unknown as typeof import("../../src/tools/web/fetcher.js").WebFetcher;
    const svc = new WebResearchService({ searchProvider: provider, fetcher, logger });
    const res = await svc.research("EV, busca información sobre algo inexistente xyz123");
    expect(res.summary).toMatch(/No encontré una fuente suficientemente confiable/);
    expect(res.sources.length).toBe(0);
  });

  it("research with mock returns summary and sources", async () => {
    const mock = new MockSearchProvider();
    mock.setResults("React", [
      { title: "React Official", url: "https://react.dev", snippet: "React es una librería JS para UI", source: "mock" },
      { title: "React Wikipedia", url: "https://es.wikipedia.org/wiki/React", snippet: "React fue creado por Facebook en 2013", source: "mock" },
    ]);
    const { createLogger } = await import("../../src/logging/index.js");
    const logger = createLogger({ debugEnabled: false });
    const fetcher = { fetch: async () => { throw new Error("skip"); } } as unknown as typeof import("../../src/tools/web/fetcher.js").WebFetcher;
    const svc = new WebResearchService({ searchProvider: mock, fetcher, logger });
    const res = await svc.research("EV, busca información sobre React", { fetchPages: false });
    expect(res.query).toBe("React");
    expect(res.summary.length).toBeGreaterThan(10);
    expect(res.sources.length).toBe(2);
    expect(res.sources[0]!.url).toBe("https://react.dev");
  });

  it("never fabricates when no results — exact phrase required §23", async () => {
    const mock = new MockSearchProvider();
    const provider = { name: "empty", search: async () => [] } as unknown as typeof mock;
    const { createLogger } = await import("../../src/logging/index.js");
    const logger = createLogger({ debugEnabled: false });
    const fetcher = { fetch: async () => { throw new Error("skip"); } } as unknown as typeof import("../../src/tools/web/fetcher.js").WebFetcher;
    const svc = new WebResearchService({ searchProvider: provider, fetcher, logger });
    const res = await svc.research("cuál es la diferencia entre Docker y Kubernetes");
    expect(res.summary).toBe("No encontré una fuente suficientemente confiable para confirmarlo.");
  });
});
