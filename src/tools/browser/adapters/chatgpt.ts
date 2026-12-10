import type { WebAIAdapter, ConversationItem, ReadConversationResult, ExtractedMessage } from "./base.js";
import type { WebAIBrowserController } from "../controllers/base.js";
import { ChatGPTSelectors } from "../selectors/chatgpt.js";
import { FileInjector } from "../ai/fileInjector.js";

export class ChatGPTAdapter implements WebAIAdapter {
  readonly providerName = "chatgpt";
  private browserController: WebAIBrowserController;

  constructor(controller: WebAIBrowserController) {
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
      try {
        const btn = await page.waitForSelector(sel, { timeout: 1500 });
        if (btn) {
          await page.click(sel);
          return;
        }
      } catch {}
    }
    // Fallback: navegar directo a la raíz
    await page.goto("https://chatgpt.com", { waitUntil: "domcontentloaded" });
  }

  async searchConversations(userId: string, query: string): Promise<ConversationItem[]> {
    const page = await this.browserController.getChatGPTPage(userId);
    const qLower = query.toLowerCase().trim();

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

    // Extraer enlaces de conversaciones visibles
    const items = await page.evaluate((selectors) => {
      const results: Array<{ title: string; href: string }> = [];
      const seen = new Set<string>();

      for (const sel of selectors) {
        const els = Array.from(document.querySelectorAll(sel));
        for (const el of els) {
          const a = el as HTMLAnchorElement;
          const href = a.href || "";
          const title = (a.innerText || a.getAttribute("title") || "").trim();
          if (title && href && !seen.has(href)) {
            seen.add(href);
            results.push({ title, href });
          }
        }
      }
      return results;
    }, ChatGPTSelectors.conversationLinks);

    // Filtrar candidatos relevantes
    const matched = items.filter((item) => {
      const t = item.title.toLowerCase();
      return t.includes(qLower) || qLower.split(" ").some((w) => w.length > 3 && t.includes(w));
    });

    return (matched.length > 0 ? matched : items.slice(0, 5)).map((m) => ({
      title: m.title,
      href: m.href,
      id: m.href.split("/c/")[1] || m.href,
    }));
  }

  async selectConversation(userId: string, identifierOrTitle: string): Promise<boolean> {
    const page = await this.browserController.getChatGPTPage(userId);
    const target = identifierOrTitle.toLowerCase().trim();

    // Si es URL o ID directo
    if (identifierOrTitle.startsWith("http") || /^[0-9a-f-]+$/i.test(identifierOrTitle)) {
      const url = identifierOrTitle.startsWith("http")
        ? identifierOrTitle
        : `https://chatgpt.com/c/${identifierOrTitle}`;
      await page.goto(url, { waitUntil: "domcontentloaded" });
      return true;
    }

    // Buscar en los enlaces del DOM
    const clicked = await page.evaluate(
      ({ titleTarget, selectors }: { titleTarget: string; selectors: string[] }) => {
        for (const sel of selectors) {
          const els = Array.from(document.querySelectorAll(sel));
          for (const el of els) {
            const a = el as HTMLAnchorElement;
            const text = (a.innerText || a.getAttribute("title") || "").toLowerCase().trim();
            if (text.includes(titleTarget) || titleTarget.includes(text)) {
              a.click();
              return true;
            }
          }
        }
        return false;
      },
      { titleTarget: target, selectors: ChatGPTSelectors.conversationLinks }
    );

    return Boolean(clicked);
  }

  async readConversation(
    userId: string,
    options?: { maxMessages?: number; summaryOnly?: boolean; range?: { start: number; count: number } }
  ): Promise<ReadConversationResult> {
    const page = await this.browserController.getChatGPTPage(userId);

    const data = await page.evaluate(() => {
      const turns = Array.from(document.querySelectorAll("article[data-testid*='conversation-turn'], div[data-message-author-role]"));
      const msgs: Array<{ role: string; text: string }> = [];

      for (const turn of turns) {
        let role = turn.getAttribute("data-message-author-role") || "";
        if (!role) {
          const isUser = turn.querySelector("[data-message-author-role='user']") || turn.className.includes("user");
          role = isUser ? "user" : "assistant";
        }
        const textEl = turn.querySelector(".markdown, .whitespace-pre-wrap, div.text-base") || turn;
        const text = (textEl as HTMLElement).innerText?.trim() || "";
        if (text) {
          msgs.push({
            role: role.toLowerCase().includes("user") ? "user" : "assistant",
            text,
          });
        }
      }

      return {
        title: document.title.replace(/\s*-\s*ChatGPT$/i, "").trim(),
        messages: msgs,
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
    const page = await this.browserController.getChatGPTPage(userId);

    for (const sel of ChatGPTSelectors.composer) {
      try {
        const el = await page.waitForSelector(sel, { timeout: 1500 });
        if (el) {
          try {
            await page.fill(sel, promptText);
            return;
          } catch {}
          const ok = await page.evaluate(
            ({ text, selector }: { text: string; selector: string }) => {
              const node = document.querySelector(selector) as HTMLElement;
              if (node) {
                node.focus();
                if ("value" in node) {
                  (node as HTMLInputElement).value = text;
                } else {
                  const p = node.querySelector("p");
                  if (p) {
                    p.textContent = text;
                  } else {
                    node.innerText = text;
                  }
                }
                node.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
                node.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
                try {
                  node.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
                } catch {}
                return true;
              }
              return false;
            },
            { text: promptText, selector: sel }
          );
          if (ok) return;
        }
      } catch {}
    }

    throw new Error("UI_CALIBRATION_REQUIRED: No pude localizar el cuadro de texto de ChatGPT. Puede que la interfaz haya cambiado.");
  }

  async sendPrompt(userId: string): Promise<void> {
    const page = await this.browserController.getChatGPTPage(userId);

    for (const sel of ChatGPTSelectors.sendButton) {
      try {
        const btn = await page.waitForSelector(sel, { timeout: 1500 });
        if (btn) {
          await page.click(sel);
          return;
        }
      } catch {}
    }

    // Fallback: pulsar Enter en el composer
    for (const compSel of ChatGPTSelectors.composer) {
      try {
        const comp = await page.waitForSelector(compSel, { timeout: 1000 });
        if (comp) {
          await page.click(compSel);
          const p = page as any;
          if (p.keyboard?.press) {
            await p.keyboard.press("Enter");
            return;
          }
        }
      } catch {}
    }

    throw new Error("UI_CALIBRATION_REQUIRED: No pude localizar el botón de enviar en ChatGPT.");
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
      options
    );
    return {
      modeUsed: result.modeUsed,
      fileName: result.fileName,
    };
  }

  async setOption(userId: string, key: string, value: unknown): Promise<boolean> {
    if (key === "thinking" || key === "pensar") {
      const page = await this.browserController.getChatGPTPage(userId);
      const shouldEnable = Boolean(value);

      return Boolean(
        await page.evaluate(
          ({ enable, selectors }: { enable: boolean; selectors: string[] }) => {
            for (const sel of selectors) {
              const btn = document.querySelector(sel) as HTMLElement;
              if (btn) {
                const isPressed = btn.getAttribute("aria-pressed") === "true" || btn.className.includes("active");
                if (isPressed !== enable) {
                  btn.click();
                  return true;
                }
                return true;
              }
            }
            return false;
          },
          { enable: shouldEnable, selectors: ChatGPTSelectors.thinkingToggle }
        )
      );
    }
    return false;
  }
}
