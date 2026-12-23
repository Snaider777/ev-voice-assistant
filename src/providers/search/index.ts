export * from "./types.js";
export * from "./mock.js";
export * from "./fetch.js";
export * from "./keyless.js";

import type { AppConfig } from "../../config/index.js";
import type { SearchProvider } from "./types.js";
import { FetchSearchProvider } from "./fetch.js";
import { KeylessSearchProvider } from "./keyless.js";

/**
 * Brave when it is chosen or has a key; otherwise the key-less engines. It never returns the mock, even if an old
 * configuration says "mock": invented results must not reach a user (§23).
 */
export function createSearchProvider(config: Pick<AppConfig, "search">): SearchProvider {
  const apiKey = config.search?.apiKey?.trim() || undefined;
  if (config.search?.provider === "brave" || apiKey) return new FetchSearchProvider({ apiKey });
  return new KeylessSearchProvider();
}
