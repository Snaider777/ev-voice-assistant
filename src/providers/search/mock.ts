import type { SearchProvider, SearchOptions, SearchResult } from "./types.js";

export class MockSearchProvider implements SearchProvider {
  readonly name = "mock";

  // key: lowercased query substring -> results
  private canned = new Map<string, SearchResult[]>();

  setResults(queryContains: string, results: SearchResult[]): void {
    this.canned.set(queryContains.toLowerCase(), results);
  }

  clear(): void {
    this.canned.clear();
  }

  async search(opts: SearchOptions): Promise<SearchResult[]> {
    const q = opts.query.toLowerCase();
    for (const [key, results] of this.canned.entries()) {
      if (q.includes(key) || key.includes(q)) {
        return results.slice(0, opts.count ?? 5);
      }
    }

    // Default mock results — deterministic, no network
    const count = opts.count ?? 5;
    return Array.from({ length: Math.min(count, 3) }, (_, i) => ({
      title: `Resultado mock ${i + 1} para "${opts.query}"`,
      url: `https://example.com/mock/${encodeURIComponent(opts.query)}/${i + 1}`,
      snippet: `Snippet mock ${i + 1} sobre ${opts.query}. Información de ejemplo para pruebas.`,
      source: "mock",
    }));
  }
}
