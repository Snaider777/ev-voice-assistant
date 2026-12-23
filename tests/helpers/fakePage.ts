import { vi } from "vitest";

/** Minimal element and page, enough to run the code that EV evaluates inside a website. No browser involved. */
export class FakeEl {
  innerText: string;
  className: string;
  href: string;
  value?: string;
  parent: FakeEl | null = null;
  clicks = 0;
  onClick: (() => void) | null = null;
  constructor(readonly attrs: Record<string, string> = {}, text = "", readonly children: FakeEl[] = []) {
    this.innerText = text;
    this.className = attrs["class"] ?? "";
    this.href = attrs["href"] ?? "";
    for (const c of children) c.parent = this;
  }
  getAttribute(name: string) {
    return this.attrs[name] ?? null;
  }
  contains(other: FakeEl | null): boolean {
    for (let e = other; e; e = e.parent) if (e === this) return true;
    return false;
  }
  querySelector(_s: string): FakeEl | null {
    return null;
  }
  querySelectorAll(_s: string): FakeEl[] {
    return [];
  }
  closest(_s: string): FakeEl | null {
    return null;
  }
  matches(s: string) {
    return s.split(", ").includes(this.attrs["tag"] ?? "");
  }
  focus() {}
  dispatchEvent() {
    return true;
  }
  click() {
    this.clicks++;
    this.onClick?.();
  }
}

export interface FakePageOptions {
  url?: string;
  title?: string;
  /** What each selector finds. A comma list finds the union, as in a real page. */
  find?: (selector: string) => FakeEl[];
  bodyText?: () => string;
}

export function fakePage(opts: FakePageOptions = {}) {
  let url = opts.url ?? "https://example.com/";
  let closed = false;
  const find = (selector: string) => [...new Set(selector.split(", ").flatMap((s) => opts.find?.(s) ?? []))];
  const page = {
    url: () => url,
    setUrl: (u: string) => void (url = u),
    title: async () => opts.title ?? "Página",
    isClosed: () => closed,
    close: vi.fn(async () => void (closed = true)),
    bringToFront: vi.fn(async () => {}),
    goto: vi.fn(async (u: string) => {
      url = u;
      return { status: () => 200 } as unknown;
    }),
    waitForSelector: vi.fn(async (s: string) => {
      if (find(s).length === 0) throw new Error("Timeout");
      return {};
    }),
    click: vi.fn(async (s: string) => {
      const el = find(s)[0];
      if (!el) throw new Error("Timeout");
      el.click();
    }),
    fill: vi.fn(async (s: string, text: string) => {
      const el = find(s)[0];
      if (!el) throw new Error("Timeout");
      if (el.value !== undefined) el.value = text;
      else el.innerText = text;
    }),
    keyboard: { press: vi.fn(async (_k: string) => {}) },
    evaluate: vi.fn(async (fn: unknown, arg?: unknown): Promise<any> => {
      if (typeof fn !== "function") return undefined;
      const g = globalThis as unknown as { document?: unknown };
      const previous = g.document;
      g.document = {
        title: opts.title ?? "",
        body: { innerText: opts.bodyText?.() ?? "" },
        querySelector: (s: string) => find(s)[0] ?? null,
        querySelectorAll: find,
      };
      try {
        return (fn as (a: unknown) => unknown)(arg);
      } finally {
        g.document = previous;
      }
    }),
    locator: vi.fn(),
  };
  return page;
}
