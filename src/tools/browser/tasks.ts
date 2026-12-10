import type { BrowserAutomationService } from "./types.js";
import type { WebResearchService } from "../web/research.js";
import type { Logger } from "../../logging/index.js";

export interface BrowserTaskResult {
  success: boolean;
  message: string;
  tabs?: Array<{ url: string; title: string }>;
  sources?: Array<{ title: string; url: string }>;
}

/**
 * BrowserTasks §24-27 — multi-step, multi-tab, research, forms, messaging drafts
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

  /** Multi-step: search → collect → compare → open tabs (§36) */
  async researchAndCompare(userId: string, topics: string[]): Promise<BrowserTaskResult> {
    if (!this.research) throw new Error("WebResearchService not available");
    await this.ensureOpen(userId);
    const sources: Array<{ title: string; url: string }> = [];
    for (const topic of topics) {
      const res = await this.research.research(topic, { maxSources: 2, fetchPages: false });
      for (const s of res.sources) {
        sources.push({ title: s.title, url: s.url });
        await this.browser.openTab(userId, s.url);
      }
    }
    const tabs = await this.browser.listTabs(userId);
    return {
      success: true,
      message: `Investigué ${topics.length} temas y abrí ${sources.length} páginas para comparar.`,
      tabs,
      sources,
    };
  }

  /** Shopping research: open multiple product pages */
  async shoppingResearch(userId: string, query: string, maxTabs = 3): Promise<BrowserTaskResult> {
    await this.ensureOpen(userId);
    if (this.research) {
      const res = await this.research.research(query, { maxSources: maxTabs, fetchPages: false });
      for (const s of res.sources) await this.browser.openTab(userId, s.url);
      return {
        success: true,
        message: `Encontré ${res.sources.length} opciones para "${query}". Las dejé abiertas para comparar.`,
        sources: res.sources.map((s) => ({ title: s.title, url: s.url })),
        tabs: await this.browser.listTabs(userId),
      };
    }
    // Fallback without research: just search
    await this.browser.search(userId, query);
    return { success: true, message: `Buscando "${query}" en el navegador.`, tabs: await this.browser.listTabs(userId) };
  }

  /** Multi-tab workflow: open several URLs at once */
  async openMultipleTabs(userId: string, urls: string[]): Promise<BrowserTaskResult> {
    await this.ensureOpen(userId);
    for (const url of urls) await this.browser.openTab(userId, url);
    const tabs = await this.browser.listTabs(userId);
    return { success: true, message: `Abrí ${urls.length} pestañas.`, tabs };
  }

  /** Website navigation with extraction */
  async navigateAndExtract(userId: string, url: string): Promise<BrowserTaskResult & { text: string }> {
    await this.ensureOpen(userId);
    const info = await this.browser.navigate(userId, url);
    const text = await this.browser.getPageText(userId);
    return { success: true, message: `En ${info.title}: ${text.slice(0, 200)}…`, text, tabs: await this.browser.listTabs(userId) };
  }

  private async ensureOpen(userId: string): Promise<void> {
    if (!this.browser.isOpen(userId)) await this.browser.openEdge(userId);
  }
}
