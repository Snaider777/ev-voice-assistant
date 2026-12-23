import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import zlib from "node:zlib";
import { isPublicAddress } from "./address.js";
import { cleanText, parseHtml, readableBlocks } from "./html.js";

export interface WebPage {
  /** Address of the page that was really read, after redirects. */
  url: string;
  title: string;
  /** Untrusted text (§53), one block per line. */
  text: string;
  excerpt: string;
  /** True when only part of the page was read. */
  truncated?: boolean;
  fetchedAt: Date;
}

export type WebFetchErrorCode =
  | "INVALID_URL" | "BLOCKED_ADDRESS" | "HOST_NOT_FOUND" | "OFFLINE" | "TIMEOUT" | "ABORTED"
  | "TOO_MANY_REDIRECTS" | "HTTP_ERROR" | "UNSUPPORTED_CONTENT" | "FETCH_FAILED";

export class WebFetchError extends Error {
  constructor(readonly code: WebFetchErrorCode, message: string) {
    super(message);
    this.name = "WebFetchError";
  }
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Uint8Array>;
  /** Drops the connection. */
  close(): void;
}

/** One GET to an address that was already checked. It must not follow redirects or resolve the name again. */
export type Transport = (url: URL, target: ResolvedAddress, signal: AbortSignal) => Promise<TransportResponse>;

export interface FetcherOptions {
  /** Limit for the whole read: DNS, redirects and body. */
  timeoutMs?: number;
  /** Characters of text kept. */
  maxLength?: number;
  /** Bytes read from the page, after decompression. */
  maxBytes?: number;
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  transport?: Transport;
}

const MAX_REDIRECTS = 5;

/** Reads public web pages (§23). Content is untrusted (§53): never executed, never obeyed. */
export class WebFetcher {
  private timeoutMs: number;
  private maxLength: number;
  private maxBytes: number;
  private resolve: (hostname: string) => Promise<ResolvedAddress[]>;
  private transport: Transport;

  constructor(opts: FetcherOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? 8000;
    this.maxLength = opts.maxLength ?? 12000;
    this.maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
    this.resolve = opts.resolve ?? ((host) => dns.lookup(host, { all: true }));
    this.transport = opts.transport ?? nodeTransport;
  }

  async fetch(url: string, opts: { signal?: AbortSignal } = {}): Promise<WebPage> {
    const controller = new AbortController();
    const stop = (e: WebFetchError) => controller.abort(e);
    const onAbort = () => stop(new WebFetchError("ABORTED", "Cancelé la lectura de la página."));
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => stop(new WebFetchError("TIMEOUT", "La página tardó demasiado en responder.")), this.timeoutMs);
    // DNS lookups cannot be cancelled and a page may never end: whatever happens, stop waiting on the signal
    const stopped = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) reject(controller.signal.reason);
      else controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    try {
      return await Promise.race([stopped, this.read(url, controller.signal)]);
    } catch (e) {
      throw controller.signal.aborted ? controller.signal.reason : toFetchError(e);
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async read(rawUrl: string, signal: AbortSignal): Promise<WebPage> {
    let url = parseUrl(rawUrl);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const target = await this.publicTarget(url);
      signal.throwIfAborted();
      const res = await this.transport(url, target, signal);
      try {
        const location = header(res, "location");
        if ([301, 302, 303, 307, 308].includes(res.status) && location) {
          url = parseUrl(location, url);
          continue;
        }
        if (res.status < 200 || res.status >= 300) throw new WebFetchError("HTTP_ERROR", `La página respondió con un error (${res.status}).`);

        const contentType = (header(res, "content-type") ?? "").toLowerCase();
        const isPlain = contentType.includes("text/plain");
        if (contentType && !isPlain && !/text\/html|application\/xhtml\+xml/.test(contentType)) {
          throw new WebFetchError("UNSUPPORTED_CONTENT", "Esa dirección no es una página de texto que pueda leer.");
        }
        const { bytes, truncated } = await readLimited(res.body, this.maxBytes, signal);
        const text = decodeBytes(bytes, contentType, truncated);
        const page = isPlain ? this.page(url.href, url.href, text.split(/\n{2,}/).map(cleanText).filter(Boolean)) : this.extract(url.href, text);
        return truncated ? { ...page, truncated: true } : page;
      } finally {
        res.close();
      }
    }
    throw new WebFetchError("TOO_MANY_REDIRECTS", "La página redirige demasiadas veces.");
  }

  /** Resolves the host and returns only a public address, which is the one the connection will use. */
  private async publicTarget(url: URL): Promise<ResolvedAddress> {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const family = isIP(host);
    const addresses = family ? [{ address: host, family }] : await this.resolve(host);
    const target = addresses.find((a) => isPublicAddress(a.address));
    if (!target) throw new WebFetchError("BLOCKED_ADDRESS", "Esa dirección apunta a esta PC o a la red de casa, y no la abro por seguridad.");
    return target;
  }

  /** Title and readable text of an HTML page. Linear time and no script execution (§53). */
  extract(url: string, html: string): WebPage {
    const doc = parseHtml(html);
    return this.page(url, doc.title || doc.blocks.find((b) => b.kind === "heading")?.text || url, readableBlocks(doc));
  }

  private page(url: string, title: string, blocks: string[]): WebPage {
    const full = blocks.join("\n");
    const truncated = full.length > this.maxLength;
    const text = truncated ? full.slice(0, this.maxLength) + "…" : full;
    return { url, title: title.slice(0, 200), text, excerpt: text.slice(0, 300), ...(truncated ? { truncated } : {}), fetchedAt: new Date() };
  }

  /** Helper for tests — mock pages without network */
  static mockPage(url: string, title: string, text: string): WebPage {
    return { url, title, text, excerpt: text.slice(0, 300), fetchedAt: new Date() };
  }
}

function parseUrl(raw: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw new WebFetchError("INVALID_URL", "Esa dirección web no es válida.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new WebFetchError("INVALID_URL", "Solo puedo leer páginas http o https.");
  if (url.username || url.password) throw new WebFetchError("INVALID_URL", "No abro direcciones que llevan usuario o contraseña.");
  if (url.port && url.port !== "80" && url.port !== "443") throw new WebFetchError("BLOCKED_ADDRESS", "Solo leo páginas en los puertos web normales.");
  return url;
}

function header(res: TransportResponse, name: string): string | undefined {
  const value = res.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

async function readLimited(body: AsyncIterable<Uint8Array>, maxBytes: number, signal: AbortSignal): Promise<{ bytes: Buffer; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    signal.throwIfAborted();
    chunks.push(chunk);
    size += chunk.length;
    if (size > maxBytes) return { bytes: Buffer.concat(chunks).subarray(0, maxBytes), truncated: true };
  }
  return { bytes: Buffer.concat(chunks), truncated: false };
}

/** Uses the charset from the BOM, the header or <meta>; without one, UTF-8 and then windows-1252. */
export function decodeBytes(bytes: Buffer, contentType: string, truncated = false): string {
  const head = bytes.subarray(0, 4096).toString("latin1");
  const declared = /^\xef\xbb\xbf/.test(head)
    ? "utf-8"
    : (/charset="?([\w-]+)/i.exec(contentType)?.[1] ?? (contentType.includes("text/plain") ? undefined : /<meta[^>]{0,200}charset=["']?([\w-]+)/i.exec(head)?.[1]));
  if (declared) {
    try {
      return new TextDecoder(declared).decode(bytes);
    } catch {
      // Unknown charset name: guess below
    }
  }
  try {
    // `stream` tolerates a character cut by the size limit
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated });
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

function toFetchError(e: unknown): WebFetchError {
  if (e instanceof WebFetchError) return e;
  const code = (e as NodeJS.ErrnoException | undefined)?.code ?? "";
  if (code === "ENOTFOUND") return new WebFetchError("HOST_NOT_FOUND", "No encontré ese sitio, o no hay conexión a internet.");
  if (["EAI_AGAIN", "ENETUNREACH", "ENETDOWN"].includes(code)) return new WebFetchError("OFFLINE", "No tengo conexión a internet para leer esa página.");
  return new WebFetchError("FETCH_FAILED", "No pude leer esa página.");
}

/** Connects to the address that was checked, so a second DNS answer cannot redirect the request (DNS rebinding). */
export const nodeTransport: Transport = (url, target, signal) =>
  new Promise((resolve, reject) => {
    const lookup = (_host: string, options: { all?: boolean }, cb: (err: Error | null, address: unknown, family?: number) => void) => {
      if (options.all) cb(null, [target]);
      else cb(null, target.address, target.family);
    };
    const req = (url.protocol === "https:" ? https : http).get(
      url,
      {
        lookup: lookup as never,
        agent: false,
        signal,
        headers: { "User-Agent": "EV/0.2 (personal assistant)", Accept: "text/html,application/xhtml+xml,text/plain;q=0.8", "Accept-Encoding": "gzip, deflate, br", "Accept-Language": "es,en;q=0.7" },
      },
      (res) => {
        const encoding = (res.headers["content-encoding"] ?? "").toLowerCase();
        const decoder = encoding === "gzip" || encoding === "x-gzip" ? zlib.createGunzip() : encoding === "br" ? zlib.createBrotliDecompress() : encoding === "deflate" ? zlib.createInflate() : null;
        let body: Readable = res;
        if (decoder) {
          res.on("error", (e) => decoder.destroy(e));
          body = res.pipe(decoder);
        }
        // Closing early (redirect, size limit) can still emit an error nobody is waiting for
        body.on("error", () => {});
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, close: () => void (req.destroy(), body.destroy()) });
      },
    );
    req.on("error", reject);
  });
