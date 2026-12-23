import type { WebAIAdapter, ConversationItem, ReadConversationResult, ExtractedMessage } from "./base.js";
import type { BrowserPageLike, WebAIBrowserController } from "../controllers/base.js";
import { GeminiSelectors } from "../selectors/gemini.js";
import { FileInjector } from "../ai/fileInjector.js";
import { submitComposer, writeComposer } from "../ai/composer.js";
import type { Allowlist } from "../../../security/allowlist.js";
import { gotoOrFail, hostMatches, waitUntil } from "../navigation.js";
import { rankTitles } from "../text.js";

export interface GeminiAccountConfig {
  id: string;
  label: string;
  accountIndex: number;
  url: string;
}

const DEFAULT_ACCOUNT: GeminiAccountConfig = { id: "gemini-primary", label: "principal", accountIndex: 0, url: "https://gemini.google.com/app" };

function conversationId(url: string): string | null {
  return /\/app\/([^/?#]+)/.exec(url)?.[1] ?? null;
}

export class GeminiAdapter implements WebAIAdapter {
  readonly providerName = "gemini";
  private browserController: WebAIBrowserController;
  private accounts: GeminiAccountConfig[];
  /** Account chosen by each user; the first one configured is the default. */
  private chosen = new Map<string, GeminiAccountConfig>();
  private defaultAccount: GeminiAccountConfig;

  constructor(
    controller: WebAIBrowserController,
    accounts: GeminiAccountConfig[] = [],
    private readonly options: { allowlist?: Allowlist } = {}
  ) {
    this.browserController = controller;
    this.accounts = accounts.length > 0 ? accounts : [DEFAULT_ACCOUNT];
    this.defaultAccount = this.accounts[0]!;
  }

  getActiveAccount(userId?: string): GeminiAccountConfig {
    return (userId !== undefined && this.chosen.get(userId)) || this.defaultAccount;
  }

  /** With `userId`, only that user changes account. Without it, the default for everyone changes. */
  setActiveAccount(accountIdentifierOrNumber: string | number, userId?: string): GeminiAccountConfig {
    const raw = String(accountIdentifierOrNumber).toLowerCase().trim();
    const second = raw === "2" || raw === "segunda" || raw === "dos" || raw.includes("secundar");
    const account = (second && this.accounts[1]) || this.accounts[0]!;
    if (userId === undefined) this.defaultAccount = account;
    else this.chosen.set(userId, account);
    return account;
  }

  async open(userId: string, options?: { account?: string | number }): Promise<void> {
    if (options?.account !== undefined) {
      this.setActiveAccount(options.account, userId);
    }
    const account = this.getActiveAccount(userId);
    const page = await this.browserController.getGeminiPage(userId, account.url);
    // Si la pestaña de Gemini ya abierta está en otra cuenta (/u/N distinto), cambiar a la configurada.
    const current = page.url().match(/\/u\/(\d+)\//);
    const currentIndex = current ? parseInt(current[1]!, 10) : 0;
    if (currentIndex !== account.accountIndex) {
      await gotoOrFail(page, account.url);
    }
  }

  async isSessionActive(userId: string): Promise<boolean> {
    const page = await this.browserController.getGeminiPage(userId, this.getActiveAccount(userId).url);
    return await page.evaluate((selectors) => {
      const hasComposer = selectors.some((s: string) => !!document.querySelector(s));
      const hasSignIn = document.querySelector("a[href*='accounts.google.com'], button[aria-label*='Sign in']");
      return hasComposer && !hasSignIn;
    }, GeminiSelectors.composer);
  }

  async verifyActiveAccount(userId: string): Promise<{ matched: boolean; detectedIndex?: number; message?: string }> {
    const page = await this.browserController.getGeminiPage(userId, this.getActiveAccount(userId).url);
    const url = page.url();
    const match = url.match(/\/u\/(\d+)\//);
    const detectedIndex = match ? parseInt(match[1]!, 10) : undefined;

    if (detectedIndex !== undefined && detectedIndex !== this.getActiveAccount(userId).accountIndex) {
      return {
        matched: false,
        detectedIndex,
        message: `En Brave, Gemini abrió la cuenta /u/${detectedIndex}/ y no la configurada (/u/${this.getActiveAccount(userId).accountIndex}/). Inicia sesión con esa cuenta de Google en Brave o ajusta "geminiAccounts" en config/default.json.`,
      };
    }
    return { matched: true, detectedIndex };
  }

  async newChat(userId: string): Promise<void> {
    const account = this.getActiveAccount(userId);
    const page = await this.browserController.getGeminiPage(userId, account.url);
    for (const sel of GeminiSelectors.newChatButton) {
      const clicked = await page.click(sel, { timeout: 1000 }).then(() => true, () => false);
      if (clicked && (await waitUntil(async () => !conversationId(page.url()), 3000))) return;
    }
    await gotoOrFail(page, account.url);
  }

  async searchConversations(userId: string, query: string): Promise<ConversationItem[]> {
    const page = await this.browserController.getGeminiPage(userId, this.getActiveAccount(userId).url);
    return rankTitles(await this.listLinks(page), query).map((m) => ({ title: m.title, href: m.href, id: conversationId(m.href) ?? m.href }));
  }

  private listLinks(page: BrowserPageLike): Promise<Array<{ title: string; href: string }>> {
    return page.evaluate((selector: string) => {
      const seen = new Set<string>();
      return Array.from(document.querySelectorAll(selector))
        .map((el) => el as HTMLAnchorElement)
        .map((a) => ({ title: (a.innerText || a.getAttribute("aria-label") || "").trim(), href: a.href || "" }))
        .filter((l) => l.title && l.href && !seen.has(l.href) && !!seen.add(l.href));
    }, GeminiSelectors.conversationLinks.join(", "));
  }

  /** Opens a conversation by id, address or title. True only if Gemini ends up in it. */
  async selectConversation(userId: string, identifierOrTitle: string): Promise<boolean> {
    const account = this.getActiveAccount(userId);
    const page = await this.browserController.getGeminiPage(userId, account.url);
    const wanted = identifierOrTitle.trim();
    let url: string | undefined;
    if (/^[0-9a-f]{16,}$/i.test(wanted)) url = `https://gemini.google.com/u/${account.accountIndex}/app/${wanted}`;
    else if (/^https?:/i.test(wanted)) url = hostMatches(wanted, "gemini.google.com") ? wanted : undefined;
    else url = rankTitles(await this.listLinks(page), wanted)[0]?.href;
    const id = url && conversationId(url);
    if (!url || !id) return false;
    await gotoOrFail(page, url);
    return Boolean(await waitUntil(async () => conversationId(page.url()) === id, 3000));
  }

  async readConversation(
    userId: string,
    options?: { maxMessages?: number; summaryOnly?: boolean; range?: { start: number; count: number } }
  ): Promise<ReadConversationResult> {
    const page = await this.browserController.getGeminiPage(userId, this.getActiveAccount(userId).url);

    const data = await page.evaluate(() => {
      const turns = Array.from(document.querySelectorAll("user-query, model-response"));
      const found = turns.length > 0 ? turns : Array.from(document.querySelectorAll("div.query-content, div.response-content, div.model-response-text"));
      return {
        title: document.title.replace(/\s*-\s*Gemini$/i, "").trim(),
        messages: found
          .filter((el) => !found.some((other) => other !== el && other.contains(el)))
          .map((el) => ({
            role: el.matches("user-query, div.query-content") ? "user" : "assistant",
            text: ((el as HTMLElement).innerText || "").trim(),
          }))
          .filter((m) => m.text),
      };
    });

    const allMsgs = data.messages as ExtractedMessage[];
    const totalMessages = allMsgs.length;

    let selectedMsgs: ExtractedMessage[] = [];
    if (options?.range) {
      selectedMsgs = allMsgs.slice(options.range.start, options.range.start + options.range.count);
    } else {
      const limit = options?.maxMessages ?? 2;
      selectedMsgs = allMsgs.slice(-limit);
    }

    let summary: string | undefined;
    if (options?.summaryOnly && selectedMsgs.length > 0) {
      const last = selectedMsgs[selectedMsgs.length - 1];
      summary = `En esta conversación de Gemini, el último mensaje fue de ${last.role === "assistant" ? "Gemini" : "ti"}: "${last.text.slice(0, 180)}..."`;
    }

    return {
      title: data.title,
      messages: selectedMsgs,
      totalMessages,
      summary,
    };
  }

  async writePrompt(userId: string, promptText: string): Promise<void> {
    await writeComposer(await this.browserController.getGeminiPage(userId, this.getActiveAccount(userId).url), GeminiSelectors.composer, promptText, "Gemini");
  }

  /** Resolves only when the message appears in the conversation. */
  async sendPrompt(userId: string): Promise<void> {
    await submitComposer(await this.browserController.getGeminiPage(userId, this.getActiveAccount(userId).url), GeminiSelectors, "Gemini");
  }

  async injectFile(
    userId: string,
    filePath: string,
    options?: { mode?: "attachment" | "paste"; instruction?: string }
  ): Promise<{ modeUsed: "attachment" | "paste"; fileName: string }> {
    const page = await this.browserController.getGeminiPage(userId, this.getActiveAccount(userId).url);
    const result = await FileInjector.inject(
      page,
      filePath,
      {
        fileInput: GeminiSelectors.fileInput,
        attachButton: GeminiSelectors.attachButton,
        composer: GeminiSelectors.composer,
      },
      { ...options, allowlist: this.options.allowlist }
    );
    return {
      modeUsed: result.modeUsed,
      fileName: result.fileName,
    };
  }

  async setOption(userId: string, key: string, value: unknown): Promise<boolean> {
    const page = await this.browserController.getGeminiPage(userId, this.getActiveAccount(userId).url);
    const targetVal = String(value).toLowerCase();

    if (key === "model" || key === "thinking" || key === "razonamiento") {
      // Intentar abrir el selector de modelos
      for (const pickerSel of GeminiSelectors.modelPicker) {
        try {
          const btn = await page.waitForSelector(pickerSel, { timeout: 1000 });
          if (btn) {
            await page.click(pickerSel);
            await new Promise((r) => setTimeout(r, 400));
            // Buscar la opción seleccionada dentro del menú desplegado
            const clicked = await page.evaluate((val) => {
              const options = Array.from(document.querySelectorAll("[role='menuitem'], [role='option'], mat-option, .mat-mdc-menu-item"));
              for (const opt of options) {
                const text = (opt as HTMLElement).innerText?.toLowerCase() || "";
                if (text.includes(val)) {
                  (opt as HTMLElement).click();
                  return true;
                }
              }
              return false;
            }, targetVal);
            return clicked;
          }
        } catch {}
      }
    }
    return false;
  }
}
