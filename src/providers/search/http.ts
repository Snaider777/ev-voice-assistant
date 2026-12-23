import { SearchError } from "./types.js";

export const SEARCH_USER_AGENT = "EV/0.2 (personal assistant)";
const TIMEOUT_MS = 8000;

/** GET with one time limit for headers and body. HTTP statuses are left to each provider. */
export async function searchGet(url: string, headers: Record<string, string>, signal?: AbortSignal, timeoutMs = TIMEOUT_MS): Promise<{ status: number; body: string }> {
  const limit = AbortSignal.timeout(timeoutMs);
  try {
    // A redirect could carry the key or the question to another host
    const res = await fetch(url, { headers, redirect: "error", signal: signal ? AbortSignal.any([limit, signal]) : limit });
    return { status: res.status, body: await res.text() };
  } catch (e) {
    if (signal?.aborted) throw new SearchError("ABORTED");
    if (limit.aborted) throw new SearchError("SEARCH_TIMEOUT");
    const code = ((e as Error).cause as NodeJS.ErrnoException | undefined)?.code ?? "";
    // The hosts are fixed and known, so a name that does not resolve means there is no internet
    const offline = ["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH"].includes(code);
    throw new SearchError(offline ? "SEARCH_OFFLINE" : "SEARCH_FAILED", e);
  }
}

export function parseJson<T>(body: string): T {
  try {
    return JSON.parse(body) as T;
  } catch (e) {
    throw new SearchError("SEARCH_FAILED", e);
  }
}
