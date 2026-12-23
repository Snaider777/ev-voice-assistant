import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { normalizeString, levenshteinDistance, fuzzyScore } from "../../src/tools/filesystem/fuzzy.js";
import { FileSearchEngine } from "../../src/tools/filesystem/search.js";
import { createFilesystemTools } from "../../src/tools/filesystem/tools.js";
import { Allowlist } from "../../src/security/allowlist.js";

describe("11.1 Gestión Inteligente de Archivos y Búsqueda Difusa", () => {
  const testDir = path.resolve("./data/test_fs_intelligence");
  let allowlist: Allowlist;

  beforeEach(async () => {
    await fs.promises.mkdir(testDir, { recursive: true });
    allowlist = new Allowlist({
      allowedRoots: [testDir, path.resolve(".")],
    });
  });

  afterEach(async () => {
    try {
      await fs.promises.rm(testDir, { recursive: true, force: true });
    } catch {
      // Ignorar si ya fue eliminado
    }
  });

  describe("Algoritmo Levenshtein y Fuzzy Matching", () => {
    it("normaliza cadenas eliminando tildes y mayúsculas", () => {
      expect(normalizeString("Canción.MP3")).toBe("cancion.mp3");
      expect(normalizeString("  REPORTE_FINANCIERO.XLSX  ")).toBe("reporte_financiero.xlsx");
    });

    it("calcula la distancia de Levenshtein con precisión", () => {
      expect(levenshteinDistance("gato", "gato")).toBe(0);
      expect(levenshteinDistance("gato", "pato")).toBe(1);
      expect(levenshteinDistance("reporte", "reprote")).toBe(2);
    });

    it("asigna puntuaciones altas a coincidencias exactas y subcadenas", () => {
      expect(fuzzyScore("reporte", "reporte.xlsx")).toBeGreaterThanOrEqual(0.85);
      expect(fuzzyScore("ventas", "resumen_ventas_2026.docx")).toBeGreaterThanOrEqual(0.7);
      expect(fuzzyScore("musica", "documento_fiscal.pdf")).toBeLessThan(0.4);
    });

    it("tolera errores tipográficos moderados", () => {
      const score = fuzzyScore("dokumento", "documento.txt");
      expect(score).toBeGreaterThan(0.6);
    });
  });

  describe("FileSearchEngine y Explorador Guiado", () => {
    it("encuentra archivos por coincidencia difusa en subdirectorios", async () => {
      const subDir = path.join(testDir, "sub");
      await fs.promises.mkdir(subDir, { recursive: true });
      await fs.promises.writeFile(path.join(subDir, "reporte_anual_2026.docx"), "contenido");
      await fs.promises.writeFile(path.join(testDir, "notas_reunion.txt"), "notas");

      const engine = new FileSearchEngine(allowlist);
      const results = await engine.search("reporte", testDir);

      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results[0].name).toBe("reporte_anual_2026.docx");
      expect(results[0].score).toBeGreaterThan(0.7);
    });

    it("clasifica archivos y genera un resumen hablado natural", async () => {
      await fs.promises.writeFile(path.join(testDir, "balance.xlsx"), "data");
      await fs.promises.writeFile(path.join(testDir, "script.ts"), "code");
      await fs.promises.writeFile(path.join(testDir, "foto.png"), "image");

      const engine = new FileSearchEngine(allowlist);
      const summary = await engine.listDirectoryGuided(testDir);

      expect(summary.totalFiles).toBe(3);
      expect(summary.documents).toContain("balance.xlsx");
      expect(summary.code).toContain("script.ts");
      expect(summary.media).toContain("foto.png");
      expect(summary.speechSummary).toContain("documento");
      expect(summary.speechSummary).toContain("código");
    });
  });

  describe("Herramientas EV de Filesystem (Tools)", () => {
    it("copia archivos de forma segura respetando allowlist", async () => {
      const src = path.join(testDir, "origen.txt");
      const dest = path.join(testDir, "copia.txt");
      await fs.promises.writeFile(src, "test-copy");

      const tools = createFilesystemTools(allowlist);
      const res = await tools.copy_file.execute({ from: src, to: dest });

      expect(res.success).toBe(true);
      expect(fs.existsSync(dest)).toBe(true);
      expect(await fs.promises.readFile(dest, "utf-8")).toBe("test-copy");
    });

    it("elimina archivos de forma segura respetando allowlist", async () => {
      const target = path.join(testDir, "borrar.txt");
      await fs.promises.writeFile(target, "adios");

      // Fake Recycle Bin: tests never touch the real one.
      const recycleBin = { trash: async (p: string) => (await fs.promises.unlink(p), { ok: true as const }) };
      const tools = createFilesystemTools(allowlist, { recycleBin });
      expect(tools.delete_file.riskLevel).toBe("HIGH");

      const res = await tools.delete_file.execute({ path: target });
      expect(res.success).toBe(true);
      expect(fs.existsSync(target)).toBe(false);
    });

    it("bloquea operaciones fuera de allowlist o con path traversal", async () => {
      const tools = createFilesystemTools(allowlist);
      const denied = { success: false, error: { code: "PATH_NOT_ALLOWED" } };
      expect(await tools.delete_file.execute({ path: "../../../etc/passwd" })).toMatchObject(denied);
      expect(
        await tools.copy_file.execute({ from: "C:\\Windows\\System32\\cmd.exe", to: path.join(testDir, "evil.exe") })
      ).toMatchObject(denied);
    });

    it("ejecuta búsqueda difusa a través de la herramienta search_files_fuzzy", async () => {
      await fs.promises.writeFile(path.join(testDir, "nomina_marzo.xlsx"), "nomina");

      const tools = createFilesystemTools(allowlist);
      const res = await tools.search_files_fuzzy.execute({
        query: "nomina",
        dir: testDir,
      });

      expect(res.success).toBe(true);
      expect(res.data.results.length).toBeGreaterThanOrEqual(1);
      expect(res.data.results[0].name).toBe("nomina_marzo.xlsx");
    });
  });
});
