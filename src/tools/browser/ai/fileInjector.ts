import fs from "node:fs";
import path from "node:path";
import { Allowlist } from "../../../security/allowlist.js";
import { BrowserError } from "../errors.js";
import { waitUntil } from "../navigation.js";
import { writeComposer } from "./composer.js";

export interface FileInjectionOptions {
  mode?: "attachment" | "paste";
  instruction?: string;
  /** Files outside it are never read. Defaults to EV's standard allowlist. */
  allowlist?: Allowlist;
  /** How long to wait for the site to show the attached file. */
  confirmMs?: number;
}

export interface FileInjectionResult {
  modeUsed: "attachment" | "paste";
  fileName: string;
  filePath: string;
  size: number;
}

export interface InjectorSelectors {
  fileInput: string[];
  attachButton?: string[];
  composer: string[];
}

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".ts", ".js", ".json", ".py", ".html", ".css", ".sql", ".sh", ".ps1", ".csv", ".xml", ".yaml", ".yml",
]);
const IMAGE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;
const MAX_PASTE_CHARS = 100_000;
const SHORT = { timeout: 1500 };

/** Checks that EV may hand this file to a website, before anything is read or opened. */
export function resolveUploadFile(filePath: string, allowlist: Allowlist = new Allowlist()): string {
  // A bare name would point to EV's own folder, not to the user's file
  if (!path.isAbsolute(filePath)) throw new BrowserError("ARCHIVO_NO_EXISTE", `Necesito la ubicación completa de "${filePath}". Pídeme primero que lo busque.`);
  const resolved = path.resolve(filePath);
  if (!allowlist.isPathAllowed(resolved, "read")) {
    throw new BrowserError("PATH_NOT_ALLOWED", `No puedo subir "${path.basename(resolved)}": está en una ubicación protegida o fuera de las carpetas permitidas.`);
  }
  if (!fs.existsSync(resolved)) throw new BrowserError("ARCHIVO_NO_EXISTE", `No encontré el archivo "${path.basename(resolved)}".`);
  if (!fs.statSync(resolved).isFile()) throw new BrowserError("ARCHIVO_NO_EXISTE", `"${path.basename(resolved)}" es una carpeta; solo puedo subir archivos.`);
  return resolved;
}

export class FileInjector {
  /** Adjunta o pega un archivo en la página de ChatGPT o Gemini. No envía el mensaje. */
  static async inject(page: any, filePath: string, selectors: InjectorSelectors, options: FileInjectionOptions = {}): Promise<FileInjectionResult> {
    const resolvedPath = resolveUploadFile(filePath, options.allowlist);
    const { size } = await fs.promises.stat(resolvedPath);
    const fileName = path.basename(resolvedPath);
    const ext = path.extname(resolvedPath).toLowerCase();
    const result = { fileName, filePath: resolvedPath, size };

    if (options.mode !== "paste") {
      const before = await this.mentions(page, fileName);
      if (await this.attach(page, resolvedPath, selectors)) {
        const shown = await waitUntil(async () => (await this.mentions(page, fileName)) > before, options.confirmMs ?? 20_000, 400);
        if (!shown) {
          throw new BrowserError("ATTACHMENT_NOT_CONFIRMED", `Intenté adjuntar "${fileName}", pero la página no lo muestra. Revísalo antes de enviar.`);
        }
        if (options.instruction) await writeComposer(page, selectors.composer, options.instruction, "la página");
        return { modeUsed: "attachment", ...result };
      }
      if (!TEXT_EXTENSIONS.has(ext)) throw new BrowserError("ATTACHMENT_FAILED", `No pude adjuntar "${fileName}": no encontré cómo subir archivos en la página.`);
    }

    const content = await fs.promises.readFile(resolvedPath, "utf-8");
    if (content.length > MAX_PASTE_CHARS) throw new BrowserError("FILE_TOO_LARGE", `"${fileName}" es demasiado largo para pegarlo como texto.`);
    const block = `[Archivo adjunto: ${fileName}]\n\`\`\`${ext.replace(".", "") || "text"}\n${content}\n\`\`\``;
    await writeComposer(page, selectors.composer, options.instruction ? `${options.instruction}\n\n${block}` : block, "la página");
    return { modeUsed: "paste", ...result };
  }

  private static async attach(page: any, file: string, selectors: InjectorSelectors): Promise<boolean> {
    if (await this.setInput(page, file, selectors.fileInput)) return true;
    for (const button of selectors.attachButton ?? []) {
      // Waiting for the chooser also keeps Windows from opening its own file dialog
      const chooser: Promise<any> = page.waitForEvent ? page.waitForEvent("filechooser", SHORT).catch(() => null) : Promise.resolve(null);
      const clicked = page.click ? await page.click(button, SHORT).then(() => true, () => false) : false;
      const opened = await chooser;
      if (opened) {
        await opened.setFiles(file);
        return true;
      }
      if (clicked && (await this.setInput(page, file, selectors.fileInput))) return true;
    }
    return false;
  }

  private static async setInput(page: any, file: string, inputs: string[]): Promise<boolean> {
    if (!page.setInputFiles) return false;
    for (const input of inputs) {
      if (await page.setInputFiles(input, file, SHORT).then(() => true, () => false)) return true;
    }
    return false;
  }

  /** How many times the page shows the file: by name, or as a thumbnail when it is an image. */
  private static async mentions(page: any, fileName: string): Promise<number> {
    const count = await page.evaluate(
      ({ name, stem, image }: { name: string; stem: string; image: boolean }) => {
        const attrs = Array.from(document.querySelectorAll("[aria-label], [title], [alt]"));
        return (
          document.body.innerText.split(name).length - 1 +
          attrs.filter((el) => ["aria-label", "title", "alt"].some((a) => (el.getAttribute(a) || "").includes(stem))).length +
          (image ? document.querySelectorAll("img[src^='blob:']").length : 0)
        );
      },
      { name: fileName, stem: path.parse(fileName).name, image: IMAGE.test(fileName) },
    );
    return Number(count) || 0;
  }
}
