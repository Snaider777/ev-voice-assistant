export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  /** Engine that returned it, e.g. "brave", "duckduckgo" or "wikipedia". */
  source?: string;
  publishedAt?: string;
}

export interface SearchOptions {
  query: string;
  count?: number; // default 5
  lang?: string; // es|en
  freshness?: "day" | "week" | "month" | "year";
  signal?: AbortSignal;
}

/** An empty list means the search ran and found nothing. Anything else that goes wrong throws SearchError. */
export interface SearchProvider {
  readonly name: string;
  search(opts: SearchOptions): Promise<SearchResult[]>;
}

export type SearchErrorCode = "SEARCH_NO_KEY" | "SEARCH_AUTH" | "SEARCH_QUOTA" | "SEARCH_BLOCKED" | "SEARCH_OFFLINE" | "SEARCH_TIMEOUT" | "SEARCH_FAILED" | "ABORTED";

const MESSAGES: Record<SearchErrorCode, string> = {
  SEARCH_NO_KEY: "La búsqueda web con Brave necesita una clave y no está configurada.",
  SEARCH_AUTH: "El buscador rechazó la clave configurada.",
  SEARCH_QUOTA: "Se agotó el cupo de búsquedas web por ahora.",
  SEARCH_BLOCKED: "El buscador gratuito bloqueó la consulta. Intenta más tarde o configura una clave de búsqueda.",
  SEARCH_OFFLINE: "No tengo conexión para realizar esa búsqueda, pero sigo disponible para tareas locales.",
  SEARCH_TIMEOUT: "El buscador tardó demasiado en responder.",
  SEARCH_FAILED: "El buscador no respondió como esperaba, así que no pude buscar.",
  ABORTED: "Cancelé la búsqueda.",
};

export class SearchError extends Error {
  constructor(readonly code: SearchErrorCode, detail?: unknown) {
    super(MESSAGES[code], detail === undefined ? undefined : { cause: detail });
    this.name = "SearchError";
  }
}
