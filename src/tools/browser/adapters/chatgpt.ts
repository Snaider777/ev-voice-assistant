import type { WebAIAdapter, ConversationItem, ReadConversationResult, ExtractedMessage } from "./base.js";
import type { BrowserPageLike, WebAIBrowserController } from "../controllers/base.js";
import { ChatGPTSelectors } from "../selectors/chatgpt.js";
import { FileInjector } from "../ai/fileInjector.js";
import { submitComposer, writeComposer } from "../ai/composer.js";
import type { Allowlist } from "../../../security/allowlist.js";
import { gotoOrFail, hostMatches, waitUntil } from "../navigation.js";
import { rankTitles } from "../text.js";

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function conversationId(url: string): string | null {
  return /\/c\/([^/?#]+)/.exec(url)?.[1] ?? null;
}

export class ChatGPTAdapter implements WebAIAdapter {
  readonly providerName = "chatgpt";
  private browserController: WebAIBrowserController;

  constructor(controller: WebAIBrowserController, private readonly options: { allowlist?: Allowlist } = {}) {
    this.browserController = controller;
  }

  async open(userId: string): Promise<void> {
    await this.browserController.getChatGPTPage(userId);
  }

  async isSessionActive(userId: string): Promise<boolean> {
    const page = await this.browserController.getChatGPTPage(userId);
    return await page.evaluate((selectors) => {
      // Si el botón de login está visible y no hay composer, sesión inactiva
      const hasLogin = document.querySelector("a[href*='/login'], button[data-testid*='login']");
      const hasComposer = selectors.some((s: string) => !!document.querySelector(s));
      return hasComposer && !hasLogin;
    }, ChatGPTSelectors.composer);
  }

  async newChat(userId: string): Promise<void> {
    const page = await this.browserController.getChatGPTPage(userId);
    for (const sel of ChatGPTSelectors.newChatButton) {
      const clicked = await page.click(sel, { timeout: 1000 }).then(() => true, () => false);
      if (clicked && (await waitUntil(async () => !conversationId(page.url()), 3000))) return;
    }
    await gotoOrFail(page, "https://chatgpt.com");
  }

  async searchConversations(userId: string, query: string): Promise<ConversationItem[]> {
    const page = await this.browserController.getChatGPTPage(userId);

    // Intentar abrir el buscador de ChatGPT
    let searchOpened = false;
    for (const btnSel of ChatGPTSelectors.searchButton) {
      try {
        const btn = await page.waitForSelector(btnSel, { timeout: 1200 });
        if (btn) {
          await page.click(btnSel);
          searchOpened = true;
          break;
        }
      } catch {}
    }

    if (searchOpened) {
      for (const inputSel of ChatGPTSelectors.searchInput) {
        try {
          const input = await page.waitForSelector(inputSel, { timeout: 1500 });
          if (input) {
            await page.fill(inputSel, query);
            await new Promise((r) => setTimeout(r, 600));
            break;
          }
        } catch {}
      }
    }

    const matched = rankTitles(await this.listLinks(page), query);
    if (matched.length === 0 && searchOpened) await (page as any).keyboard?.press("Escape").catch(() => {});
    return matched.map((m) => ({ title: m.title, href: m.href, id: conversationId(m.href) ?? m.href }));
  }

  private listLinks(page: BrowserPageLike): Promise<Array<{ title: string; href: string }>> {
    return page.evaluate((selector: string) => {
      const seen = new Set<string>();
      return Array.from(document.querySelectorAll(selector))
        .map((el) => el as HTMLAnchorElement)
        .map((a) => ({ title: (a.innerText || a.getAttribute("title") || "").trim(), href: a.href || "" }))
        .filter((l) => l.title && l.href && !seen.has(l.href) && !!seen.add(l.href));
    }, ChatGPTSelectors.conversationLinks.join(", "));
  }

  /** Opens a conversation by id, address or title. True only if ChatGPT ends up in it. */
  async selectConversation(userId: string, identifierOrTitle: string): Promise<boolean> {
    const page = await this.browserController.getChatGPTPage(userId);
    const wanted = identifierOrTitle.trim();
    let url: string | undefined;
    if (CONVERSATION_ID.test(wanted)) url = `https://chatgpt.com/c/${wanted}`;
    else if (/^https?:/i.test(wanted)) url = hostMatches(wanted, "chatgpt.com") ? wanted : undefined;
    else url = rankTitles(await this.listLinks(page), wanted)[0]?.href;
    const id = url && conversationId(url);
    if (!url || !id) return false;
    await gotoOrFail(page, url);
    // ChatGPT goes back to the home page when the conversation does not exist
    return Boolean(await waitUntil(async () => conversationId(page.url()) === id, 3000));
  }

  async readConversation(
    userId: string,
    options?: { maxMessages?: number; summaryOnly?: boolean; range?: { start: number; count: number } }
  ): Promise<ReadConversationResult> {
    const page = await this.browserController.getChatGPTPage(userId);

    const data = await page.evaluate(() => {
      const byRole = Array.from(document.querySelectorAll("[data-message-author-role]"));
      const found = byRole.length > 0 ? byRole : Array.from(document.querySelectorAll("article[data-testid*='conversation-turn']"));
      return {
        title: document.title.replace(/\s*-\s*ChatGPT$/i, "").trim(),
        messages: found
          .filter((el) => !found.some((other) => other !== el && other.contains(el)))
          .map((el) => ({
            role: (el.getAttribute("data-message-author-role") || (el.className.includes("user") ? "user" : "assistant")) === "user" ? "user" : "assistant",
            text: (((el.querySelector(".markdown, .whitespace-pre-wrap, div.text-base") || el) as HTMLElement).innerText || "").trim(),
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

    // Generar un extracto/resumen conciso si es summaryOnly
    let summary: string | undefined;
    if (options?.summaryOnly && selectedMsgs.length > 0) {
      const last = selectedMsgs[selectedMsgs.length - 1];
      summary = `En esta conversación, el último mensaje fue de ${last.role === "assistant" ? "ChatGPT" : "ti"}: "${last.text.slice(0, 180)}..."`;
    }

    return {
      title: data.title,
      messages: selectedMsgs,
      totalMessages,
      summary,
    };
  }

  async writePrompt(userId: string, promptText: string): Promise<void> {
    await writeComposer(await this.browserController.getChatGPTPage(userId), ChatGPTSelectors.composer, promptText, "ChatGPT");
  }

  /** Resolves only when the message appears in the conversation. */
  async sendPrompt(userId: string): Promise<void> {
    await submitComposer(await this.browserController.getChatGPTPage(userId), ChatGPTSelectors, "ChatGPT");
  }

  async injectFile(
    userId: string,
    filePath: string,
    options?: { mode?: "attachment" | "paste"; instruction?: string }
  ): Promise<{ modeUsed: "attachment" | "paste"; fileName: string }> {
    const page = await this.browserController.getChatGPTPage(userId);
    const result = await FileInjector.inject(
      page,
      filePath,
      {
        fileInput: ChatGPTSelectors.fileInput,
        attachButton: ChatGPTSelectors.attachButton,
        composer: ChatGPTSelectors.composer,
      },
      { ...options, allowlist: this.options.allowlist }
    );
    return {
      modeUsed: result.modeUsed,
      fileName: result.fileName,
    };
  }

  /** True only if the control exists and ends in the requested state. */
  async setOption(userId: string, key: string, value: unknown): Promise<boolean> {
    if (key === "thinking" || key === "pensar") {
      const page = await this.browserController.getChatGPTPage(userId);
      const enable = Boolean(value);
      const readOrClick = (click: boolean): Promise<string | null> =>
        page.evaluate(
          ({ selectors, click }: { selectors: string; click: boolean }) => {
            const btn = (document.querySelector(selectors) ||
              Array.from(document.querySelectorAll("form button")).find((b) => /^(?:think|thinking|pensar|razonar)$/i.test(((b as HTMLElement).innerText || "").trim()))) as HTMLElement | null | undefined;
            if (!btn) return null;
            if (click) btn.click();
            return btn.getAttribute("aria-pressed");
          },
          { selectors: ChatGPTSelectors.thinkingToggle.join(", "), click }
        );
      const state = await readOrClick(false);
      if (state === null) return false;
      if ((state === "true") === enable) return true;
      await readOrClick(true);
      return Boolean(await waitUntil(async () => ((await readOrClick(false)) === "true") === enable, 2000));
    }
    return false;
  }
}
