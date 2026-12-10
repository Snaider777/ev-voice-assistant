export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  source?: string;
  publishedAt?: string;
}

export interface SearchOptions {
  query: string;
  count?: number; // default 5
  lang?: string; // es|en
  freshness?: "day" | "week" | "month" | "year";
}

export interface SearchProvider {
  readonly name: string;
  search(opts: SearchOptions): Promise<SearchResult[]>;
}
