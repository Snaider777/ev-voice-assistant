import type { BrowserPageLike, WebAIBrowserController } from "./base.js";
import path from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { BrowserError } from "../errors.js";
import { gotoOrFail, hostMatches } from "../navigation.js";

/**
 * BraveController — único punto de conexión de EV con el navegador (§24-§26).
 *
 * Modo personal (EV_ALLOW_PERSONAL_BROWSER=true, elegido por el usuario):
 *   EV se conecta por CDP (127.0.0.1:9222) a tu Brave normal, con tus cuentas de
 *   YouTube, Spotify, Gemini y ChatGPT. Si Brave está abierto SIN el modo EV, EV no lo
 *   cierra a la fuerza: avisa y espera la orden "reinicia Brave".
 * Modo aislado (por defecto, false): un perfil Brave propio por usuario en data/browser/brave/<usuario>.
 *   Windows elige un puerto libre para cada perfil y Brave lo anota en su carpeta (DevToolsActivePort).
 *   EV solo se conecta si quien responde en ese puerto es el Brave de ese perfil, así un usuario
 *   nunca puede acabar en el navegador de otro.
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

/** Everything that touches the machine, replaceable in tests. */
export interface BraveDeps {
  findBrave(): string | null;
  isBraveRunning(): boolean;
  spawnBrave(executable: string, args: string[]): void;
  /** `webSocketDebuggerUrl` of whatever answers on that port, or null. */
  debuggerUrl(port: number): Promise<string | null>;
  /** Addresses of the open tabs, the most recently used first. */
  recentTabs(port: number): Promise<string[]>;
  connect(endpoint: string): Promise<any>;
  sleep(ms: number): Promise<void>;
}

async function fetchJson(url: string, timeoutMs: number): Promise<any> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

const realDeps: BraveDeps = {
  findBrave: findBravePath,
  isBraveRunning,
  spawnBrave(executable, args) {
    const child = spawn(executable, args, { detached: true, stdio: "ignore", shell: false });
    child.on("error", () => {}); // reported as a timeout while waiting for the control port
    child.unref();
  },
  async debuggerUrl(port) {
    return (await fetchJson(`http://127.0.0.1:${port}/json/version`, 1200))?.webSocketDebuggerUrl ?? null;
  },
  async recentTabs(port) {
    const list = await fetchJson(`http://127.0.0.1:${port}/json/list`, 1200);
    return Array.isArray(list) ? list.filter((t) => t?.type === "page").map((t) => String(t.url)) : [];
  },
  async connect(endpoint) {
    let chromium: any;
    try {
      chromium = ((await import("playwright")) as any).chromium;
    } catch {
      throw new Error("PLAYWRIGHT_NOT_INSTALLED: ejecuta `npm install`");
    }
    // Con muchas pestañas abiertas el enganche puede atascarse un momento (página cargando):
    // tiempo límite corto + un reintento en vez de esperar 30 s.
    try {
      return await chromium.connectOverCDP(endpoint, { timeout: 10000 });
    } catch {
      return await chromium.connectOverCDP(endpoint, { timeout: 15000 });
    }
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/**
 * Folder name for a user's profile. Ids that are not plain lowercase get a hash, so two different
 * ids can never point to the same folder (Windows ignores case) nor leave the profile store.
 */
export function profileFolderName(userId: string): string {
  if (/^[a-z0-9][a-z0-9_-]{0,63}$/.test(userId) && !/^(?:con|prn|aux|nul|com\d|lpt\d)$/.test(userId)) return userId;
  const readable = userId.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").slice(0, 40);
  return `${readable}~${createHash("sha256").update(userId).digest("hex").slice(0, 16)}`;
}

const NEW_TAB = (u: string) => u === "about:blank" || u.startsWith("brave://newtab") || u.startsWith("chrome://newtab") || u === "chrome://new-tab-page/";

interface Connection {
  browser: any;
  context: any;
  port: number;
}

export interface BraveControllerOptions {
  profileBase?: string;
  allowPersonal?: boolean;
  personalPort?: number;
  deps?: Partial<BraveDeps>;
}

export class BraveController implements WebAIBrowserController {
  readonly browserName = "Brave";
  private readonly profileBase: string;
  private readonly allowPersonal: boolean;
  private readonly personalPort: number;
  private readonly deps: BraveDeps;
  private connections = new Map<string, Connection>();
  /** One connection attempt at a time per profile. */
  private connecting = new Map<string, Promise<Connection>>();

  constructor(options: BraveControllerOptions | string = {}, allowPersonalLegacy?: boolean) {
    const opts: BraveControllerOptions = typeof options === "string" ? { profileBase: options, allowPersonal: allowPersonalLegacy } : options;
    this.profileBase = opts.profileBase ?? "./data/browser/brave";
    this.allowPersonal = opts.allowPersonal ?? false;
    this.personalPort = opts.personalPort ?? 9222;
    this.deps = { ...realDeps, ...opts.deps };
  }

  isPersonalMode(): boolean {
    return this.allowPersonal;
  }

  /** En modo personal todos los usuarios comparten la misma conexión (mismo perfil de Brave). */
  private key(userId: string): string {
    return this.allowPersonal ? "__personal__" : userId;
  }

  getProfileDir(userId: string): string {
    return path.resolve(path.join(this.profileBase, profileFolderName(userId)));
  }

  private connection(userId: string): Connection | null {
    const conn = this.connections.get(this.key(userId));
    if (!conn) return null;
    try {
      return typeof conn.browser?.isConnected === "function" && !conn.browser.isConnected() ? null : conn;
    } catch {
      return null;
    }
  }

  isOpen(userId: string): boolean {
    try {
      return (this.connection(userId)?.context?.pages?.() ?? []).some((p: any) => !p.isClosed());
    } catch {
      return false;
    }
  }

  /** Port of the Brave that belongs to this user, or null if it is not running in EV mode. */
  private async findPort(userId: string): Promise<number | null> {
    if (this.allowPersonal) return (await this.deps.debuggerUrl(this.personalPort)) ? this.personalPort : null;
    let port: number;
    let wsPath: string;
    try {
      const lines = fs.readFileSync(path.join(this.getProfileDir(userId), "DevToolsActivePort"), "utf-8").split(/\r?\n/);
      port = Number(lines[0]);
      wsPath = (lines[1] ?? "").trim();
    } catch {
      return null;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !wsPath) return null;
    // The file may be old: another program or another user's Brave could be using that port now
    const url = await this.deps.debuggerUrl(port);
    return url?.endsWith(wsPath) ? port : null;
  }

  private async connect(userId: string, port: number): Promise<Connection> {
    const browser = await this.deps.connect(`http://127.0.0.1:${port}`);
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const conn: Connection = { browser, context, port };
    const k = this.key(userId);
    browser.on?.("disconnected", () => {
      if (this.connections.get(k) === conn) this.connections.delete(k);
    });
    this.connections.set(k, conn);
    return conn;
  }

  private launchArgs(userId: string): string[] {
    const common = ["--no-first-run", "--no-default-browser-check"];
    if (this.allowPersonal) return [`--remote-debugging-port=${this.personalPort}`, ...common, "--restore-last-session"];
    const dir = this.getProfileDir(userId);
    fs.mkdirSync(dir, { recursive: true });
    // Port 0: Windows picks a free one and Brave writes it in the profile folder
    return ["--remote-debugging-port=0", ...common, `--user-data-dir=${dir}`];
  }

  private async spawnAndConnect(userId: string): Promise<Connection> {
    const bravePath = this.deps.findBrave();
    if (!bravePath) throw new Error(`${BRAVE_NOT_INSTALLED}: no encontré Brave instalado.`);
    this.deps.spawnBrave(bravePath, this.launchArgs(userId));
    for (let waited = 0; waited < 12000; waited += 350) {
      await this.deps.sleep(350);
      const port = await this.findPort(userId);
      if (port !== null) return this.connect(userId, port);
    }
    if (!this.allowPersonal) {
      throw new BrowserError("BRAVE_PROFILE_BUSY", "No pude tomar el control del Brave de EV. Si tienes abierta una ventana que abrió EV, ciérrala y vuelve a pedírmelo.");
    }
    throw new Error(`${BRAVE_NOT_IN_EV_MODE}: Brave no habilitó el puerto de control de EV.`);
  }

  private async openConnection(userId: string): Promise<Connection> {
    const port = await this.findPort(userId);
    if (port !== null) return this.connect(userId, port);
    if (this.allowPersonal && this.deps.isBraveRunning()) {
      // Brave abierto sin el modo EV: cerrarlo sería destructivo → pedir permiso al usuario.
      throw new Error(`${BRAVE_NOT_IN_EV_MODE}: Brave está abierto sin el modo de control de EV.`);
    }
    return this.spawnAndConnect(userId);
  }

  private async ensureConnected(userId: string): Promise<Connection> {
    const existing = this.connection(userId);
    if (existing) return existing;
    const k = this.key(userId);
    let pending = this.connecting.get(k);
    if (!pending) {
      pending = this.openConnection(userId).finally(() => this.connecting.delete(k));
      this.connecting.set(k, pending);
    }
    return pending;
  }

  /** Conecta con Brave (o lo abre en modo EV si está cerrado). */
  async launchOrConnect(userId: string): Promise<BrowserPageLike> {
    await this.ensureConnected(userId);
    return this.getPage(userId);
  }

  /** Se conecta solo si Brave ya está en modo EV; nunca abre el navegador. */
  async connectIfRunning(userId: string): Promise<boolean> {
    if (this.connection(userId)) return true;
    const pending = this.connecting.get(this.key(userId));
    try {
      if (pending) return Boolean(await pending);
      const port = await this.findPort(userId);
      if (port === null) return false;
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
      await this.close(userId);
      await this.launchOrConnect(userId);
      return;
    }
    for (const conn of this.connections.values()) {
      try { await conn.browser?.close?.(); } catch { /* desconectar */ }
    }
    this.connections.clear();
    if (process.platform === "win32" && this.deps.isBraveRunning()) {
      spawnSync("taskkill", ["/IM", "brave.exe"], { shell: false, windowsHide: true });
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && this.deps.isBraveRunning()) await new Promise((r) => setTimeout(r, 400));
      if (this.deps.isBraveRunning()) {
        if (hasBraveWindows()) {
          // Una ventana no se cerró (p. ej. "¿Salir sin guardar?"): no se fuerza.
          throw new Error(`${BRAVE_NOT_IN_EV_MODE}: Brave no se cerró (quizá tiene algo sin guardar). Ciérralo tú y vuelve a pedírmelo.`);
        }
        // Solo quedan procesos en segundo plano sin ventana.
        spawnSync("taskkill", ["/F", "/T", "/IM", "brave.exe"], { shell: false, windowsHide: true });
        await new Promise((r) => setTimeout(r, 800));
      }
    }
    await this.spawnAndConnect(userId);
  }

  getContext(userId: string): any {
    return this.connections.get(this.key(userId))?.context ?? null;
  }

  /** La pestaña usada más recientemente (la que el usuario ve); si no se puede saber, la última abierta. */
  async getPage(userId: string): Promise<BrowserPageLike> {
    const conn = await this.ensureConnected(userId);
    const pages: any[] = (conn.context?.pages?.() ?? []).filter((p: any) => !p.isClosed());
    if (pages.length > 1) {
      // Playwright makes every tab believe it has the focus, so the order comes from Brave itself
      for (const url of await this.deps.recentTabs(conn.port)) {
        const page = pages.find((p) => p.url() === url);
        if (page) return page;
      }
    }
    return pages[pages.length - 1] ?? (await conn.context.newPage());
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
  async getOrOpenTab(userId: string, host: string, url: string): Promise<BrowserPageLike> {
    await this.ensureConnected(userId);
    const existing = await this.findPage(userId, (p) => hostMatches(p.url(), host));
    if (existing) {
      await existing.bringToFront().catch(() => {});
      return existing;
    }
    const ctx = this.getContext(userId);
    const blank = ((ctx?.pages?.() ?? []) as BrowserPageLike[]).find((p) => !p.isClosed() && NEW_TAB(p.url()));
    const page: BrowserPageLike = blank ?? (await ctx.newPage());
    try {
      await gotoOrFail(page, url);
    } catch (e) {
      if (!blank) await page.close().catch(() => {});
      throw e;
    }
    await page.bringToFront().catch(() => {});
    return page;
  }

  async getYouTubePage(userId: string, url = "https://www.youtube.com"): Promise<BrowserPageLike> {
    return this.getOrOpenTab(userId, "youtube.com", url);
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
