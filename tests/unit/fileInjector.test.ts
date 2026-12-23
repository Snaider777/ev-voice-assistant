import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileInjector, type InjectorSelectors } from "../../src/tools/browser/ai/fileInjector.js";
import { Allowlist } from "../../src/security/allowlist.js";
import { FakeEl, fakePage } from "../helpers/fakePage.js";
import { ChatGPTAdapter } from "../../src/tools/browser/adapters/chatgpt.js";
import { GeminiAdapter } from "../../src/tools/browser/adapters/gemini.js";

/** AI page: a composer, and a file input that shows the attached file by name. */
function aiPage(opts: { composer?: boolean; input?: boolean; showsFile?: boolean; text?: string } = {}) {
  const composer = new FakeEl();
  let body = opts.text ?? "";
  const page = fakePage({
    find: (s) => (opts.composer !== false && s === "#prompt-textarea" ? [composer] : []),
    bodyText: () => body,
  });
  const setInputFiles = vi.fn(async (_s: string, file: string) => {
    if (opts.input === false) throw new Error("Timeout");
    if (opts.showsFile !== false) body += ` ${path.basename(file)}`;
  });
  return Object.assign(page, { setInputFiles, composer });
}

const SELECTORS: InjectorSelectors = { fileInput: ["input[type='file']"], attachButton: ["button.attach"], composer: ["#prompt-textarea"] };

describe("11.2 Inyección de Archivos a ChatGPT y Gemini", () => {
  let dir: string;
  let code: string;
  let pdf: string;
  let allowlist: Allowlist;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-inject-"));
    code = path.join(dir, "codigo.ts");
    pdf = path.join(dir, "documento.pdf");
    fs.writeFileSync(code, "export const x = 42;");
    fs.writeFileSync(pdf, "%PDF-1.4 mock binary");
    allowlist = new Allowlist({ allowedRoots: [dir] });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("adjunta archivo usando setInputFiles en modo attachment", async () => {
    const page = aiPage();
    const res = await FileInjector.inject(page, pdf, SELECTORS, { instruction: "Por favor analiza este documento", allowlist });
    expect(res).toMatchObject({ modeUsed: "attachment", fileName: "documento.pdf" });
    expect(page.setInputFiles.mock.calls[0]![1]).toBe(pdf);
    expect(page.composer.innerText).toBe("Por favor analiza este documento");
  });

  it("pega archivo formateado en el composer en modo paste", async () => {
    const page = aiPage();
    const res = await FileInjector.inject(page, code, SELECTORS, { mode: "paste", instruction: "Optimiza esta función", allowlist });
    expect(res).toMatchObject({ modeUsed: "paste", fileName: "codigo.ts" });
    expect(page.composer.innerText).toContain("Optimiza esta función");
    expect(page.composer.innerText).toContain("```ts\nexport const x = 42;");
  });

  it("hace fallback a paste si attachment falla y el archivo es de código/texto", async () => {
    const page = aiPage({ input: false });
    expect((await FileInjector.inject(page, code, SELECTORS, { allowlist })).modeUsed).toBe("paste");
    expect(page.composer.innerText).toContain("export const x = 42;");
    await expect(FileInjector.inject(page, pdf, SELECTORS, { allowlist })).rejects.toThrow(/ATTACHMENT_FAILED/);
  });

  it("uses the file chooser that the attach button opens", async () => {
    const setFiles = vi.fn();
    const page = Object.assign(aiPage({ input: false, text: "" }), { waitForEvent: vi.fn(async () => ({ setFiles })) });
    await expect(FileInjector.inject(page, pdf, SELECTORS, { allowlist, confirmMs: 1 })).rejects.toThrow(/ATTACHMENT_NOT_CONFIRMED/);
    expect(setFiles).toHaveBeenCalledWith(pdf);
  });

  it("does not claim an attachment that the page never shows, even if the name was already there", async () => {
    const page = aiPage({ showsFile: false, text: "antes hablamos de documento.pdf" });
    await expect(FileInjector.inject(page, pdf, SELECTORS, { allowlist, confirmMs: 1 })).rejects.toThrow(/ATTACHMENT_NOT_CONFIRMED/);
  });

  it("does not claim a paste when there is no text box", async () => {
    await expect(FileInjector.inject(aiPage({ composer: false }), code, SELECTORS, { mode: "paste", allowlist })).rejects.toThrow(/UI_CALIBRATION_REQUIRED/);
  });

  it("never touches the page with a protected, outside, relative or missing file", async () => {
    const page = aiPage();
    fs.writeFileSync(path.join(dir, ".env"), "KEY=1");
    const run = (file: string) => FileInjector.inject(page, file, SELECTORS, { allowlist });
    await expect(run(path.join(dir, ".env"))).rejects.toThrow(/PATH_NOT_ALLOWED/);
    await expect(run(path.join(os.tmpdir(), "otro.txt"))).rejects.toThrow(/PATH_NOT_ALLOWED/);
    await expect(run("package.json")).rejects.toThrow(/ARCHIVO_NO_EXISTE/);
    await expect(run(path.join(dir, "no-existe.xyz"))).rejects.toThrow(/ARCHIVO_NO_EXISTE/);
    expect(page.setInputFiles).not.toHaveBeenCalled();
    expect(page.evaluate).not.toHaveBeenCalled();
  });

  it("los adaptadores de ChatGPT y Gemini usan su allowlist", async () => {
    const chatPage = aiPage();
    const chat = new ChatGPTAdapter({ getChatGPTPage: async () => chatPage } as never, { allowlist });
    expect((await chat.injectFile("alex", code, { mode: "attachment" })).fileName).toBe("codigo.ts");
    const gemini = new GeminiAdapter({ getGeminiPage: async () => aiPage() } as never, [], { allowlist });
    expect((await gemini.injectFile("alex", pdf)).fileName).toBe("documento.pdf");

    // Without one, EV's standard allowlist applies: the temp folder is outside it
    const standard = new ChatGPTAdapter({ getChatGPTPage: async () => chatPage } as never);
    await expect(standard.injectFile("alex", code)).rejects.toThrow(/PATH_NOT_ALLOWED/);
  });
});
