import fs from "node:fs";
import path from "node:path";

export interface FileInjectionOptions {
  mode?: "attachment" | "paste";
  instruction?: string;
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

export class FileInjector {
  /**
   * Inyecta un archivo en la página activa de ChatGPT o Gemini
   */
  static async inject(
    page: any,
    filePath: string,
    selectors: InjectorSelectors,
    options: FileInjectionOptions = {}
  ): Promise<FileInjectionResult> {
    const resolvedPath = path.resolve(filePath);

    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`ARCHIVO_NO_EXISTE: No se encontró el archivo en ${resolvedPath}`);
    }

    const stats = await fs.promises.stat(resolvedPath);
    const fileName = path.basename(resolvedPath);
    const ext = path.extname(resolvedPath).toLowerCase();

    const isTextFile = [
      ".txt", ".md", ".ts", ".js", ".json", ".py", ".html",
      ".css", ".sql", ".sh", ".ps1", ".csv", ".xml", ".yaml", ".yml"
    ].includes(ext);

    let modeToUse = options.mode ?? "attachment";

    // Si el usuario especificó paste, o si el archivo es de texto plano y no hay soporte de subida
    if (modeToUse === "attachment") {
      let attached = false;

      // 1. Intentar encontrar y disparar el input de archivo
      for (const sel of selectors.fileInput) {
        try {
          if (page.setInputFiles) {
            await page.setInputFiles(sel, resolvedPath);
            attached = true;
            break;
          }
        } catch {
          // Intentar el siguiente selector
        }
      }

      // 2. Si no se pudo directo en el input, intentar activar el botón de adjuntar primero
      if (!attached && selectors.attachButton) {
        for (const btnSel of selectors.attachButton) {
          try {
            if (page.click) {
              await page.click(btnSel);
              await page.waitForTimeout?.(300);
            }
            for (const inputSel of selectors.fileInput) {
              try {
                if (page.setInputFiles) {
                  await page.setInputFiles(inputSel, resolvedPath);
                  attached = true;
                  break;
                }
              } catch {}
            }
            if (attached) break;
          } catch {}
        }
      }

      // Si se logró adjuntar y hay una instrucción complementaria, escribirla en el composer
      if (attached) {
        if (options.instruction) {
          await this.writeInstructionToComposer(page, selectors.composer, options.instruction);
        }
        return {
          modeUsed: "attachment",
          fileName,
          filePath: resolvedPath,
          size: stats.size,
        };
      }

      // Fallback a paste si es archivo de texto
      if (isTextFile) {
        modeToUse = "paste";
      } else {
        throw new Error(
          `ATTACHMENT_FAILED: No se pudo adjuntar el archivo ${fileName} en la interfaz web de IA.`
        );
      }
    }

    // Modo Pegado (Paste)
    const content = await fs.promises.readFile(resolvedPath, "utf-8");
    const lang = ext.replace(".", "") || "text";
    
    let formattedText = `[Archivo adjunto: ${fileName}]\n\`\`\`${lang}\n${content}\n\`\`\``;
    if (options.instruction) {
      formattedText = `${options.instruction}\n\n${formattedText}`;
    }

    await this.writeInstructionToComposer(page, selectors.composer, formattedText);

    return {
      modeUsed: "paste",
      fileName,
      filePath: resolvedPath,
      size: stats.size,
    };
  }

  private static async writeInstructionToComposer(
    page: any,
    composerSelectors: string[],
    text: string
  ): Promise<void> {
    for (const sel of composerSelectors) {
      try {
        if (page.fill) {
          await page.fill(sel, text);
          return;
        }
      } catch {}
    }

    // Fallback con evaluate
    if (page.evaluate) {
      await page.evaluate(
        ({ selectors, content }: { selectors: string[]; content: string }) => {
          for (const sel of selectors) {
            const el = document.querySelector(sel) as HTMLElement;
            if (el) {
              if ("value" in el) {
                (el as HTMLInputElement).value = content;
              } else {
                el.innerText = content;
              }
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              return true;
            }
          }
          return false;
        },
        { selectors: composerSelectors, content: text }
      );
    }
  }
}
