import { describe, it, expect, vi, beforeEach } from "vitest";
import { ChatGPTAdapter } from "../../src/tools/browser/adapters/chatgpt.js";
import { GeminiAdapter } from "../../src/tools/browser/adapters/gemini.js";
import type { BraveController } from "../../src/tools/browser/controllers/brave.js";
import type { BrowserPageLike } from "../../src/tools/browser/controllers/base.js";
import { FakeEl, fakePage } from "../helpers/fakePage.js";

const ID_URL = (i: number) => `https://chatgpt.com/c/00000000-0000-4000-8000-00000000000${i}`;

/** ChatGPT page with a composer, a send button and a history. */
function chatPage(opts: { links?: string[] } = {}) {
  const composer = new FakeEl();
  const turns: FakeEl[] = [];
  const sendButton = new FakeEl();
  sendButton.onClick = () => {
    turns.push(new FakeEl({}, composer.innerText));
    composer.innerText = "";
  };
  const links = (opts.links ?? []).map((t, i) => new FakeEl({ href: ID_URL(i) }, t));
  const page = fakePage({
    url: "https://chatgpt.com/",
    find: (s) =>
      s === "#prompt-textarea" ? [composer]
      : s === "button[data-testid='send-button']" ? [sendButton]
      : s === "[data-message-author-role='user']" ? turns
      : s === "a[href*='/c/']" ? links
      : [],
  });
  return Object.assign(page, { composer, turns, sendButton });
}

function adapterFor(page: unknown) {
  return new ChatGPTAdapter({ getChatGPTPage: async () => page } as never);
}

describe("WebAI Adapters (ChatGPT & Gemini)", () => {
  let mockPage: BrowserPageLike;
  let mockEdge: BraveController;

  beforeEach(() => {
    mockPage = {
      url: vi.fn().mockReturnValue("https://chatgpt.com"),
      title: vi.fn().mockResolvedValue("ChatGPT"),
      bringToFront: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      isClosed: vi.fn().mockReturnValue(false),
      goto: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn(),
      waitForSelector: vi.fn().mockResolvedValue({}),
      click: vi.fn().mockResolvedValue(undefined),
      fill: vi.fn().mockResolvedValue(undefined),
      locator: vi.fn(),
    };

    mockEdge = {
      browserName: "Brave",
      isOpen: vi.fn().mockReturnValue(true),
      launchOrConnect: vi.fn().mockResolvedValue(mockPage),
      getPage: vi.fn().mockResolvedValue(mockPage),
      findPage: vi.fn().mockResolvedValue(mockPage),
      getChatGPTPage: vi.fn().mockResolvedValue(mockPage),
      getGeminiPage: vi.fn().mockResolvedValue(mockPage),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as BraveController;
  });

  describe("ChatGPTAdapter", () => {
    it("opens ChatGPT via BraveController", async () => {
      const adapter = new ChatGPTAdapter(mockEdge);
      await adapter.open("alex");
      expect(mockEdge.getChatGPTPage).toHaveBeenCalledWith("alex");
    });

    it("creates a new chat", async () => {
      const adapter = new ChatGPTAdapter(mockEdge);
      await adapter.newChat("alex");
      expect(mockPage.click).toHaveBeenCalled();
    });

    it("writes prompt into composer and reads it back", async () => {
      const page = chatPage();
      await adapterFor(page).writePrompt("alex", "Escribe una función en TypeScript");
      expect(page.composer.innerText).toBe("Escribe una función en TypeScript");
    });

    it("says so when the page does not keep the text", async () => {
      const page = chatPage();
      page.fill.mockResolvedValue(undefined);
      await expect(adapterFor(page).writePrompt("alex", "hola")).rejects.toThrow(/UI_CALIBRATION_REQUIRED/);
    });

    it("sends prompt and waits for it to appear in the chat", async () => {
      const page = chatPage();
      const adapter = adapterFor(page);
      await adapter.writePrompt("alex", "hola");
      await adapter.sendPrompt("alex");
      expect(page.turns.map((t) => t.innerText)).toEqual(["hola"]);
    });

    it("does not claim a send with an empty box or when the text stays there", async () => {
      const page = chatPage();
      const adapter = adapterFor(page);
      await expect(adapter.sendPrompt("alex")).rejects.toThrow(/EMPTY_PROMPT/);
      expect(page.sendButton.clicks).toBe(0);

      vi.useFakeTimers();
      try {
        page.sendButton.onClick = null;
        page.composer.innerText = "hola";
        const failed = expect(adapter.sendPrompt("alex")).rejects.toThrow(/SEND_FAILED/);
        await vi.runAllTimersAsync();
        await failed;
        page.sendButton.onClick = () => void (page.composer.innerText = "");
        const doubtful = expect(adapter.sendPrompt("alex")).rejects.toThrow(/SEND_NOT_CONFIRMED/);
        await vi.runAllTimersAsync();
        await doubtful;
      } finally {
        vi.useRealTimers();
      }
    });

    it("search returns only real matches", async () => {
      const adapter = adapterFor(chatPage({ links: ["Receta de pan", "Declaración de impuestos"] }));
      expect((await adapter.searchConversations("alex", "impuestos")).map((c) => c.title)).toEqual(["Declaración de impuestos"]);
      expect(await adapter.searchConversations("alex", "vacaciones")).toEqual([]);
    });

    it("a short title is not taken as an id, and the page must end in that chat", async () => {
      const page = chatPage({ links: ["Cafe"] });
      expect(await adapterFor(page).selectConversation("alex", "Cafe")).toBe(true);
      expect(page.url()).toBe(ID_URL(0));
      expect(await adapterFor(page).selectConversation("alex", "Beca")).toBe(false);
      expect(page.goto).toHaveBeenCalledTimes(1);

      vi.useFakeTimers();
      page.goto.mockImplementation(async () => void page.setUrl("https://chatgpt.com/")); // deleted chat
      const gone = adapterFor(page).selectConversation("alex", "Cafe");
      await vi.runAllTimersAsync();
      vi.useRealTimers();
      expect(await gone).toBe(false);
    });

    it("reads each message once although the page nests them", async () => {
      const msg = new FakeEl({ "data-message-author-role": "assistant" }, "Hola");
      const article = new FakeEl({ "data-testid": "conversation-turn-1" }, "Hola", [msg]);
      const page = fakePage({ find: (s) => (s === "[data-message-author-role]" ? [msg] : s.startsWith("article") ? [article] : []) });
      const res = await adapterFor(page).readConversation("alex");
      expect(res.messages).toEqual([{ role: "assistant", text: "Hola" }]);
    });

    it("thinking: false when the control does not exist, true only when it changed", async () => {
      expect(await adapterFor(chatPage()).setOption("alex", "thinking", true)).toBe(false);
      const button = new FakeEl({ "aria-pressed": "false" });
      button.onClick = () => void (button.attrs["aria-pressed"] = "true");
      const page = fakePage({ find: (s) => (s === "button[data-testid='composer-think-button']" ? [button] : []) });
      expect(await adapterFor(page).setOption("alex", "thinking", true)).toBe(true);
      expect(button.clicks).toBe(1);
    });

    it("reads conversation turns and returns structured result", async () => {
      (mockPage.evaluate as any).mockResolvedValueOnce({
        title: "Proyecto POA",
        messages: [
          { role: "user", text: "¿Cómo resolver el problema del TreeGrid?" },
          { role: "assistant", text: "Para mantener el estado expandido en React..." },
        ],
      });

      const adapter = new ChatGPTAdapter(mockEdge);
      const res = await adapter.readConversation("alex", { maxMessages: 2, summaryOnly: true });

      expect(res.title).toBe("Proyecto POA");
      expect(res.totalMessages).toBe(2);
      expect(res.messages.length).toBe(2);
      expect(res.summary).toContain("Para mantener el estado expandido en React");
    });
  });

  describe("GeminiAdapter", () => {
    const twoAccounts = [
      { id: "a", label: "principal", accountIndex: 2, url: "https://gemini.google.com/u/2/app" },
      { id: "b", label: "segunda", accountIndex: 1, url: "https://gemini.google.com/u/1/app" },
    ];

    it("usa la cuenta configurada y cambia entre cuentas", () => {
      const adapter = new GeminiAdapter(mockEdge, twoAccounts);
      expect(adapter.getActiveAccount().accountIndex).toBe(2);
      adapter.setActiveAccount("segunda");
      expect(adapter.getActiveAccount().accountIndex).toBe(1);
      adapter.setActiveAccount("primera");
      expect(adapter.getActiveAccount().accountIndex).toBe(2);
    });

    it("con una sola cuenta configurada, 'segunda' sigue usando la principal", () => {
      const adapter = new GeminiAdapter(mockEdge, [twoAccounts[0]!]);
      adapter.setActiveAccount("segunda");
      expect(adapter.getActiveAccount().accountIndex).toBe(2);
    });

    it("abre Gemini con la URL de la cuenta activa y corrige una pestaña en otra cuenta", async () => {
      (mockPage.url as any).mockReturnValue("https://gemini.google.com/u/0/app");
      const adapter = new GeminiAdapter(mockEdge, twoAccounts);
      await adapter.open("alex");
      expect(mockEdge.getGeminiPage).toHaveBeenCalledWith("alex", "https://gemini.google.com/u/2/app");
      expect(mockPage.goto).toHaveBeenCalledWith("https://gemini.google.com/u/2/app", expect.anything());
    });

    it("verifyActiveAccount explica cuando Brave abre otra cuenta", async () => {
      (mockPage.url as any).mockReturnValue("https://gemini.google.com/u/0/app");
      const adapter = new GeminiAdapter(mockEdge, twoAccounts);
      const res = await adapter.verifyActiveAccount("alex");
      expect(res.matched).toBe(false);
      expect(res.message).toContain("/u/2/");
    });

    it("writes prompt in the rich text box", async () => {
      const box = new FakeEl();
      const page = fakePage({ find: (s) => (s === "rich-textarea div[contenteditable='true']" ? [box] : []) });
      const adapter = new GeminiAdapter({ getGeminiPage: async () => page } as never);
      await adapter.writePrompt("alex", "Explica la teoría de la relatividad");
      expect(box.innerText).toBe("Explica la teoría de la relatividad");
    });

    it("works without configured accounts and keeps each user's choice", async () => {
      expect(new GeminiAdapter(mockEdge, []).getActiveAccount("alex").accountIndex).toBe(0);
      const adapter = new GeminiAdapter(mockEdge, twoAccounts);
      await adapter.open("sam", { account: "segunda" });
      expect(adapter.getActiveAccount("sam").accountIndex).toBe(1);
      expect(adapter.getActiveAccount("alex").accountIndex).toBe(2);
    });

    it("reads conversation turns and returns messages", async () => {
      (mockPage.evaluate as any).mockResolvedValueOnce({
        title: "Charla con Gemini",
        messages: [
          { role: "user", text: "Hola" },
          { role: "assistant", text: "¡Hola! ¿Cómo te ayudo hoy?" },
        ],
      });

      const adapter = new GeminiAdapter(mockEdge);
      const res = await adapter.readConversation("alex");
      expect(res.totalMessages).toBe(2);
      expect(res.messages[1]!.text).toBe("¡Hola! ¿Cómo te ayudo hoy?");
    });
  });
});
