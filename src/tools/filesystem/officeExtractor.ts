import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export interface DocxExtractResult {
  filePath: string;
  fileName: string;
  paragraphs: string[];
  fullText: string;
  characterCount: number;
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
  summary: string;
}

/**
 * Extractor PKZip simple en memoria (OpenXML usa formato ZIP)
 */
function unzipEntries(buffer: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;

  while (offset + 30 < buffer.length) {
    // Firma de Local File Header: 0x04034b50 ("PK\x03\x04")
    const sig = buffer.readUInt32LE(offset);
    if (sig !== 0x04034b50) {
      break;
    }

    const compMethod = buffer.readUInt16LE(offset + 8);
    const compSize = buffer.readUInt32LE(offset + 18);
    const uncompSize = buffer.readUInt32LE(offset + 22);
    const nameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);

    const nameStart = offset + 30;
    const name = buffer.toString("utf-8", nameStart, nameStart + nameLen);

    const dataStart = nameStart + nameLen + extraLen;
    const dataEnd = dataStart + compSize;

    if (dataEnd > buffer.length) {
      break;
    }

    const compData = buffer.subarray(dataStart, dataEnd);
    let decompressed: Buffer;

    try {
      if (compMethod === 0) {
        decompressed = compData;
      } else if (compMethod === 8) {
        decompressed = zlib.inflateRawSync(compData);
      } else {
        decompressed = compData;
      }
      entries.set(name, decompressed);
    } catch {
      // Ignorar entrada corrupta
    }

    offset = dataEnd;
    // Si hay Data Descriptor (bit 3 de flag), podría haber 12-16 bytes extra
    const flags = buffer.readUInt16LE(offset - compSize - nameLen - extraLen - 24);
    if ((flags & 0x08) !== 0) {
      // Avanzar si el siguiente no coincide con cabecera
      while (offset + 4 <= buffer.length && buffer.readUInt32LE(offset) !== 0x04034b50 && buffer.readUInt32LE(offset) !== 0x02014b50) {
        offset++;
      }
    }
  }

  return entries;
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
    const entries = unzipEntries(buffer);
    const docXmlBuffer = entries.get("word/document.xml");

    if (!docXmlBuffer) {
      // Fallback: si no es zip o está cifrado, leer como texto plano con limpieza
      const raw = buffer.toString("utf-8");
      const clean = raw.replace(/[^\x20-\x7E\xA0-\xFF\n\r\t]/g, " ").trim();
      return {
        filePath: resolved,
        fileName: path.basename(resolved),
        paragraphs: clean ? clean.split("\n").filter(Boolean) : [],
        fullText: clean,
        characterCount: clean.length,
      };
    }

    const xml = docXmlBuffer.toString("utf-8");
    // Extraer cada párrafo <w:p>
    const pRegex = /<w:p\b[^>]*>(.*?)<\/w:p>/gs;
    const tRegex = /<w:t\b[^>]*>(.*?)<\/w:t>/gs;

    const paragraphs: string[] = [];
    let pMatch: RegExpExecArray | null;

    while ((pMatch = pRegex.exec(xml)) !== null) {
      const pContent = pMatch[1];
      let pText = "";
      let tMatch: RegExpExecArray | null;
      while ((tMatch = tRegex.exec(pContent)) !== null) {
        pText += tMatch[1];
      }
      if (pText.trim()) {
        paragraphs.push(pText.trim());
      }
    }

    const fullText = paragraphs.join("\n\n");
    return {
      filePath: resolved,
      fileName: path.basename(resolved),
      paragraphs,
      fullText,
      characterCount: fullText.length,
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
    const entries = unzipEntries(buffer);

    // 1. Extraer Shared Strings (xl/sharedStrings.xml)
    const sharedStrings: string[] = [];
    const ssBuffer = entries.get("xl/sharedStrings.xml");
    if (ssBuffer) {
      const ssXml = ssBuffer.toString("utf-8");
      const tRegex = /<t\b[^>]*>(.*?)<\/t>/gs;
      let m: RegExpExecArray | null;
      while ((m = tRegex.exec(ssXml)) !== null) {
        sharedStrings.push(m[1]);
      }
    }

    // 2. Extraer hojas de cálculo (xl/worksheets/sheet*.xml)
    const sheets: XlsxSheetData[] = [];
    let sheetIndex = 1;

    while (entries.has(`xl/worksheets/sheet${sheetIndex}.xml`)) {
      const sheetXml = entries.get(`xl/worksheets/sheet${sheetIndex}.xml`)!.toString("utf-8");
      const rows: string[][] = [];

      const rowRegex = /<row\b[^>]*>(.*?)<\/row>/gs;
      let rMatch: RegExpExecArray | null;

      while ((rMatch = rowRegex.exec(sheetXml)) !== null) {
        const rowContent = rMatch[1];
        const rowData: string[] = [];

        const cellRegex = /<c\b([^>]*)>(?:<v>(.*?)<\/v>)?<\/c>/gs;
        let cMatch: RegExpExecArray | null;

        while ((cMatch = cellRegex.exec(rowContent)) !== null) {
          const attrs = cMatch[1];
          const val = cMatch[2] ?? "";
          const isString = attrs.includes('t="s"');

          let cellText = val;
          if (isString) {
            const idx = parseInt(val, 10);
            if (!isNaN(idx) && idx < sharedStrings.length) {
              cellText = sharedStrings[idx];
            }
          }
          rowData.push(cellText);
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

      sheetIndex++;
    }

    const summary = `Excel con ${sheets.length} hoja(s) y ${sheets.reduce((acc, s) => acc + s.rows.length, 0)} filas en total.`;

    return {
      filePath: resolved,
      fileName: path.basename(resolved),
      sheets,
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
