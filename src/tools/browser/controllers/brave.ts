import type { BrowserPageLike, WebAIBrowserController } from "./base.js";
import path from "node:path";
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";

/**
 * BraveController — único punto de conexión de EV con el navegador (§24-§26).
 *
 * Modo personal (EV_ALLOW_PERSONAL_BROWSER=true, elegido por el usuario):
 *   EV se conecta por CDP (127.0.0.1:9222) a tu Brave normal, con tus cuentas de
 *   YouTube, Spotify, Gemini y ChatGPT. Si Brave está abierto SIN el modo EV, EV no lo
 *   cierra a la fuerza: avisa y espera la orden "reinicia Brave".
 * Modo aislado (por defecto, false): un perfil Brave propio por usuario en data/browser/brave/<usuario>.
 *
 * Seguridad: nunca se usa --remote-allow-origins=* (permitiría a páginas web conectarse al
 * puerto de control). Playwright no lo necesita.
 */

export const BRAVE_NOT_IN_EV_MODE = "BRAVE_NOT_IN_EV_MODE";
export const BRAVE_NOT_INSTALLED = "BRAVE_NOT_INSTALLED";

export function findBravePath(): string | null {
  const candidates = [
    "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    "C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    path.join(process.env.LOCALAPPDATA || "", "BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
  ];
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

function isBraveRunning(): boolean {
  if (process.platform !== "win32") return false;
  try {
    const out = spawnSync("tasklist", ["/FI", "IMAGENAME eq brave.exe", "/NH"], { encoding: "utf-8", shell: false, windowsHide: true });
    return /brave\.exe/i.test(out.stdout ?? "");
  } catch {
    return false;
  }
}

/** ¿Hay alguna ventana visible de Brave? (para no forzar el cierre de ventanas con trabajo) */
function hasBraveWindows(): boolean {
  try {
    const out = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "@(Get-Process brave -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }).Count"],
      { encoding: "utf-8", shell: false, windowsHide: true },
    );
    return Number((out.stdout ?? "0").trim()) > 0;
  } catch {
    return true; // ante la duda, no forzar
  }
}

async function cdpAlive(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(700) });
    return res.ok;
  } catch {
    return false;
  }
}

const NEW_TAB = (u: string) => u === "about:blank" || u.startsWith("brave://newtab") || u.startsWith("chrome://newtab") || u === "chrome://new-tab-page/";

interface Connection {
  browser: any;
  context: any;
}

export interface BraveControllerOptions {
  profileBase?: string;
  allowPersonal?: boolean;
  personalPort?: number;
  isolatedBasePort?: number;
}

export class BraveController implements WebAIBrowserController {
  readonly browserName = "Brave";
  private readonly profileBase: string;
  private readonly allowPersonal: boolean;
  private readonly personalPort: number;
  private readonly isolatedBasePort: number;
  private connections = new Map<string, Connection>();

  constructor(options: BraveControllerOptions | string = {}, allowPersonalLegacy?: boolean) {
    const opts: BraveControllerOptions = typeof options === "string" ? { profileBase: options, allowPersonal: allowPersonalLegacy } : options;
    this.profileBase = opts.profileBase ?? "./data/browser/brave";
    this.allowPersonal = opts.allowPersonal ?? false;
    this.personalPort = opts.personalPort ?? 9222;
    this.isolatedBasePort = opts.isolatedBasePort ?? 9230;
  }

  isPersonalMode(): boolean {
    return this.allowPersonal;
  }

  /** En modo personal todos los usuarios comparten la misma conexión (mismo perfil de Brave). */
  private key(userId: string): string {
    return this.allowPersonal ? "__personal__" : userId;
  }

  private portFor(userId: string): number {
    if (this.allowPersonal) return this.personalPort;
    let h = 0;
    for (const ch of userId) h = (h * 31 + ch.charCodeAt(0)) % 50;
    return this.isolatedBasePort + h;
  }

  isOpen(userId: string): boolean {
    const conn = this.connections.get(this.key(userId));
    if (!conn) return false;
    try {
      if (conn.browser && typeof conn.browser.isConnected === "function" && !conn.browser.isConnected()) return false;
      return (conn.context?.pages?.() ?? []).some((p: any) => !p.isClosed());
    } catch {
      return false;
    }
  }

  private async connect(userId: string, port: number): Promise<Connection> {
    let chromium: any;
    try {
      chromium = ((await import("playwright")) as any).chromium;
    } catch {
      throw new Error("PLAYWRIGHT_NOT_INSTALLED: ejecuta `npm install`");
    }
    // Con muchas pestañas abiertas el enganche puede atascarse un momento (página cargando):
    // tiempo límite corto + un reintento en vez de esperar 30 s.
    let browser: any;
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10000 });
    } catch {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 15000 });
    }
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const conn = { browser, context };
    const k = this.key(userId);
    browser.on?.("disconnected", () => {
      if (this.connections.get(k) === conn) this.connections.delete(k);
    });
    this.connections.set(k, conn);
    return conn;
  }

  private launchArgs(userId: string, port: number): string[] {
    const args = [`--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check"];
    if (this.allowPersonal) {
      args.push("--restore-last-session");
    } else {
      const dir = path.resolve(path.join(this.profileBase, userId));
      fs.mkdirSync(dir, { recursive: true });
      args.push(`--user-data-dir=${dir}`);
    }
    return args;
  }

  private async spawnAndConnect(userId: string, port: number): Promise<Connection> {
    const bravePath = findBravePath();
    if (!bravePath) throw new Error(`${BRAVE_NOT_INSTALLED}: no encontré Brave instalado.`);
    const child = spawn(bravePath, this.launchArgs(userId, port), { detached: true, stdio: "ignore", shell: false });
    child.unref();
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 350));
      if (await cdpAlive(port)) return this.connect(userId, port);
    }
    throw new Error(`${BRAVE_NOT_IN_EV_MODE}: Brave no habilitó el puerto de control de EV.`);
  }

  /** Conecta con Brave (o lo abre en modo EV si está cerrado). */
  async launchOrConnect(userId: string): Promise<BrowserPageLike> {
    if (this.isOpen(userId)) return this.getPage(userId);
    const port = this.portFor(userId);
    if (await cdpAlive(port)) {
      await this.connect(userId, port);
      return this.getPage(userId);
    }
    if (this.allowPersonal && isBraveRunning()) {
      // Brave abierto sin el modo EV: cerrarlo sería destructivo → pedir permiso al usuario.
      throw new Error(`${BRAVE_NOT_IN_EV_MODE}: Brave está abierto sin el modo de control de EV.`);
    }
    await this.spawnAndConnect(userId, port);
    return this.getPage(userId);
  }

  /** Se conecta solo si Brave ya está en modo EV; nunca abre el navegador. */
  async connectIfRunning(userId: string): Promise<boolean> {
    if (this.isOpen(userId)) return true;
    const port = this.portFor(userId);
    if (!(await cdpAlive(port))) return false;
    try {
      await this.connect(userId, port);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Cierra Brave de forma ordenada (como al pulsar la X, conserva pestañas) y lo reabre en modo EV.
   * Solo se llama cuando el usuario lo pide explícitamente ("reinicia Brave").
   */
  async restartInEVMode(userId: string): Promise<void> {
    if (!this.allowPersonal) {
      // Modo aislado: no se toca el Brave personal; basta con abrir la instancia de EV.
      await this.close();
      await this.launchOrConnect(userId);
      return;
    }
    for (const conn of this.connections.values()) {
      try { await conn.browser?.close?.(); } catch { /* desconectar */ }
    }
    this.connections.clear();
    if (process.platform === "win32" && isBraveRunning()) {
      spawnSync("taskkill", ["/IM", "brave.exe"], { shell: false, windowsHide: true });
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && isBraveRunning()) await new Promise((r) => setTimeout(r, 400));
      if (isBraveRunning()) {
        if (hasBraveWindows()) {
          // Una ventana no se cerró (p. ej. "¿Salir sin guardar?"): no se fuerza.
          throw new Error(`${BRAVE_NOT_IN_EV_MODE}: Brave no se cerró (quizá tiene algo sin guardar). Ciérralo tú y vuelve a pedírmelo.`);
        }
        // Solo quedan procesos en segundo plano sin ventana.
        spawnSync("taskkill", ["/F", "/T", "/IM", "brave.exe"], { shell: false, windowsHide: true });
        await new Promise((r) => setTimeout(r, 800));
      }
    }
    await this.spawnAndConnect(userId, this.portFor(userId));
  }

  getContext(userId: string): any {
    return this.connections.get(this.key(userId))?.context ?? null;
  }

  /** Pestaña en primer plano (la que el usuario ve); si no se puede saber, la última abierta. */
  async getPage(userId: string): Promise<BrowserPageLike> {
    if (!this.isOpen(userId)) await this.launchOrConnect(userId);
    const ctx = this.getContext(userId);
    const pages: any[] = (ctx?.pages?.() ?? []).filter((p: any) => !p.isClosed());
    for (const p of pages) {
      const visible = await Promise.race([
        p.evaluate("document.visibilityState === 'visible' && document.hasFocus()").catch(() => false),
        new Promise((r) => setTimeout(() => r(false), 400)),
      ]);
      if (visible) return p;
    }
    return pages[pages.length - 1] ?? (await ctx.newPage());
  }

  async findPage(userId: string, predicate: (page: BrowserPageLike) => boolean | Promise<boolean>): Promise<BrowserPageLike | null> {
    const ctx = this.getContext(userId);
    const pages: BrowserPageLike[] = ctx?.pages?.() ?? [];
    for (const p of pages) {
      try {
        if (!p.isClosed() && (await predicate(p))) return p;
      } catch {
        // pestaña cerrándose
      }
    }
    return null;
  }

  /** Busca una pestaña cuyo host coincida; si no hay, reutiliza una pestaña vacía o abre una nueva. */
  async getOrOpenTab(userId: string, hostIncludes: string, url: string): Promise<BrowserPageLike> {
    await this.launchOrConnect(userId);
    const existing = await this.findPage(userId, (p) => p.url().includes(hostIncludes));
    if (existing) {
      await existing.bringToFront().catch(() => {});
      return existing;
    }
    const ctx = this.getContext(userId);
    const blank = ((ctx?.pages?.() ?? []) as BrowserPageLike[]).find((p) => !p.isClosed() && NEW_TAB(p.url()));
    const page: BrowserPageLike = blank ?? (await ctx.newPage());
    await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => {});
    await page.bringToFront().catch(() => {});
    return page;
  }

  async getYouTubePage(userId: string): Promise<BrowserPageLike> {
    return this.getOrOpenTab(userId, "youtube.com", "https://www.youtube.com");
  }

  async getSpotifyPage(userId: string, url = "https://open.spotify.com"): Promise<BrowserPageLike> {
    return this.getOrOpenTab(userId, "open.spotify.com", url);
  }

  async getChatGPTPage(userId: string): Promise<BrowserPageLike> {
    return this.getOrOpenTab(userId, "chatgpt.com", "https://chatgpt.com/");
  }

  async getGeminiPage(userId: string, accountUrl = "https://gemini.google.com/app"): Promise<BrowserPageLike> {
    return this.getOrOpenTab(userId, "gemini.google.com", accountUrl);
  }

  /** Desconecta EV de Brave. En modo personal NO cierra tu navegador. */
  async close(userId?: string): Promise<void> {
    const keys = userId ? [this.key(userId)] : [...this.connections.keys()];
    for (const k of keys) {
      const conn = this.connections.get(k);
      if (!conn) continue;
      try {
        await conn.browser?.close?.(); // connectOverCDP: solo desconecta
      } catch {
        // ya desconectado
      }
      this.connections.delete(k);
    }
  }
}
