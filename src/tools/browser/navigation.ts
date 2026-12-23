import { BrowserError } from "./errors.js";

const NAVIGATION_TIMEOUT_MS = 25_000;

/** Accepts "github.com" or a full web address. Anything that is not http(s) is rejected. */
export function normalizeWebUrl(raw: string): string {
  const text = raw.trim();
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `${/^(?:localhost|127\.0\.0\.1)(?=[:/]|$)/i.test(text) ? "http" : "https"}://${text}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new BrowserError("INVALID_URL", `"${text.slice(0, 80)}" no es una dirección web válida.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BrowserError("INVALID_URL", "Solo puedo abrir direcciones web (http o https).");
  }
  return url.href;
}

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** Compares the real host, so "google.com/search?q=youtube.com" is not YouTube. */
export function hostMatches(url: string, host: string): boolean {
  const name = parse(url)?.hostname.toLowerCase();
  if (!name) return false;
  const wanted = host.toLowerCase();
  // YouTube Music is another application with its own player
  if (wanted === "youtube.com" && name === "music.youtube.com") return false;
  return name === wanted || name.endsWith(`.${wanted}`);
}

export function isYouTubeWatch(url: string): boolean {
  return hostMatches(url, "youtube.com") && parse(url)?.pathname === "/watch";
}

function isWebPage(url: string): boolean {
  return /^https?:/i.test(url);
}

/** Navigates and throws unless the page really loaded. */
export async function gotoOrFail(page: any, url: string): Promise<void> {
  const host = parse(url)?.hostname || url;
  const before: string = page.url();
  let response: any;
  try {
    response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Some sites redirect with JavaScript while loading: the first navigation is aborted, the second one loads
    if (/interrupted by another navigation|ERR_ABORTED/i.test(msg)) {
      const settled = await Promise.resolve(page.waitForLoadState?.("domcontentloaded", { timeout: 10_000 })).then(() => true, () => false);
      if (settled && page.url() !== before && isWebPage(page.url())) return;
    }
    if (/Download is starting/i.test(msg)) throw new BrowserError("NAVIGATION_FAILED", "Esa dirección descarga un archivo, no abre una página.");
    if (/ERR_INTERNET_DISCONNECTED/i.test(msg)) throw new BrowserError("NAVIGATION_FAILED", `No pude abrir ${host}: no hay conexión a internet.`);
    if (/ERR_NAME_NOT_RESOLVED/i.test(msg)) throw new BrowserError("NAVIGATION_FAILED", `No pude abrir ${host}: esa dirección no existe o no responde.`);
    if (/timeout/i.test(msg)) throw new BrowserError("NAVIGATION_FAILED", `${host} tardó demasiado y no terminó de cargar.`);
    throw new BrowserError("NAVIGATION_FAILED", `No pude abrir ${host}: la página no cargó.`);
  }
  const status: number | undefined = response?.status?.();
  if (status === 404 || status === 410 || (status !== undefined && status >= 500)) {
    throw new BrowserError("NAVIGATION_FAILED", `${host} respondió con el error ${status}; esa página no está disponible.`);
  }
  if (/^chrome-error:/i.test(page.url())) throw new BrowserError("NAVIGATION_FAILED", `No pude abrir ${host}: la página no cargó.`);
}

/** Retries `check` until it returns something truthy or the time runs out. Errors count as "not yet". */
export async function waitUntil<T>(
  check: () => Promise<T | null | undefined | false>,
  timeoutMs: number,
  intervalMs = 250,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T | null> {
  const attempts = Math.max(1, Math.ceil(timeoutMs / intervalMs));
  for (let i = 0; i < attempts; i++) {
    const value = await check().catch(() => null);
    if (value) return value;
    if (i < attempts - 1) await sleep(intervalMs);
  }
  return null;
}
