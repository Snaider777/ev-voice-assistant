import { z } from "zod";
import type { EVTool } from "../types.js";
import type { BrowserAutomationService } from "./types.js";

export function createBrowserTools(browser: BrowserAutomationService, getActiveUserId: () => string | null): Record<string, EVTool> {
  const requireUser = () => {
    const uid = getActiveUserId();
    if (!uid) throw new Error("NO_ACTIVE_USER: ¿Quién eres? Di 'soy' y tu nombre.");
    return uid;
  };

  const openEdge: EVTool<Record<string, never>, { url: string }> = {
    name: "open_browser",
    description: "Abre Microsoft Edge con perfil aislado del usuario activo (LOW)",
    inputSchema: z.object({}),
    riskLevel: "LOW",
    async execute() {
      const uid = requireUser();
      await browser.openEdge(uid);
      const url = await browser.getCurrentUrl(uid).catch(() => "about:blank");
      return { success: true, tool: "open_browser", data: { url } };
    },
  };

  const openTab: EVTool<{ url?: string }, { url: string; title: string }> = {
    name: "open_tab",
    description: "Abre nueva pestaña (LOW)",
    inputSchema: z.object({ url: z.string().optional() }),
    riskLevel: "LOW",
    async execute(input) {
      const uid = requireUser();
      const info = await browser.openTab(uid, input.url);
      return { success: true, tool: "open_tab", data: info as { url: string; title: string } };
    },
  };

  const navigate: EVTool<{ url: string }, { url: string; title: string }> = {
    name: "navigate_to_url",
    description: "Navega a URL (LOW)",
    inputSchema: z.object({ url: z.string().url() }),
    riskLevel: "LOW",
    async execute(input) {
      const uid = requireUser();
      const info = await browser.navigate(uid, input.url);
      return { success: true, tool: "navigate_to_url", data: info as { url: string; title: string } };
    },
  };

  const search: EVTool<{ query: string }, { url: string; title: string }> = {
    name: "browser_search",
    description: "Busca en Google desde el browser (LOW)",
    inputSchema: z.object({ query: z.string().min(1) }),
    riskLevel: "LOW",
    async execute(input) {
      const uid = requireUser();
      const info = await browser.search(uid, input.query);
      return { success: true, tool: "browser_search", data: info as { url: string; title: string } };
    },
  };

  const getPageText: EVTool<Record<string, never>, { text: string; title: string; url: string }> = {
    name: "get_page_text",
    description: "Extrae texto de la página actual (READ_ONLY)",
    inputSchema: z.object({}),
    riskLevel: "READ_ONLY",
    async execute() {
      const uid = requireUser();
      const [text, title, url] = await Promise.all([browser.getPageText(uid), browser.getPageTitle(uid), browser.getCurrentUrl(uid)]);
      return { success: true, tool: "get_page_text", data: { text: text.slice(0, 4000), title, url } };
    },
  };

  const click: EVTool<{ selector: string }, { selector: string }> = {
    name: "click",
    description: "Click en selector (MEDIUM)",
    inputSchema: z.object({ selector: z.string().min(1) }),
    riskLevel: "MEDIUM",
    async execute(input) {
      const uid = requireUser();
      await browser.click(uid, input.selector);
      return { success: true, tool: "click", data: { selector: input.selector } };
    },
  };

  const fill: EVTool<{ selector: string; value: string }, { selector: string }> = {
    name: "fill",
    description: "Rellena campo (MEDIUM)",
    inputSchema: z.object({ selector: z.string().min(1), value: z.string() }),
    riskLevel: "MEDIUM",
    async execute(input) {
      const uid = requireUser();
      await browser.fill(uid, input.selector, input.value);
      return { success: true, tool: "fill", data: { selector: input.selector } };
    },
  };

  const screenshot: EVTool<Record<string, never>, { size: number }> = {
    name: "take_screenshot",
    description: "Captura pantalla (READ_ONLY)",
    inputSchema: z.object({}),
    riskLevel: "READ_ONLY",
    async execute() {
      const uid = requireUser();
      const data = await browser.takeScreenshot(uid);
      return { success: true, tool: "take_screenshot", data: { size: data.length } };
    },
  };

  const sendPrompt: EVTool<{ target?: string }, { target: string; sent: boolean }> = {
    name: "send_prompt",
    description: "Envía el prompt redactado en la IA activa (ChatGPT o Gemini)",
    inputSchema: z.object({ target: z.string().optional() }),
    riskLevel: "HIGH",
    async execute(input) {
      const uid = requireUser();
      const target = input.target || "gemini";
      if (target === "chatgpt") {
        const adapter = browser.getChatGPTAdapter?.();
        if (adapter) await adapter.sendPrompt(uid);
      } else {
        const adapter = browser.getGeminiAdapter?.();
        if (adapter) await adapter.sendPrompt(uid);
      }
      return { success: true, tool: "send_prompt", data: { target, sent: true } };
    },
  };

  return {
    open_browser: openEdge,
    open_tab: openTab,
    navigate_to_url: navigate,
    browser_search: search,
    get_page_text: getPageText,
    click,
    fill,
    take_screenshot: screenshot,
    send_prompt: sendPrompt,
  };
}
