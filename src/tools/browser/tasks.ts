import { z } from "zod";
import type { EVTool, ToolContext } from "../types.js";
import type { BrowserAutomationService } from "./types.js";
import type { WebResearchService } from "../web/research.js";
import type { Logger } from "../../logging/index.js";
import { BrowserError } from "./errors.js";
import { runBrowserTool } from "./tools.js";

export interface BrowserTaskResult {
  success: boolean;
  message: string;
  tabs?: Array<{ url: string; title: string }>;
  sources?: Array<{ title: string; url: string }>;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `una ${one}` : `${n} ${many}`;
}

function failedText(n: number): string {
  return n === 1 ? "una no cargó" : `${n} no cargaron`;
}

/**
 * BrowserTasks §24-27, §36 — multi-step and multi-tab work. Counts only the pages that really loaded.
 * Isolated per user via BrowserAutomationService profile.
 */
export class BrowserTaskService {
  private browser: BrowserAutomationService;
  private research?: WebResearchService;
  private logger: Logger;

  constructor(opts: { browser: BrowserAutomationService; research?: WebResearchService; logger: Logger }) {
    this.browser = opts.browser;
    this.research = opts.research;
    this.logger = opts.logger.child("browser-tasks");
  }

  /** Multi-step: search → collect → open tabs to compare (§36) */
  async researchAndCompare(userId: string, topics: string[], perTopic = 2, signal?: AbortSignal): Promise<BrowserTaskResult> {
    if (!this.research) throw new BrowserError("RESEARCH_NOT_AVAILABLE", "La búsqueda web no está disponible.");
    const sources: Array<{ title: string; url: string }> = [];
    for (const topic of topics) {
      if (signal?.aborted) break;
      const res = await this.research.research(topic, { maxSources: perTopic, fetchPages: false });
      for (const s of res.sources) if (!sources.some((x) => x.url === s.url)) sources.push({ title: s.title, url: s.url });
    }
    const { opened, failed } = await this.openAll(userId, sources, signal);
    return {
      success: opened.length > 0,
      message:
        sources.length === 0
          ? `No encontré páginas sobre ${topics.join(", ")}.`
          : opened.length === 0
            ? "Encontré páginas, pero ninguna cargó en el navegador."
            : `Busqué ${topics.join(", ")} y dejé ${plural(opened.length, "página abierta", "páginas abiertas")} para comparar${failed > 0 ? ` (${failedText(failed)})` : ""}.`,
      tabs: await this.browser.listTabs(userId),
      sources: opened,
    };
  }

  /** Shopping research: open multiple product pages */
  async shoppingResearch(userId: string, query: string, maxTabs = 3): Promise<BrowserTaskResult> {
    if (this.research) return this.researchAndCompare(userId, [query], maxTabs);
    // Without research, the results page is all EV can offer
    await this.browser.search(userId, query);
    return { success: true, message: `Abrí en el navegador la búsqueda de "${query}".`, tabs: await this.browser.listTabs(userId) };
  }

  /** Multi-tab workflow: open several URLs at once */
  async openMultipleTabs(userId: string, urls: string[], signal?: AbortSignal): Promise<BrowserTaskResult> {
    const { opened, failed } = await this.openAll(userId, urls.map((url) => ({ url, title: url })), signal);
    return {
      success: opened.length > 0,
      message:
        opened.length === 0
          ? "No pude abrir ninguna de esas páginas."
          : `Abrí ${plural(opened.length, "pestaña", "pestañas")}${failed > 0 ? `; ${failedText(failed)}` : ""}.`,
      tabs: await this.browser.listTabs(userId),
      sources: opened,
    };
  }

  /** Website navigation with extraction */
  async navigateAndExtract(userId: string, url: string): Promise<BrowserTaskResult & { text: string }> {
    const info = await this.browser.navigate(userId, url);
    const text = await this.browser.getPageText(userId);
    return { success: true, message: `En ${info.title}: ${text.slice(0, 200)}…`, text, tabs: await this.browser.listTabs(userId) };
  }

  /** A page that does not load does not stop the others; a browser that does not open stops everything. */
  private async openAll<T extends { url: string }>(userId: string, pages: T[], signal?: AbortSignal): Promise<{ opened: T[]; failed: number }> {
    const opened: T[] = [];
    let failed = 0;
    if (pages.length > 0 && !this.browser.isOpen(userId)) await this.browser.openEdge(userId);
    for (const page of pages) {
      if (signal?.aborted) break;
      try {
        await this.browser.openTab(userId, page.url);
        opened.push(page);
      } catch (e) {
        failed++;
        this.logger.warn("Page did not load", { error: (e instanceof Error ? e.message : String(e)).slice(0, 120) });
      }
    }
    return { opened, failed };
  }
}

/** Multi-tab work as tools, so the assistant can plan with it (§36). */
export function createBrowserTaskTools(service: BrowserTaskService): Record<string, EVTool> {
  const run = (tool: string, context: ToolContext | undefined, body: (userId: string) => Promise<BrowserTaskResult>) =>
    runBrowserTool(tool, context, async (uid) => {
      const { success, message, sources } = await body(uid);
      if (!success) throw new BrowserError(context?.signal?.aborted ? "CANCELLED" : "NOTHING_OPENED", context?.signal?.aborted ? "Cancelado." : message);
      return { message, pages: sources ?? [] };
    });
  type Out = { message: string; pages: Array<{ title: string; url: string }> };

  const research: EVTool<{ topics: string[]; pagesPerTopic?: number }, Out> = {
    name: "research_and_open",
    description: "Busca uno o varios temas o productos en internet y deja abiertas en el navegador las mejores páginas para compararlas",
    inputSchema: z.object({ topics: z.array(z.string().min(1)).min(1).max(4), pagesPerTopic: z.number().int().min(1).max(4).optional() }),
    riskLevel: "LOW",
    confirmation: (input) => `Voy a buscar ${input.topics.join(", ")} y abrir las páginas en el navegador. ¿Lo hago?`,
    describe: (out) => out.message,
    execute: (input, context) => run("research_and_open", context, (uid) => service.researchAndCompare(uid, input.topics, input.pagesPerTopic, context?.signal)),
  };

  const openTabs: EVTool<{ urls: string[] }, Out> = {
    name: "open_tabs",
    description: "Abre varias páginas web a la vez, cada una en su pestaña",
    inputSchema: z.object({ urls: z.array(z.string().min(1)).min(1).max(8) }),
    riskLevel: "LOW",
    confirmation: (input) => `Voy a abrir ${input.urls.length} páginas en el navegador. ¿Lo hago?`,
    describe: (out) => out.message,
    execute: (input, context) => run("open_tabs", context, (uid) => service.openMultipleTabs(uid, input.urls, context?.signal)),
  };

  return { research_and_open: research, open_tabs: openTabs } as unknown as Record<string, EVTool>;
}
