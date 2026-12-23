import fs from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import zlib from "node:zlib";

export interface DocxExtractResult {
  filePath: string;
  fileName: string;
  paragraphs: string[];
  fullText: string;
  characterCount: number;
  /** True when the document was too big and only its beginning was read. */
  truncated: boolean;
}

export interface XlsxSheetData {
  sheetName: string;
  rows: string[][];
  markdownTable: string;
}

export interface XlsxExtractResult {
  filePath: string;
  fileName: string;
  sheets: XlsxSheetData[];
  /** True when the workbook was too big and only its first rows were read. */
  truncated: boolean;
  summary: string;
}

/** Most bytes unpacked from one document, so a crafted file cannot fill the memory. */
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
/** Most characters kept, one more for each paragraph, row or cell: a few bytes can ask for thousands of columns or repeat a long text. */
const MAX_CHARS = 500_000;
/** Time reading without letting the rest of EV work. */
const MAX_BUSY_MS = 10;

interface Zip {
  has(name: string): boolean;
  /** Text of one file; undefined when it is missing, damaged or too big. */
  read(name: string): string | undefined;
}

/**
 * Lector PKZip simple en memoria (OpenXML usa formato ZIP). Lee el directorio central, que
 * siempre trae los tamaños reales; las cabeceras locales pueden traer ceros (Google Docs, .NET).
 * Solo descomprime lo que se pide.
 */
function openZip(buffer: Buffer): Zip {
  const entries = new Map<string, { method: number; data: Buffer }>();
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));

  let offset = end >= 0 && end + 22 <= buffer.length ? buffer.readUInt32LE(end + 16) : buffer.length;
  while (offset + 46 <= buffer.length && buffer.readUInt32LE(offset) === 0x02014b50) {
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const next = offset + 46 + nameLen + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf-8", offset + 46, offset + 46 + nameLen);
    offset = next;

    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) continue;
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    if (method === 0 || method === 8) entries.set(name, { method, data: buffer.subarray(start, start + compressedSize) });
  }

  let budget = MAX_UNPACKED_BYTES;
  const read = (name: string): string | undefined => {
    const entry = entries.get(name);
    if (!entry || budget <= 0) return undefined;
    try {
      const bytes = entry.method === 8 ? zlib.inflateRawSync(entry.data, { maxOutputLength: budget }) : entry.data;
      budget -= bytes.length;
      return bytes.toString("utf-8");
    } catch {
      budget = 0; // Entrada corrupta o demasiado grande
      return undefined;
    }
  };
  return { has: (name) => entries.has(name), read };
}

let busySince = 0;
const isBusy = (): boolean => performance.now() - busySince > MAX_BUSY_MS;

/** Lets EV listen and speak while it reads a long document. */
async function pause(): Promise<void> {
  await nextTurn();
  busySince = performance.now();
}

/**
 * Every <tag> with its attributes and content, in one pass. A tag that is never closed ends the search: with an
 * expression such as <p>(.*?)</p>, each open tag is searched to the end of the text and a tiny file blocks EV.
 */
function* elements(xml: string, tag: string): Generator<{ attrs: string; body: string }> {
  const open = new RegExp(`<${tag}((?:\\s[^<>]*|/)?)>`, "g");
  const close = `</${tag}>`;
  for (let match = open.exec(xml); match; match = open.exec(xml)) {
    const attrs = match[1]!;
    if (attrs.endsWith("/")) {
      yield { attrs, body: "" };
      continue;
    }
    const end = xml.indexOf(close, open.lastIndex);
    if (end < 0) return;
    yield { attrs, body: xml.slice(open.lastIndex, end) };
    open.lastIndex = end + close.length;
  }
}

function decodeXml(text: string): string {
  // Decoding megabytes would block EV, and this is already more than what is kept.
  if (text.length > MAX_CHARS) return text.slice(0, MAX_CHARS + 1);
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(x?)([0-9a-f]{1,6});/gi, (match, hex: string, digits: string) => {
      const code = parseInt(digits, hex ? 16 : 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/&amp;/g, "&");
}

/** Text of every <t> inside an XML fragment. */
async function textRuns(xml: string, tag: string): Promise<string> {
  let text = "";
  for (const { body } of elements(xml, tag)) {
    if (isBusy()) await pause();
    text += decodeXml(body);
    if (text.length > MAX_CHARS) break;
  }
  return text;
}

/** "C7" → 2 */
function columnIndex(ref: string | undefined): number | undefined {
  const letters = /^[A-Z]{1,3}/.exec(ref ?? "")?.[0];
  return letters ? [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : undefined;
}

/** True for ZIP or old binary Office files, whose bytes are never readable text. */
function isBinaryContainer(buffer: Buffer): boolean {
  return buffer.length >= 4 && [0x04034b50, 0xe011cfd0].includes(buffer.readUInt32LE(0));
}

export class OfficeDocumentExtractor {
  /**
   * Extrae párrafos y texto de un archivo Word (.docx)
   */
  static async extractDocx(filePath: string): Promise<DocxExtractResult> {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`ARCHIVO_NO_EXISTE: No se encontró el archivo ${resolved}`);
    }

    const buffer = await fs.promises.readFile(resolved);
    const xml = openZip(buffer).read("word/document.xml");

    if (xml === undefined) {
      if (isBinaryContainer(buffer)) {
        throw new Error("DOCUMENTO_ILEGIBLE: Ese documento está dañado, protegido con contraseña o no es de Word.");
      }
      // Fallback: si no es zip o está cifrado, leer como texto plano con limpieza
      const raw = buffer.toString("utf-8", 0, MAX_CHARS);
      const clean = raw.replace(/[^\x20-\x7E\xA0-\xFF\n\r\t]/g, " ").trim();
      return {
        filePath: resolved,
        fileName: path.basename(resolved),
        paragraphs: clean ? clean.split("\n").filter(Boolean) : [],
        fullText: clean,
        characterCount: clean.length,
        truncated: buffer.length > MAX_CHARS,
      };
    }

    // Extraer cada párrafo <w:p>
    const paragraphs: string[] = [];
    let size = 0;
    for (const { body } of elements(xml, "w:p")) {
      if (isBusy()) await pause();
      const text = (await textRuns(body, "w:t")).trim();
      size += text.length + 1;
      if (size > MAX_CHARS) break;
      if (text) paragraphs.push(text);
    }

    const fullText = paragraphs.join("\n\n");
    return {
      filePath: resolved,
      fileName: path.basename(resolved),
      paragraphs,
      fullText,
      characterCount: fullText.length,
      truncated: size > MAX_CHARS,
    };
  }

  /**
   * Extrae tablas y celdas de un archivo Excel (.xlsx) y genera Markdown
   */
  static async extractXlsx(filePath: string): Promise<XlsxExtractResult> {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`ARCHIVO_NO_EXISTE: No se encontró el archivo ${resolved}`);
    }

    const buffer = await fs.promises.readFile(resolved);
    const zip = openZip(buffer);
    if (!zip.has("xl/workbook.xml") && !zip.has("xl/worksheets/sheet1.xml")) {
      throw new Error("DOCUMENTO_ILEGIBLE: Ese documento está dañado, protegido con contraseña o no es de Excel.");
    }

    // 1. Extraer Shared Strings (xl/sharedStrings.xml): one <si> per string; one with mixed formats has several <t>.
    const sharedStrings: string[] = [];
    for (const { body } of elements(zip.read("xl/sharedStrings.xml") ?? "", "si")) {
      if (isBusy()) await pause();
      sharedStrings.push(await textRuns(body, "t"));
    }

    // 2. Extraer hojas de cálculo (xl/worksheets/sheet*.xml)
    const sheets: XlsxSheetData[] = [];
    let truncated = false;
    let size = 0;

    for (let sheetIndex = 1; !truncated && zip.has(`xl/worksheets/sheet${sheetIndex}.xml`); sheetIndex++) {
      if (isBusy()) await pause();
      const sheetXml = zip.read(`xl/worksheets/sheet${sheetIndex}.xml`);
      if (sheetXml === undefined) {
        truncated = true;
        break;
      }
      const rows: string[][] = [];

      for (const row of elements(sheetXml, "row")) {
        if (isBusy()) await pause();
        const rowData: string[] = [];

        for (const { attrs, body } of elements(row.body, "c")) {
          if (isBusy()) await pause();
          const value = /<v(?:\s[^<>]*)?>([^<]*)<\/v>/.exec(body)?.[1] ?? "";
          let cellText = decodeXml(value);
          if (/\bt="s"/.test(attrs)) cellText = sharedStrings[parseInt(value, 10)] ?? "";
          else if (/\bt="inlineStr"/.test(attrs)) cellText = await textRuns(body, "t");
          // Empty cells are left out of the file: keep every value in its column.
          const column = columnIndex(/\br="([A-Z]+)\d+"/.exec(attrs)?.[1]) ?? rowData.length;
          while (rowData.length < column) rowData.push("");
          rowData[column] = cellText;
        }

        size += rowData.reduce((n, cell) => n + cell.length + 1, 1);
        if (size > MAX_CHARS) {
          truncated = true;
          break;
        }
        if (rowData.some(c => c.trim().length > 0)) {
          rows.push(rowData);
        }
      }

      // Convertir a Markdown Table
      let md = "";
      if (rows.length > 0) {
        const header = rows[0];
        md += `| ${header.join(" | ")} |\n`;
        md += `| ${header.map(() => "---").join(" | ")} |\n`;
        for (let i = 1; i < rows.length; i++) {
          md += `| ${rows[i].join(" | ")} |\n`;
        }
      }

      sheets.push({
        sheetName: `Hoja ${sheetIndex}`,
        rows,
        markdownTable: md,
      });
    }
    if (truncated && sheets.length === 0) throw new Error("DOCUMENTO_ILEGIBLE: Ese documento está dañado o es demasiado grande para leerlo.");

    const summary = `Excel con ${sheets.length} hoja(s) y ${sheets.reduce((acc, s) => acc + s.rows.length, 0)} filas ${truncated ? "leídas" : "en total"}.`;

    return {
      filePath: resolved,
      fileName: path.basename(resolved),
      sheets,
      truncated,
      summary,
    };
  }

  /**
   * Crea una copia versionada segura (ej: documento_v2.docx)
   */
  static async createVersionedCopy(filePath: string): Promise<string> {
    const resolved = path.resolve(filePath);
    const dir = path.dirname(resolved);
    const ext = path.extname(resolved);
    const base = path.basename(resolved, ext);

    let version = 2;
    let newPath = path.join(dir, `${base}_v${version}${ext}`);

    while (fs.existsSync(newPath)) {
      version++;
      newPath = path.join(dir, `${base}_v${version}${ext}`);
    }

    await fs.promises.copyFile(resolved, newPath);
    return newPath;
  }
}
