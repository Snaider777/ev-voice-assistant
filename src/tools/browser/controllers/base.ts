export interface BrowserPageLike {
  url(): string;
  title(): Promise<string>;
  bringToFront(): Promise<void>;
  close(): Promise<void>;
  isClosed(): boolean;
  goto(url: string, options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<unknown>;
  evaluate<R, Arg = unknown>(pageFunction: ((arg: Arg) => R) | string, arg?: Arg): Promise<R>;
  waitForSelector(selector: string, options?: { timeout?: number; state?: "attached" | "detached" | "visible" | "hidden" }): Promise<unknown>;
  click(selector: string, options?: { timeout?: number }): Promise<void>;
  fill(selector: string, value: string, options?: { timeout?: number }): Promise<void>;
  locator(selector: string): any;
  content?(): Promise<string>;
}

export interface BrowserContextLike {
  pages(): BrowserPageLike[];
  newPage(): Promise<BrowserPageLike>;
  close(): Promise<void>;
  on?(event: string, callback: (...args: any[]) => void): void;
}

export interface BrowserInstanceLike {
  contexts(): BrowserContextLike[];
  newContext(options?: Record<string, unknown>): Promise<BrowserContextLike>;
  close(): Promise<void>;
}

export interface BrowserController {
  readonly browserName: string;
  isOpen(userId: string): boolean;
  launchOrConnect(userId: string): Promise<BrowserPageLike>;
  getPage(userId: string): Promise<BrowserPageLike>;
  findPage(userId: string, predicate: (page: BrowserPageLike) => boolean | Promise<boolean>): Promise<BrowserPageLike | null>;
  close(userId?: string): Promise<void>;
}

export interface WebAIBrowserController extends BrowserController {
  getChatGPTPage(userId: string): Promise<BrowserPageLike>;
  getGeminiPage(userId: string, accountUrl?: string): Promise<BrowserPageLike>;
}

export async function isCdpAlive(port = 9222): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(600),
    });
    return res.ok;
  } catch {
    return false;
  }
}
