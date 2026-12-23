import path from "node:path";
import { phraseOf } from "../text.js";

export interface FoundFile {
  name: string;
  fullPath: string;
  folder: string;
  ext: string;
}

export interface FileFollowUp {
  kind: "open" | "reveal" | "upload" | "options";
  file: FoundFile;
  target?: "chatgpt" | "gemini";
}

/** "Ábrelo" or "el segundo" only make sense for a while after a search. */
const TTL_MS = 3 * 60_000;
const ORDINALS: Record<string, number> = { primero: 0, primera: 0, "1": 0, segundo: 1, segunda: 1, "2": 1, tercero: 2, tercera: 2, "3": 2 };
const ORDINAL = "(primer[oa]|segund[oa]|tercer[oa]|[123])";
const OPEN = new RegExp(`^(?:si )?(?:abrelo|abrela|abrirlo|abre ese(?: archivo)?|abre (?:el|la) (?:archivo )?${ORDINAL}|(?:el|la) ${ORDINAL})(?: (?:con la aplicacion )?por defecto)?$`);
const REVEAL = new RegExp(`^(?:(?:muestra|ensena)(?:me)?(?:lo|la)|muestramelo|muestramela) (?:en )?(?:el )?explorador$|^(?:abre|muestra(?:me)?|ve a) (?:el ${ORDINAL} en el explorador|la carpeta (?:donde esta(?: guardado)?|de ese archivo|del archivo))$|^donde esta (?:ese archivo|guardado)$`);
const UPLOAD = /^(?:subelo|subela|adjuntalo|adjuntala|pegalo) (?:a|en) (chat ?gpt|gemini)$/;
const OPTIONS = /^(?:que opciones hay para abrirl[oa]|(?:con que|como) (?:lo |la )?puedo abrir(?:l[oa])?|que (?:aplicaciones|programas) (?:hay|puedo usar) para abrirl[oa])$/;

/** Position said by the user: "abre la segunda" → 1. Null when the sentence says more than that. */
export function chosenIndex(input: string): number | null {
  const m = new RegExp(`^(?:abre |abrir |quiero )?(?:el |la )?(?:numero )?${ORDINAL}(?: (?:conversacion|opcion))?$`).exec(phraseOf(input));
  return m ? ORDINALS[m[1]!]! : null;
}

/** Results of the last file search of each user. */
export class FoundFiles {
  private readonly users = new Map<string, { files: FoundFile[]; at: number }>();

  remember(userId: string, results: ReadonlyArray<{ name: string; fullPath: string }>): FoundFile[] {
    const files = results.map((r) => ({
      name: r.name,
      fullPath: r.fullPath,
      folder: path.basename(path.dirname(r.fullPath)),
      ext: path.extname(r.name).toLowerCase(),
    }));
    this.users.set(userId, { files, at: Date.now() });
    return files;
  }

  list(userId: string): FoundFile[] {
    const found = this.users.get(userId);
    if (!found || Date.now() - found.at > TTL_MS) return [];
    return found.files;
  }

  clear(userId: string): void {
    this.users.delete(userId);
  }

  /** What the user wants to do with a found file, or null when the sentence is about something else. */
  followUp(userId: string, input: string): FileFollowUp | null {
    const files = this.list(userId);
    if (files.length === 0) return null;
    const phrase = phraseOf(input);
    const pick = (m: RegExpExecArray): FoundFile | undefined => files[ORDINALS[m.slice(1).find((g) => g && g in ORDINALS) ?? ""] ?? 0];
    for (const [kind, re] of [["open", OPEN], ["reveal", REVEAL], ["options", OPTIONS]] as const) {
      const m = re.exec(phrase);
      const file = m && pick(m);
      if (file) return { kind, file };
    }
    const upload = UPLOAD.exec(phrase);
    return upload ? { kind: "upload", file: files[0]!, target: upload[1] === "gemini" ? "gemini" : "chatgpt" } : null;
  }
}

export function openOptions(file: FoundFile): string {
  return `Para el archivo "${file.name}", puedes abrirlo ${programsFor(file.ext)}. ¿Deseas que lo abra con la aplicación por defecto?`;
}

function programsFor(ext: string): string {
  if (ext === ".pdf") return "con tu visor de PDF predeterminado de Windows, o con tu navegador";
  if ([".docx", ".doc"].includes(ext)) return "con Microsoft Word o con tu procesador de textos predeterminado";
  if ([".xlsx", ".xls", ".csv"].includes(ext)) return "con Microsoft Excel o con tu visor de hojas de cálculo";
  if ([".pptx", ".ppt"].includes(ext)) return "con Microsoft PowerPoint o tu visor de presentaciones";
  if ([".txt", ".md", ".json", ".ts", ".js", ".py"].includes(ext)) return "con el Bloc de notas o con Visual Studio Code";
  if ([".png", ".jpg", ".jpeg", ".webp"].includes(ext)) return "con el visor de fotos de Windows o con tu navegador";
  return "con la aplicación predeterminada del sistema";
}

