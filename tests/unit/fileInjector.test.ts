import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { FileInjector } from "../../src/tools/browser/ai/fileInjector.js";
import { ChatGPTAdapter } from "../../src/tools/browser/adapters/chatgpt.js";
import { GeminiAdapter } from "../../src/tools/browser/adapters/gemini.js";

describe("11.2 Inyección de Archivos a ChatGPT y Gemini en Edge", () => {
  const testDir = path.resolve("./data/test_injector");
  const testFileTxt = path.join(testDir, "codigo.ts");
  const testFileDoc = path.join(testDir, "documento.pdf");

  beforeEach(async () => {
    await fs.promises.mkdir(testDir, { recursive: true });
    await fs.promises.writeFile(testFileTxt, "export const x = 42;");
    await fs.promises.writeFile(testFileDoc, "%PDF-1.4 mock binary");
  });

  afterEach(async () => {
    try {
      await fs.promises.rm(testDir, { recursive: true, force: true });
    } catch {}
  });

  it("adjunta archivo usando setInputFiles en modo attachment", async () => {
    let attachedPath: string | null = null;
    let composerText: string | null = null;

    const mockPage = {
      setInputFiles: vi.fn(async (_sel: string, fPath: string) => {
        attachedPath = fPath;
      }),
      fill: vi.fn(async (_sel: string, text: string) => {
        composerText = text;
      }),
      evaluate: vi.fn(),
    };

    const res = await FileInjector.inject(
      mockPage,
      testFileDoc,
      {
        fileInput: ["input[type='file']"],
        composer: ["#prompt-textarea"],
      },
      {
        mode: "attachment",
        instruction: "Por favor analiza este documento",
      }
    );

    expect(res.modeUsed).toBe("attachment");
    expect(res.fileName).toBe("documento.pdf");
    expect(attachedPath).toBe(testFileDoc);
    expect(composerText).toBe("Por favor analiza este documento");
  });

  it("pega archivo formateado en el composer en modo paste", async () => {
    let filledText: string | null = null;

    const mockPage = {
      fill: vi.fn(async (_sel: string, text: string) => {
        filledText = text;
      }),
      evaluate: vi.fn(),
    };

    const res = await FileInjector.inject(
      mockPage,
      testFileTxt,
      {
        fileInput: ["input[type='file']"],
        composer: ["#prompt-textarea"],
      },
      {
        mode: "paste",
        instruction: "Optimiza esta función",
      }
    );

    expect(res.modeUsed).toBe("paste");
    expect(res.fileName).toBe("codigo.ts");
    expect(filledText).toContain("Optimiza esta función");
    expect(filledText).toContain("```ts");
    expect(filledText).toContain("export const x = 42;");
  });

  it("hace fallback a paste si attachment falla y el archivo es de código/texto", async () => {
    let filledText: string | null = null;

    const mockPage = {
      setInputFiles: vi.fn(async () => {
        throw new Error("Element not interactable");
      }),
      fill: vi.fn(async (_sel: string, text: string) => {
        filledText = text;
      }),
      evaluate: vi.fn(),
    };

    const res = await FileInjector.inject(
      mockPage,
      testFileTxt,
      {
        fileInput: ["input[type='file']"],
        composer: ["#prompt-textarea"],
      },
      {
        mode: "attachment",
      }
    );

    expect(res.modeUsed).toBe("paste");
    expect(filledText).toContain("export const x = 42;");
  });

  it("lanza error si el archivo no existe en el sistema", async () => {
    const mockPage = {};
    await expect(
      FileInjector.inject(
        mockPage,
        "archivo_inexistente.xyz",
        { fileInput: [], composer: [] }
      )
    ).rejects.toThrow("ARCHIVO_NO_EXISTE");
  });

  it("se integra correctamente con ChatGPTAdapter", async () => {
    let fileSet = false;
    const mockEdge = {
      getChatGPTPage: vi.fn(async () => ({
        setInputFiles: vi.fn(async () => {
          fileSet = true;
        }),
        fill: vi.fn(),
      })),
    } as any;

    const adapter = new ChatGPTAdapter(mockEdge);
    const res = await adapter.injectFile("alex", testFileTxt, { mode: "attachment" });

    expect(res.fileName).toBe("codigo.ts");
    expect(fileSet).toBe(true);
  });

  it("se integra correctamente con GeminiAdapter", async () => {
    let fileSet = false;
    const mockEdge = {
      getGeminiPage: vi.fn(async () => ({
        setInputFiles: vi.fn(async () => {
          fileSet = true;
        }),
        fill: vi.fn(),
      })),
    } as any;

    const adapter = new GeminiAdapter(mockEdge);
    const res = await adapter.injectFile("alex", testFileDoc, { mode: "attachment" });

    expect(res.fileName).toBe("documento.pdf");
    expect(fileSet).toBe(true);
  });
});
