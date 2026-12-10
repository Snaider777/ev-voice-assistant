import { describe, it, expect, vi, beforeEach } from "vitest";
import { ChatGPTAdapter } from "../../src/tools/browser/adapters/chatgpt.js";
import { GeminiAdapter } from "../../src/tools/browser/adapters/gemini.js";
import type { BraveController } from "../../src/tools/browser/controllers/brave.js";
import type { BrowserPageLike } from "../../src/tools/browser/controllers/base.js";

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

    it("writes prompt into composer", async () => {
      const adapter = new ChatGPTAdapter(mockEdge);
      await adapter.writePrompt("alex", "Escribe una función en TypeScript");
      expect(mockPage.fill).toHaveBeenCalledWith(
        expect.any(String),
        "Escribe una función en TypeScript"
      );
    });

    it("sends prompt", async () => {
      const adapter = new ChatGPTAdapter(mockEdge);
      await adapter.sendPrompt("alex");
      expect(mockPage.click).toHaveBeenCalled();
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

    it("writes prompt and triggers input events", async () => {
      (mockPage.evaluate as any).mockResolvedValueOnce(true);
      const adapter = new GeminiAdapter(mockEdge);
      await adapter.writePrompt("alex", "Explica la teoría de la relatividad");
      expect(mockPage.evaluate).toHaveBeenCalled();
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
