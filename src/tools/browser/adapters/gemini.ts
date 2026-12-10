import type { WebAIAdapter, ConversationItem, ReadConversationResult, ExtractedMessage } from "./base.js";
import type { WebAIBrowserController } from "../controllers/base.js";
import { GeminiSelectors } from "../selectors/gemini.js";
import { FileInjector } from "../ai/fileInjector.js";

export interface GeminiAccountConfig {
  id: string;
  label: string;
  accountIndex: number;
  url: string;
}

export class GeminiAdapter implements WebAIAdapter {
  readonly providerName = "gemini";
  private browserController: WebAIBrowserController;
  private accounts: GeminiAccountConfig[];
  private activeAccount: GeminiAccountConfig;

  constructor(
    controller: WebAIBrowserController,
    accounts: GeminiAccountConfig[] = [
      { id: "gemini-primary", label: "principal", accountIndex: 0, url: "https://gemini.google.com/app" },
    ]
  ) {
    this.browserController = controller;
    this.accounts = accounts.length > 0 ? accounts : [{ id: "gemini-primary", label: "principal", accountIndex: 0, url: "https://gemini.google.com/app" }];
    this.activeAccount = accounts[0]!;
  }

  getActiveAccount(): GeminiAccountConfig {
    return this.activeAccount;
  }

  setActiveAccount(accountIdentifierOrNumber: string | number): GeminiAccountConfig {
    const raw = String(accountIdentifierOrNumber).toLowerCase().trim();
    if (raw === "2" || raw === "segunda" || raw === "dos" || raw.includes("secundar")) {
      this.activeAccount = this.accounts[1] || this.accounts[0]!;
    } else {
      this.activeAccount = this.accounts[0]!;
    }
    return this.activeAccount;
  }

  async open(userId: string, options?: { account?: string | number }): Promise<void> {
    if (options?.account !== undefined) {
      this.setActiveAccount(options.account);
    }
    const page = await this.browserController.getGeminiPage(userId, this.activeAccount.url);
    // Si la pestaña de Gemini ya abierta está en otra cuenta (/u/N distinto), cambiar a la configurada.
    const current = page.url().match(/\/u\/(\d+)\//);
    const currentIndex = current ? parseInt(current[1]!, 10) : 0;
    if (currentIndex !== this.activeAccount.accountIndex) {
      await page.goto(this.activeAccount.url, { waitUntil: "domcontentloaded" }).catch(() => {});
    }
  }

  async isSessionActive(userId: string): Promise<boolean> {
    const page = await this.browserController.getGeminiPage(userId, this.activeAccount.url);
    return await page.evaluate((selectors) => {
      const hasComposer = selectors.some((s: string) => !!document.querySelector(s));
      const hasSignIn = document.querySelector("a[href*='accounts.google.com'], button[aria-label*='Sign in']");
      return hasComposer && !hasSignIn;
    }, GeminiSelectors.composer);
  }

  async verifyActiveAccount(userId: string): Promise<{ matched: boolean; detectedIndex?: number; message?: string }> {
    const page = await this.browserController.getGeminiPage(userId, this.activeAccount.url);
    const url = page.url();
    const match = url.match(/\/u\/(\d+)\//);
    const detectedIndex = match ? parseInt(match[1]!, 10) : undefined;

    if (detectedIndex !== undefined && detectedIndex !== this.activeAccount.accountIndex) {
      return {
        matched: false,
        detectedIndex,
        message: `En Brave, Gemini abrió la cuenta /u/${detectedIndex}/ y no la configurada (/u/${this.activeAccount.accountIndex}/). Inicia sesión con esa cuenta de Google en Brave o ajusta "geminiAccounts" en config/default.json.`,
      };
    }
    return { matched: true, detectedIndex };
  }

  async newChat(userId: string): Promise<void> {
    const page = await this.browserController.getGeminiPage(userId, this.activeAccount.url);
    for (const sel of GeminiSelectors.newChatButton) {
      try {
        const btn = await page.waitForSelector(sel, { timeout: 1500 });
        if (btn) {
          await page.click(sel);
          return;
        }
      } catch {}
    }
    await page.goto(this.activeAccount.url, { waitUntil: "domcontentloaded" });
  }

  async searchConversations(userId: string, query: string): Promise<ConversationItem[]> {
    const page = await this.browserController.getGeminiPage(userId, this.activeAccount.url);
    const qLower = query.toLowerCase().trim();

    const items = await page.evaluate((selectors) => {
      const results: Array<{ title: string; href: string }> = [];
      const seen = new Set<string>();

      for (const sel of selectors) {
        const els = Array.from(document.querySelectorAll(sel));
        for (const el of els) {
          const a = el as HTMLAnchorElement;
          const href = a.href || "";
          const title = (a.innerText || a.getAttribute("aria-label") || "").trim();
          if (title && href && !seen.has(href)) {
            seen.add(href);
            results.push({ title, href });
          }
        }
      }
      return results;
    }, GeminiSelectors.conversationLinks);

    const matched = items.filter((item) => {
      const t = item.title.toLowerCase();
      return t.includes(qLower) || qLower.split(" ").some((w) => w.length > 3 && t.includes(w));
    });

    return (matched.length > 0 ? matched : items.slice(0, 5)).map((m) => ({
      title: m.title,
      href: m.href,
      id: m.href.split("/app/")[1] || m.href,
    }));
  }

  async selectConversation(userId: string, identifierOrTitle: string): Promise<boolean> {
    const page = await this.browserController.getGeminiPage(userId, this.activeAccount.url);
    const target = identifierOrTitle.toLowerCase().trim();

    if (identifierOrTitle.startsWith("http") || /^[0-9a-f-]+$/i.test(identifierOrTitle)) {
      const url = identifierOrTitle.startsWith("http")
        ? identifierOrTitle
        : `https://gemini.google.com/u/${this.activeAccount.accountIndex}/app/${identifierOrTitle}`;
      await page.goto(url, { waitUntil: "domcontentloaded" });
      return true;
    }

    const clicked = await page.evaluate(
      ({ titleTarget, selectors }: { titleTarget: string; selectors: string[] }) => {
        for (const sel of selectors) {
          const els = Array.from(document.querySelectorAll(sel));
          for (const el of els) {
            const a = el as HTMLAnchorElement;
            const text = (a.innerText || a.getAttribute("aria-label") || "").toLowerCase().trim();
            if (text.includes(titleTarget) || titleTarget.includes(text)) {
              a.click();
              return true;
            }
          }
        }
        return false;
      },
      { titleTarget: target, selectors: GeminiSelectors.conversationLinks }
    );

    return Boolean(clicked);
  }

  async readConversation(
    userId: string,
    options?: { maxMessages?: number; summaryOnly?: boolean; range?: { start: number; count: number } }
  ): Promise<ReadConversationResult> {
    const page = await this.browserController.getGeminiPage(userId, this.activeAccount.url);

    const data = await page.evaluate(() => {
      const queryEls = Array.from(document.querySelectorAll("user-query, div.query-content"));
      const responseEls = Array.from(document.querySelectorAll("model-response, div.response-content, div.model-response-text"));
      const msgs: Array<{ role: string; text: string }> = [];

      const count = Math.max(queryEls.length, responseEls.length);
      for (let i = 0; i < count; i++) {
        if (queryEls[i]) {
          const t = (queryEls[i] as HTMLElement).innerText?.trim();
          if (t) msgs.push({ role: "user", text: t });
        }
        if (responseEls[i]) {
          const t = (responseEls[i] as HTMLElement).innerText?.trim();
          if (t) msgs.push({ role: "assistant", text: t });
        }
      }

      return {
        title: document.title.replace(/\s*-\s*Gemini$/i, "").trim(),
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
    const page = await this.browserController.getGeminiPage(userId, this.activeAccount.url);

    for (const sel of GeminiSelectors.composer) {
      try {
        const el = await page.waitForSelector(sel, { timeout: 1500 });
        if (el) {
          const ok = await page.evaluate(
            ({ text, selector }: { text: string; selector: string }) => {
              const node = document.querySelector(selector) as HTMLElement;
              if (node) {
                node.focus();
                const p = node.querySelector("p");
                if (p) {
                  p.textContent = text;
                } else {
                  node.innerText = text;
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

    throw new Error("UI_CALIBRATION_REQUIRED: No pude localizar el cuadro de texto de Gemini.");
  }

  async sendPrompt(userId: string): Promise<void> {
    const page = await this.browserController.getGeminiPage(userId, this.activeAccount.url);

    for (const sel of GeminiSelectors.sendButton) {
      try {
        const btn = await page.waitForSelector(sel, { timeout: 1500 });
        if (btn) {
          await page.click(sel);
          return;
        }
      } catch {}
    }

    // Fallback: presionar Enter en el composer
    for (const compSel of GeminiSelectors.composer) {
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

    throw new Error("UI_CALIBRATION_REQUIRED: No pude localizar el botón de enviar en Gemini.");
  }

  async injectFile(
    userId: string,
    filePath: string,
    options?: { mode?: "attachment" | "paste"; instruction?: string }
  ): Promise<{ modeUsed: "attachment" | "paste"; fileName: string }> {
    const page = await this.browserController.getGeminiPage(userId, this.activeAccount.url);
    const result = await FileInjector.inject(
      page,
      filePath,
      {
        fileInput: GeminiSelectors.fileInput,
        attachButton: GeminiSelectors.attachButton,
        composer: GeminiSelectors.composer,
      },
      options
    );
    return {
      modeUsed: result.modeUsed,
      fileName: result.fileName,
    };
  }

  async setOption(userId: string, key: string, value: unknown): Promise<boolean> {
    const page = await this.browserController.getGeminiPage(userId, this.activeAccount.url);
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
