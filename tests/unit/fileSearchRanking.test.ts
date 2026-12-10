import { describe, it, expect } from "vitest";
import { rankCandidates, scoreFile, termCoverage, type RankableFile } from "../../src/tools/filesystem/ranking.js";
import { parseFileQuery } from "../../src/tools/filesystem/queryParser.js";

const NOW = Date.parse("2026-11-19T12:00:00Z");
const DAY = 86_400_000;

function file(name: string, opts: Partial<RankableFile> = {}): RankableFile {
  return { name, fullPath: `C:\\Users\\u\\Downloads\\${name}`, isDirectory: false, modifiedAt: new Date(NOW - 30 * DAY), ...opts };
}

describe("file search ranking", () => {
  it("orders by name match + coverage, prefers requested extension and files over folders", () => {
    const query = parseFileQuery("segundo parcial pdf");
    const candidates = [
      file("puntoparcial.sql"),
      file("Segundo parcial", { isDirectory: true }),
      file("parcial viernes.pdf"),
      file("SegundoParcial_Juan_Lopez.pdf"),
      file("segundo parcial quimica .pdf"),
    ];
    const ranked = rankCandidates(candidates, query, { now: NOW, limit: 10 });
    expect(ranked.map((r) => r.name)).toEqual([
      "segundo parcial quimica .pdf",
      "SegundoParcial_Juan_Lopez.pdf",
      "parcial viernes.pdf",
      "Segundo parcial",
      "puntoparcial.sql",
    ]);
  });

  it("prefers folders when the query asks for a 'carpeta'", () => {
    const query = parseFileQuery("la carpeta tareas");
    const ranked = rankCandidates([file("tareas.docx"), file("Tareas", { isDirectory: true })], query, { now: NOW });
    expect(ranked[0]?.name).toBe("Tareas");
  });

  it("uses recency as a tie-breaker bonus", () => {
    const query = parseFileQuery("reporte");
    const old = file("reporte.docx", { fullPath: "C:\\a\\reporte.docx", modifiedAt: new Date(NOW - 400 * DAY) });
    const recent = file("reporte.docx", { fullPath: "C:\\b\\reporte.docx", modifiedAt: new Date(NOW - 1 * DAY) });
    const ranked = rankCandidates([old, recent], query, { now: NOW });
    expect(ranked[0]?.fullPath).toBe("C:\\b\\reporte.docx");
    expect(ranked[0]!.score).toBeGreaterThan(ranked[1]!.score);
  });

  it("covers CamelCase/underscore names and tolerates small typos", () => {
    expect(termCoverage(["segundo", "parcial"], "SegundoParcial_Juan")).toBe(1);
    expect(termCoverage(["dokumento"], "documento final")).toBeGreaterThan(0.5);
    expect(termCoverage(["musica"], "documento fiscal")).toBe(0);
  });

  it("gives extension-only queries a neutral score that still favors matching types", () => {
    const query = parseFileQuery("los pdf");
    expect(scoreFile(file("a.pdf"), query, NOW)).toBeGreaterThan(scoreFile(file("a.docx"), query, NOW));
  });

  it("ranks accented names for accent-free spoken terms", () => {
    const query = parseFileQuery("introduccion a la etica");
    const ranked = rankCandidates([file("Clase 1.pdf"), file("Introducción a la ética (2).pdf")], query, { now: NOW, minScore: 0.35 });
    expect(ranked.map((r) => r.name)).toEqual(["Introducción a la ética (2).pdf"]);
  });

  it("applies minScore, limit and de-duplicates without mutating input", () => {
    const query = parseFileQuery("nomina");
    const input = [file("nomina_marzo.xlsx"), file("nomina_marzo.xlsx"), file("vacaciones.png"), file("nomina_abril.xlsx")];
    const snapshot = JSON.stringify(input);
    const ranked = rankCandidates(input, query, { now: NOW, minScore: 0.4, limit: 1 });
    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.name).toMatch(/^nomina_/);
    expect(JSON.stringify(input)).toBe(snapshot);
  });
});
