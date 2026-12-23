import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Allowlist } from "../../src/security/allowlist.js";
import { MockBrowserService } from "../../src/tools/browser/mock.js";
import { createBrowserTools } from "../../src/tools/browser/tools.js";
import { BrowserTaskService, createBrowserTaskTools } from "../../src/tools/browser/tasks.js";
import { BrowserError } from "../../src/tools/browser/errors.js";
import { createLogger } from "../../src/logging/index.js";

const alex = { userId: "alex" };

describe("browser tools", () => {
  let dir: string;
  let browser: MockBrowserService;
  let tools: ReturnType<typeof createBrowserTools>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-btools-"));
    browser = new MockBrowserService(path.join(dir, "browser"));
    tools = createBrowserTools(browser, () => "sam", { allowlist: new Allowlist({ allowedRoots: [dir] }) });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("the owner is the one in the context, not the active session (§37)", async () => {
    const res = await tools["open_tab"]!.execute({ url: "github.com" }, alex);
    expect(res).toMatchObject({ success: true, data: { url: "https://github.com/" } });
    expect(browser.isOpen("sam")).toBe(false);
    expect(await tools["open_tab"]!.execute({})).toMatchObject({ success: false, error: { code: "NO_ACTIVE_USER" } });
  });

  it("every tool that acts can describe its result, and MEDIUM or higher asks first", () => {
    for (const t of Object.values(tools)) {
      expect(t.describe, t.name).toBeTypeOf("function");
      if (["MEDIUM", "HIGH", "CRITICAL"].includes(t.riskLevel)) expect(t.confirmation, t.name).toBeTypeOf("function");
    }
  });

  it("a page that does not load is an error with a natural message", async () => {
    vi.spyOn(browser, "navigate").mockRejectedValue(new BrowserError("NAVIGATION_FAILED", "No pude abrir x.example: la página no cargó."));
    expect(await tools["navigate_to_url"]!.execute({ url: "https://x.example" }, alex)).toMatchObject({
      success: false,
      error: { code: "NAVIGATION_FAILED", message: "No pude abrir x.example: la página no cargó." },
    });
    expect(await tools["navigate_to_url"]!.execute({ url: "file:///C:/x.txt" }, alex)).toMatchObject({ success: false, error: { code: "INVALID_URL" } });
  });

  it("an unknown technical error is not read aloud", async () => {
    vi.spyOn(browser, "search").mockRejectedValue(new Error("page.goto: Target closed\nCall log: ..."));
    const res = await tools["browser_search"]!.execute({ query: "x" }, alex);
    expect(res).toMatchObject({ success: false, error: { code: "BROWSER_ERROR", message: "No pude completar la acción en el navegador." } });
  });

  it("send_prompt fails when there is no adapter or the site did not send", async () => {
    const adapter = { writePrompt: vi.fn(async () => {}), sendPrompt: vi.fn(async () => {}) };
    vi.spyOn(browser, "getChatGPTAdapter").mockReturnValue(adapter);
    expect(await tools["send_prompt"]!.execute({ target: "chatgpt", text: "hola" }, alex)).toMatchObject({ success: true, data: { target: "chatgpt" } });
    expect(adapter.writePrompt).toHaveBeenCalledWith("alex", "hola");

    adapter.sendPrompt.mockRejectedValue(new BrowserError("SEND_FAILED", "ChatGPT no envió el mensaje."));
    expect((await tools["send_prompt"]!.execute({ target: "chatgpt" }, alex)).success).toBe(false);
    vi.spyOn(browser, "getGeminiAdapter").mockReturnValue(undefined);
    expect(await tools["send_prompt"]!.execute({}, alex)).toMatchObject({ success: false, error: { code: "NOT_SUPPORTED" } });
  });

  it("uploading a file is HIGH, names file and destination, and respects the allowlist", async () => {
    const tool = tools["upload_file_to_ai"]!;
    const file = path.join(dir, "informe.txt");
    fs.writeFileSync(file, "hola");
    fs.writeFileSync(path.join(dir, ".env"), "KEY=1");
    expect(tool.riskLevel).toBe("HIGH");
    expect(tool.confirmation!({ path: file, target: "chatgpt" })).toMatch(/informe\.txt.*ChatGPT/);

    const injectFile = vi.fn(async () => ({ modeUsed: "attachment", fileName: "informe.txt" }));
    vi.spyOn(browser, "getChatGPTAdapter").mockReturnValue({ injectFile });
    for (const [bad, code] of [[path.join(dir, ".env"), "PATH_NOT_ALLOWED"], ["C:\\Windows\\win.ini", "PATH_NOT_ALLOWED"], ["informe.txt", "ARCHIVO_NO_EXISTE"]] as const) {
      expect(await tool.execute({ path: bad, target: "chatgpt" }, alex)).toMatchObject({ success: false, error: { code } });
    }
    expect(injectFile).not.toHaveBeenCalled();
    const res = await tool.execute({ path: file, target: "chatgpt" }, alex);
    expect(res.success).toBe(true);
    expect(tool.describe!((res as { data: unknown }).data, {})).toContain("No he enviado el mensaje");
  });

  it("take_screenshot saves a real file in the user's folder", async () => {
    await browser.openEdge("alex");
    const res = (await tools["take_screenshot"]!.execute({}, alex)) as { success: true; data: { path: string; size: number } };
    expect(path.dirname(res.data.path)).toBe(path.join(dir, "screenshots", "alex"));
    expect(fs.statSync(res.data.path).size).toBe(res.data.size);
  });

  it("click accepts the visible text", async () => {
    const click = vi.spyOn(browser, "click");
    await tools["click"]!.execute({ text: 'Ver "más"' }, alex);
    expect(click.mock.calls[0]![1]).toContain('button:has-text("Ver \\"más\\"")');
    expect((await tools["click"]!.execute({}, alex)).success).toBe(false);
  });

  it("a cancelled call does nothing", async () => {
    expect(await tools["open_browser"]!.execute({}, { userId: "alex", signal: AbortSignal.abort() })).toMatchObject({ success: false, error: { code: "CANCELLED" } });
    expect(browser.isOpen("alex")).toBe(false);
  });

  it("open_tabs counts only the pages that loaded", async () => {
    const service = new BrowserTaskService({ browser, logger: createLogger({ debugEnabled: false }) });
    const open = browser.openTab.bind(browser);
    vi.spyOn(browser, "openTab").mockImplementation(async (u, url) => {
      if (url!.includes("mala")) throw new BrowserError("NAVIGATION_FAILED", "no cargó");
      return open(u, url);
    });
    const tool = createBrowserTaskTools(service)["open_tabs"]!;
    const res = await tool.execute({ urls: ["https://a.example", "https://mala.example"] }, alex);
    expect(res).toMatchObject({ success: true, data: { message: "Abrí una pestaña; una no cargó." } });
    expect(await tool.execute({ urls: ["https://mala.example"] }, alex)).toMatchObject({ success: false, error: { code: "NOTHING_OPENED" } });
    expect(await createBrowserTaskTools(service)["research_and_open"]!.execute({ topics: ["x"] }, alex)).toMatchObject({ success: false, error: { code: "RESEARCH_NOT_AVAILABLE" } });
  });
});
