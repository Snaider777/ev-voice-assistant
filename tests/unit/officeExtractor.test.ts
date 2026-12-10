import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { OfficeDocumentExtractor } from "../../src/tools/filesystem/officeExtractor.js";

describe("11.3 Extractor de Documentos Office (.docx / .xlsx)", () => {
  const testDir = path.resolve("./data/test_office");

  beforeEach(async () => {
    await fs.promises.mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    try {
      await fs.promises.rm(testDir, { recursive: true, force: true });
    } catch {}
  });

  it("crea copias versionadas sucesivas sin sobrescribir el original", async () => {
    const original = path.join(testDir, "presupuesto.xlsx");
    await fs.promises.writeFile(original, "test content");

    const v2 = await OfficeDocumentExtractor.createVersionedCopy(original);
    expect(path.basename(v2)).toBe("presupuesto_v2.xlsx");
    expect(fs.existsSync(v2)).toBe(true);

    const v3 = await OfficeDocumentExtractor.createVersionedCopy(original);
    expect(path.basename(v3)).toBe("presupuesto_v3.xlsx");
    expect(fs.existsSync(v3)).toBe(true);
  });

  it("extrae texto con fallback limpio para archivos de texto o formato plano", async () => {
    const docPath = path.join(testDir, "contrato.docx");
    await fs.promises.writeFile(docPath, "Primer párrafo del contrato\n\nSegundo párrafo con condiciones");

    const res = await OfficeDocumentExtractor.extractDocx(docPath);
    expect(res.fileName).toBe("contrato.docx");
    expect(res.paragraphs.length).toBeGreaterThanOrEqual(1);
    expect(res.fullText).toContain("Primer párrafo del contrato");
  });

  it("lanza error si el documento no existe", async () => {
    await expect(
      OfficeDocumentExtractor.extractDocx(path.join(testDir, "fantasma.docx"))
    ).rejects.toThrow("ARCHIVO_NO_EXISTE");
  });
});
