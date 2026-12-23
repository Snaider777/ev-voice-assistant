import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const mocked = { ...actual, spawn: spawnMock };
  return { ...mocked, default: mocked };
});

import { Allowlist } from "../../src/security/allowlist.js";
import { createFilesystemTools } from "../../src/tools/filesystem/tools.js";
import type { IndexSearcher, IndexedFile, WindowsIndexQuery } from "../../src/tools/filesystem/windowsIndex.js";

type SearchData = {
  query: string;
  source: "index" | "walk";
  parsed: { terms: string[]; extensions: string[]; folderAlias?: string };
  results: Array<{ name: string; fullPath: string; score: number; isDirectory: boolean; size?: number; modifiedAt?: string }>;
};

function fakeIndex(rows: IndexedFile[] | null) {
  const calls: WindowsIndexQuery[] = [];
  const index: IndexSearcher = {
    async search(q) {
      calls.push(q);
      return rows;
    },
  };
  return { index, calls };
}

describe("search_files_fuzzy — index first, walker fallback", () => {
  let home: string;
  const p = (...parts: string[]) => path.join(home, ...parts);

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ev-smart-"));
    fs.mkdirSync(p("Downloads"), { recursive: true });
    fs.mkdirSync(p("Documents", "repo", ".git"), { recursive: true });
    fs.mkdirSync(p("AppData", "Local"), { recursive: true });
    fs.writeFileSync(p("Downloads", "segundo parcial quimica .pdf"), "pdf");
    fs.writeFileSync(p("Downloads", "segundo parcial notas.docx"), "docx");
    fs.writeFileSync(p("Documents", "nomina_marzo.xlsx"), "xlsx");
    fs.writeFileSync(p("Documents", "repo", ".git", "config"), "[core]");
  });

  afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
  beforeEach(() => spawnMock.mockReset());

  const makeTools = (index: IndexSearcher | null) =>
    createFilesystemTools(new Allowlist({ allowedRoots: [home] }), { homeDir: home, projectRoot: home, platform: "win32", windowsIndex: index });
  const search = async (tools: ReturnType<typeof makeTools>, input: Record<string, unknown>) =>
    ((await tools.search_files_fuzzy!.execute(input as never)) as unknown as { data: SearchData }).data;

  it("uses the Windows index first and keeps the legacy result shape", async () => {
    const pdf = p("Downloads", "segundo parcial quimica .pdf");
    const { index, calls } = fakeIndex([
      { fullPath: pdf, name: "segundo parcial quimica .pdf", isDirectory: false, size: 3, modifiedAt: new Date("2026-11-01T00:00:00Z") },
    ]);
    const data = await search(makeTools(index), { query: "EV, busca el pdf del segundo parcial" });
    expect(data.source).toBe("index");
    expect(data.query).toBe("EV, busca el pdf del segundo parcial");
    expect(data.parsed.terms).toEqual(["segundo", "parcial"]);
    expect(data.results).toEqual([
      { name: "segundo parcial quimica .pdf", fullPath: pdf, score: expect.any(Number), isDirectory: false, size: 3, modifiedAt: "2026-11-01T00:00:00.000Z" },
    ]);
    expect(calls).toEqual([{ terms: ["segundo", "parcial"], extensions: [".pdf"], scope: home, maxResults: 50 }]);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("scopes the index to an alias folder mentioned in the query", async () => {
    const { index, calls } = fakeIndex([]);
    await search(makeTools(index), { query: "busca segundo parcial en mis descargas" });
    expect(calls[0]?.scope).toBe(p("Downloads"));
  });

  it("falls back to the walker when the index is unavailable (null) or empty", async () => {
    for (const rows of [null, []]) {
      const data = await search(makeTools(fakeIndex(rows).index), { query: "segundo parcial quimica" });
      expect(data.source).toBe("walk");
      expect(data.results[0]?.name).toBe("segundo parcial quimica .pdf");
    }
  });

  it("drops index rows outside the allowlist or in protected folders, then falls back", async () => {
    const { index } = fakeIndex([
      { fullPath: "C:\\Windows\\System32\\segundo parcial.pdf", name: "segundo parcial.pdf", isDirectory: false },
      { fullPath: p("AppData", "Local", "segundo parcial.pdf"), name: "segundo parcial.pdf", isDirectory: false },
    ]);
    const data = await search(makeTools(index), { query: "segundo parcial pdf" });
    expect(data.source).toBe("walk");
    expect(data.results.map((r) => r.fullPath)).toEqual([p("Downloads", "segundo parcial quimica .pdf")]);
  });

  it("filters by the spoken file type", async () => {
    const data = await search(makeTools(null), { query: "el word del segundo parcial" });
    expect(data.results.map((r) => r.name)).toEqual(["segundo parcial notas.docx"]);
  });

  it("stays backward compatible with {query, dir} clean queries", async () => {
    const data = await search(makeTools(null), { query: "nomina", dir: p("Documents") });
    expect(data.results[0]?.name).toBe("nomina_marzo.xlsx");
    expect(data.source).toBe("walk");
  });

  it("resolves folder aliases passed as dir", async () => {
    const data = await search(makeTools(null), { query: "segundo parcial", dir: "descargas" });
    expect(data.results.every((r) => r.fullPath.startsWith(p("Downloads")))).toBe(true);
    expect(data.results.length).toBe(2);
  });

  it("returns no results for filler-only queries", async () => {
    const { index, calls } = fakeIndex([]);
    const data = await search(makeTools(index), { query: "busca el archivo por favor" });
    expect(data.results).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe("filesystem mutation guards", () => {
  let home: string;
  const p = (...parts: string[]) => path.join(home, ...parts);

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ev-guard-"));
    fs.mkdirSync(p("Downloads"), { recursive: true });
    fs.mkdirSync(p("repo", ".git"), { recursive: true });
    fs.writeFileSync(p("repo", ".git", "config"), "[remote] url = https://x@github.com");
  });
  afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

  const tools = () => createFilesystemTools(new Allowlist({ allowedRoots: [home] }), { homeDir: home, projectRoot: home, platform: "win32" });

  it("delete_file refuses to delete a root or a personal folder", async () => {
    expect(await tools().delete_file!.execute({ path: p("Downloads") } as never)).toMatchObject({ success: false, error: { code: "RUTA_PROTEGIDA" } });
    expect(await tools().delete_file!.execute({ path: home } as never)).toMatchObject({ success: false, error: { code: "RUTA_PROTEGIDA" } });
    expect(fs.existsSync(p("Downloads"))).toBe(true);
  });

  it("copy_file and read_file refuse .git internals", async () => {
    expect(await tools().copy_file!.execute({ from: p("repo", ".git", "config"), to: p("Downloads", "c.txt") } as never)).toMatchObject({ success: false, error: { code: "PATH_NOT_ALLOWED" } });
    expect(await tools().read_file!.execute({ path: p("repo", ".git", "config") } as never)).toMatchObject({ success: false, error: { code: "PATH_NOT_ALLOWED" } });
    expect(await tools().create_file!.execute({ path: p("repo", ".git", "hooks", "pre-commit"), content: "x" } as never)).toMatchObject({ success: false, error: { code: "PATH_NOT_ALLOWED" } });
  });

  it("list_directory_guided accepts folder aliases", async () => {
    const res = (await tools().list_directory_guided!.execute({ dir: "descargas" } as never)) as unknown as { data: { dir: string } };
    expect(res.data.dir).toBe(p("Downloads"));
  });
});
