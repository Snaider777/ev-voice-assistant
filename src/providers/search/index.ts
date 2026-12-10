export * from "./types.js";
export * from "./mock.js";
export * from "./fetch.js";

import type { AppConfig } from "../../config/index.js";
import type { SearchProvider } from "./types.js";
import { MockSearchProvider } from "./mock.js";
import { FetchSearchProvider } from "./fetch.js";

export function createSearchProvider(config: AppConfig): SearchProvider {
  const provider = (config as unknown as { search?: { provider?: string; apiKey?: string } }).search?.provider ?? "mock";
  switch (provider) {
    case "mock":
      return new MockSearchProvider();
    case "brave":
    case "fetch":
      return new FetchSearchProvider({ apiKey: (config as unknown as { search?: { apiKey?: string } }).search?.apiKey });
    default:
      return new MockSearchProvider();
  }
}
