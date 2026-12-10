export interface WebPage {
  url: string;
  title: string;
  text: string;
  excerpt: string;
  fetchedAt: Date;
}

export interface FetcherOptions {
  timeoutMs?: number;
  maxLength?: number;
}

/**
 * Webpage fetcher + extractor (§23).
 * Treats external content as untrusted (§53) — never executes.
 */
export class WebFetcher {
  private timeoutMs: number;
  private maxLength: number;

  constructor(opts: FetcherOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? 8000;
    this.maxLength = opts.maxLength ?? 12000;
  }

  async fetch(url: string): Promise<WebPage> {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), this.timeoutMs);

    let res: Response;
    try {
      res = await fetch(url, {
        signal: controller.signal,
        headers: {
          "User-Agent": "EV/0.1 (Personal Assistant; +https://example.com)",
          Accept: "text/html,application/xhtml+xml",
        },
      });
    } finally {
      clearTimeout(tid);
    }

    if (!res.ok) {
      throw new Error(`FETCH_FAILED ${res.status} ${res.statusText} for ${url}`);
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("text/html") && !contentType.includes("text/plain")) {
      throw new Error(`UNSUPPORTED_CONTENT_TYPE ${contentType} for ${url}`);
    }

    const html = await res.text();
    return this.extract(url, html);
  }

  /** Extract title + text from HTML — no JS execution, regex-based (§53) */
  extract(url: string, html: string): WebPage {
    const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
    const title = titleMatch ? decodeEntities(titleMatch[1]!.trim()) : url;

    let cleaned = html.replace(/<script[\s\S]*?<\/script>/gi, " ");
    cleaned = cleaned.replace(/<style[\s\S]*?<\/style>/gi, " ");
    cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, " ");
    // Remove nav/header/footer that pollute summaries (e.g. "Open main menu Inicio...")
    cleaned = cleaned.replace(/<nav[\s\S]*?<\/nav>/gi, " ");
    cleaned = cleaned.replace(/<header[\s\S]*?<\/header>/gi, " ");
    cleaned = cleaned.replace(/<footer[\s\S]*?<\/footer>/gi, " ");
    // Remove common nav fragments by id/class
    cleaned = cleaned.replace(/<[^>]*\b(?:nav|header|footer|menu|sidebar)\b[^>]*>[\s\S]*?<\/[^>]+>/gi, " ");

    // Prefer main/article content over full body
    let body: string | null = null;
    const mainMatch = cleaned.match(/<main[^>]*>([\s\S]*?)<\/main>/i);
    if (mainMatch) body = mainMatch[1]!;
    else {
      const articleMatch = cleaned.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
      if (articleMatch) body = articleMatch[1]!;
      else {
        const contentDiv = cleaned.match(/<div[^>]*class="[^"]*(?:content|post|entry|markdown)[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
        if (contentDiv) body = contentDiv[1]!;
        else {
          const bodyMatch = cleaned.match(/<body[^>]*>([\s\S]*)<\/body>/i);
          body = bodyMatch ? bodyMatch[1]! : cleaned;
        }
      }
    }

    // Extract paragraphs first — more relevant than div soup
    const paragraphs: string[] = [];
    const pRegex = /<p[^>]*>([\s\S]*?)<\/p>/gi;
    let m: RegExpExecArray | null;
    while ((m = pRegex.exec(body)) !== null) {
      let pText = m[1]!.replace(/<[^>]+>/g, " ");
      pText = decodeEntities(pText).replace(/\s+/g, " ").trim();
      if (pText.length > 40) paragraphs.push(pText); // filter nav crumbs
    }

    let text: string;
    if (paragraphs.length >= 2) {
      // Join top paragraphs until maxLength, prioritizing those with substantive length
      text = paragraphs.join(" ");
    } else {
      // Fallback: strip tags from body
      text = body.replace(/<[^>]+>/g, " ");
      text = decodeEntities(text).replace(/\s+/g, " ").trim();
      // Remove leading nav junk "Open main menu Inicio Sobre mi..."
      text = text.replace(/^Open main menu[\s\S]{0,300}?Blog\s+/i, "");
      text = text.replace(/^Inicio\s+Sobre mi\s+Libros\s+Cursos\s+Blog\s+/i, "");
    }

    text = text.replace(/\s+/g, " ").trim();
    if (text.length > this.maxLength) text = text.slice(0, this.maxLength) + "…";
    const excerpt = text.slice(0, 300);

    return {
      url,
      title: title.slice(0, 200),
      text,
      excerpt,
      fetchedAt: new Date(),
    };
  }

  /** Helper for tests — mock pages without network */
  static mockPage(url: string, title: string, text: string): WebPage {
    return { url, title, text, excerpt: text.slice(0, 300), fetchedAt: new Date() };
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}
