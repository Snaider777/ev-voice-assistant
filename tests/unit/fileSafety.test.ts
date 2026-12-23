import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

// Never open real windows, even if a check regresses.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const mocked = { ...actual, spawn: () => ({ on: () => {}, unref: () => {}, pid: 1 }) };
  return { ...mocked, default: mocked };
});

import { Allowlist } from "../../src/security/allowlist.js";
import { OfficeDocumentExtractor } from "../../src/tools/filesystem/officeExtractor.js";
import { createRecycleBin, RECYCLE_SCRIPT, WindowsRecycleBin, type RecycleBin } from "../../src/tools/filesystem/recycleBin.js";
import { FileSearchEngine } from "../../src/tools/filesystem/search.js";
import { createFilesystemTools } from "../../src/tools/filesystem/tools.js";
import type { PowerShellRunner } from "../../src/tools/filesystem/windowsIndex.js";
import type { ToolResult } from "../../src/tools/types.js";

const DAY = 86_400_000;

describe("file tools never lose or fake anything", () => {
  let home: string;
  let trashed: string[];
  let tools: ReturnType<typeof createFilesystemTools>;
  const p = (...parts: string[]) => path.join(home, ...parts);
  const write = (content: string, ...parts: string[]) => {
    fs.mkdirSync(path.dirname(p(...parts)), { recursive: true });
    fs.writeFileSync(p(...parts), content);
    return p(...parts);
  };
  const run = async (name: string, input: unknown) => (await tools[name]!.execute(input)) as ToolResult<any>;
  const code = async (name: string, input: unknown) => {
    const res = await run(name, input);
    return res.success ? "OK" : res.error.code;
  };
  const makeTools = (recycleBin: RecycleBin | null) =>
    createFilesystemTools(new Allowlist({ allowedRoots: [home], evRoot: p("EV") }), {
      homeDir: home,
      projectRoot: p("EV"),
      platform: "win32",
      recycleBin,
    });

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ev-safe-"));
    for (const dir of ["Downloads", "Documents", "Desktop", "EV"]) fs.mkdirSync(p(dir));
    trashed = [];
    tools = makeTools({
      trash: async (target) => {
        trashed.push(target);
        fs.unlinkSync(target);
        return { ok: true };
      },
    });
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it("create, copy and rename refuse to replace an existing file", async () => {
    const notes = write("importante", "Documents", "notas.txt");
    const other = write("otro", "Documents", "otro.txt");
    expect(await code("create_file", { path: "notas.txt", content: "" })).toBe("ARCHIVO_YA_EXISTE");
    expect(await code("copy_file", { from: other, to: notes })).toBe("ARCHIVO_YA_EXISTE");
    expect(await code("rename_file", { from: other, to: "notas.txt" })).toBe("ARCHIVO_YA_EXISTE");
    expect(fs.readFileSync(notes, "utf8")).toBe("importante");
    expect(fs.readFileSync(other, "utf8")).toBe("otro");
  });

  it("creates a bare name in Documentos and says where", async () => {
    expect(tools.create_file!.confirmation!({ path: "notas.txt" })).toBe('Voy a crear "notas.txt" en Documentos. ¿Lo creo?');
    const res = await run("create_file", { path: "notas.txt", content: "hola" });
    expect(res).toMatchObject({ success: true, data: { path: p("Documents", "notas.txt"), created: true } });
    expect(fs.readFileSync(p("Documents", "notas.txt"), "utf8")).toBe("hola");
    if (res.success) expect(tools.create_file!.describe!(res.data, { path: "notas.txt" })).toBe('Listo, creé "notas.txt" en Documentos.');
  });

  it("copies by name into a personal folder ('copia notas.txt a Documentos')", async () => {
    write("x", "Downloads", "notas.txt");
    const input = { from: "notas.txt", to: "Documentos" };
    expect(tools.copy_file!.confirmation!(input)).toBe('Voy a copiar "notas.txt" en Descargas a Documentos. ¿Lo copio?');
    expect(await run("copy_file", input)).toMatchObject({ success: true, data: { to: p("Documents", "notas.txt") } });
    expect(fs.existsSync(p("Downloads", "notas.txt"))).toBe(true);
    // An unknown folder is an error, not a file with that name.
    fs.unlinkSync(p("Documents", "notas.txt"));
    expect(await code("copy_file", { from: "notas.txt", to: "Tareas" })).toBe("CARPETA_NO_EXISTE");
  });

  it("renames next to the source, also when only the case changes", async () => {
    write("x", "Downloads", "a.txt");
    expect(await run("rename_file", { from: "a.txt", to: "b.txt" })).toMatchObject({ success: true, data: { to: p("Downloads", "b.txt") } });
    expect(await code("rename_file", { from: p("Downloads", "b.txt"), to: "B.txt" })).toBe("OK");
    expect(fs.readdirSync(p("Downloads"))).toEqual(["B.txt"]);
  });

  it("does not move personal folders, their parents or EV's folder", async () => {
    write("x", "OneDrive", "Documentos", "a.txt");
    for (const dir of ["Downloads", "OneDrive", "EV"]) {
      expect(await code("rename_file", { from: p(dir), to: p("nuevo") }), dir).toBe("RUTA_PROTEGIDA");
      expect(await code("delete_file", { path: p(dir) }), dir).toBe("RUTA_PROTEGIDA");
    }
    expect(trashed).toEqual([]);
  });

  it("deletes by exact name through the Recycle Bin and names the file first", async () => {
    const target = write("x", "Downloads", "notas.txt");
    expect(tools.delete_file!.confirmation!({ path: "notas.txt" })).toBe('Voy a enviar "notas.txt" en Descargas a la Papelera. ¿Lo borro?');
    expect(await run("delete_file", { path: "notas.txt" })).toMatchObject({ success: true, data: { path: target, recycled: true } });
    expect(trashed).toEqual([target]);
  });

  it("refuses folders, ambiguous names and similar names", async () => {
    write("x", "Documents", "proj", "v1.2", "notas", "a.txt");
    expect(await code("delete_file", { path: p("Documents", "proj", "v1.2") })).toBe("ES_CARPETA");
    write("1", "Downloads", "tarea.txt");
    write("2", "Documents", "tarea.txt");
    expect(await code("delete_file", { path: "tarea.txt" })).toBe("ARCHIVO_AMBIGUO");
    expect(await code("delete_file", { path: "tareas.txt" })).toBe("ARCHIVO_NO_EXISTE");
    expect(trashed).toEqual([]);
  });

  it("keeps the file when there is no Recycle Bin or it fails", async () => {
    const target = write("x", "Downloads", "notas.txt");
    tools = makeTools(null);
    expect(await code("delete_file", { path: target })).toBe("PAPELERA_NO_DISPONIBLE");
    tools = makeTools({ trash: async () => ({ ok: false, reason: "DISABLED" }) });
    expect(await code("delete_file", { path: target })).toBe("PAPELERA_DISABLED");
    expect(fs.existsSync(target)).toBe(true);
  });

  it("no tool reaches EV's private data", async () => {
    const db = write("privado", "EV", "data", "memory", "ev.db");
    const local = write("{}", "EV", "config", "local.json");
    const env = write("KEY=1", "EV", ".env");
    for (const file of [db, local, env, "data/memory/ev.db", "config/local.json", ".env"]) {
      for (const tool of ["open_file", "read_file", "delete_file", "reveal_in_explorer"]) {
        expect(await code(tool, { path: file }), `${tool} ${file}`).toBe("PATH_NOT_ALLOWED");
      }
      expect(await code("copy_file", { from: file, to: "Documentos" })).toBe("PATH_NOT_ALLOWED");
      expect(await code("rename_file", { from: file, to: p("Documents", "x.txt") })).toBe("PATH_NOT_ALLOWED");
    }
    expect(await code("create_file", { path: "data/memory/nuevo.json" })).toBe("PATH_NOT_ALLOWED");
    expect(fs.readFileSync(db, "utf8")).toBe("privado");
  });

  it("does nothing once the request was cancelled", async () => {
    const res = await tools.create_file!.execute({ path: "notas.txt" }, { userId: "sam", signal: AbortSignal.abort() });
    expect(res).toMatchObject({ success: false, error: { code: "CANCELADO" } });
    expect(fs.existsSync(p("Documents", "notas.txt"))).toBe(false);
  });

  it("counts every file of a big folder and names the newest", async () => {
    const old = new Date(Date.now() - 100 * DAY);
    for (let i = 0; i < 150; i++) fs.utimesSync(write("x", "Downloads", `a${String(i).padStart(3, "0")}.pdf`), old, old);
    write("x", "Downloads", "zz-nuevo.pdf");
    const res = await run("list_directory_guided", { dir: "descargas" });
    expect(res).toMatchObject({ success: true, data: { totalFiles: 151 } });
    if (!res.success) return;
    expect(res.data.recentFiles[0]).toBe("zz-nuevo.pdf");
    expect(res.data.speechSummary).toContain("151 documentos");
    const summary = await new FileSearchEngine().listDirectoryGuided(p("Downloads"), { maxItems: 10 });
    expect(summary.documents).toHaveLength(10);
    expect((await new FileSearchEngine().listDirectoryGuided(p("Documents"))).speechSummary).toBe("La carpeta Documents está vacía.");
  });

  it("lists a folder found by name and reports the real total", async () => {
    for (let i = 0; i < 60; i++) write("x", "Documents", "Tareas", `t${i}.txt`);
    expect(await run("list_directory_guided", { dir: "tareas" })).toMatchObject({ success: true, data: { totalFiles: 60 } });
    const res = await run("search_files", { dir: "tareas" });
    expect(res).toMatchObject({ success: true, data: { total: 60 } });
    if (res.success) expect(tools.search_files!.describe!(res.data, { dir: "tareas" })).toContain("60 elementos");
    expect(await code("search_files", { dir: "zzqq inexistente" })).toBe("CARPETA_NO_EXISTE");
  });

  it("searches by date, by topic and by words that look like a type", async () => {
    const old = new Date(Date.now() - 40 * DAY);
    fs.utimesSync(write("x", "Downloads", "viejo.pdf"), old, old);
    write("x", "Downloads", "nuevo.pdf");
    fs.utimesSync(write("x", "Documents", "Curso Java.pdf"), old, old);
    fs.utimesSync(write("x", "Documents", "codigo postal.txt"), old, old);
    fs.utimesSync(write("x", "Documents", "Cumpleaños Ana.avi"), old, old);
    const names = async (query: string) => (((await run("search_files_fuzzy", { query })) as any).data.results as Array<{ name: string }>).map((r) => r.name);
    expect((await names("busca el último pdf en descargas"))[0]).toBe("nuevo.pdf");
    expect(await names("busca el pdf que descargué hoy")).toEqual(["nuevo.pdf"]);
    expect(await names("lo último que descargué")).toContain("nuevo.pdf");
    expect((await names("busca mi curso de java"))[0]).toBe("Curso Java.pdf");
    expect((await names("código postal"))[0]).toBe("codigo postal.txt");
    expect((await names("busca el video del cumpleaños"))[0]).toBe("Cumpleaños Ana.avi");
  });

  it("reads text and Word files, and refuses binary ones", async () => {
    write("hola Alex", "Documents", "nota.txt");
    expect(await run("read_file", { path: "nota.txt" })).toMatchObject({ success: true, data: { content: "hola Alex", truncated: false } });
    fs.writeFileSync(p("Documents", "foto.jpg"), Buffer.from([1, 0, 2, 0]));
    expect(await code("read_file", { path: "foto.jpg" })).toBe("NO_ES_TEXTO");
    const xml = '<w:document><w:p w:id="1"/><w:p><w:r><w:t xml:space="preserve">Uno &amp; </w:t></w:r><w:r><w:t>dos</w:t></w:r></w:p></w:document>';
    fs.writeFileSync(p("Documents", "carta.docx"), zip({ "word/document.xml": xml }));
    expect(await run("read_file", { path: "carta.docx" })).toMatchObject({ success: true, data: { content: "Uno & dos" } });
    fs.writeFileSync(p("Documents", "roto.docx"), zip({ "otro.xml": "<a/>" }));
    expect(await code("read_file", { path: "roto.docx" })).toBe("DOCUMENTO_ILEGIBLE");
  });

  it("a crafted document cannot block EV", async () => {
    const many = (text: string, times: number) => text.repeat(times);
    const documents: Record<string, Record<string, string>> = {
      "parrafos.docx": { "word/document.xml": `<w:p><w:t>Uno</w:t></w:p>${many("<w:p>", 300_000)}` },
      "etiquetas.docx": { "word/document.xml": `<w:p><w:t>Uno</w:t></w:p>${many("<w:p ", 300_000)}` },
      "textos.docx": { "word/document.xml": `<w:p><w:t>Uno</w:t>${many("<w:t ", 300_000)}</w:p>` },
      "cadenas.xlsx": { "xl/workbook.xml": "<workbook/>", "xl/sharedStrings.xml": many("<si>", 300_000), "xl/worksheets/sheet1.xml": '<row><c r="A1"><v>Uno</v></c></row>' },
      "filas.xlsx": { "xl/worksheets/sheet1.xml": `<row><c r="A1"><v>Uno</v></c></row>${many("<row>", 300_000)}` },
      "celdas.xlsx": { "xl/worksheets/sheet1.xml": `<row><c r="A1"><v>Uno</v></c>${many("<c>", 300_000)}</row>` },
      "valores.xlsx": { "xl/worksheets/sheet1.xml": `<row><c r="A1"><v>Uno</v></c><c>${many("<v ", 300_000)}</c></row>` },
      // Each short row asks for 18 278 columns.
      "columnas.xlsx": { "xl/worksheets/sheet1.xml": `<row><c r="A1"><v>Uno</v></c></row>${many('<row><c r="ZZZ1"><v>x</v></c></row>', 50_000)}` },
    };
    for (const [name, files] of Object.entries(documents)) {
      fs.writeFileSync(p("Documents", name), zip(files));
      const start = performance.now();
      const res = await run("read_file", { path: name });
      expect(res, name).toMatchObject({ success: true });
      if (res.success) expect(res.data.content, name).toContain("Uno");
      expect(performance.now() - start, name).toBeLessThan(3000);
    }
  });

  it("a document with too much text or too many sheets does not freeze EV while it is read", async () => {
    const documents: Record<string, Buffer> = {
      "simbolos.docx": zip({ "word/document.xml": `<w:p><w:t>Uno</w:t></w:p><w:p><w:t>${"&#x1;".repeat(5_000_000)}</w:t></w:p>` }),
      "hojas.xlsx": zip(Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [`xl/worksheets/sheet${i + 1}.xml`, ""]))),
      "texto.docx": Buffer.from(`Uno ${"palabra ".repeat(5_000_000)}`),
    };
    for (const [name, content] of Object.entries(documents)) {
      fs.writeFileSync(p("Documents", name), content);
      let last = performance.now();
      let longest = 0;
      const timer = setInterval(() => {
        longest = Math.max(longest, performance.now() - last);
        last = performance.now();
      }, 5);
      const { truncated } = name.endsWith(".xlsx")
        ? await OfficeDocumentExtractor.extractXlsx(p("Documents", name))
        : await OfficeDocumentExtractor.extractDocx(p("Documents", name));
      longest = Math.max(longest, performance.now() - last);
      clearInterval(timer);
      expect(truncated, name).toBe(name.endsWith(".docx"));
      expect(longest, name).toBeLessThan(700);
    }
  });

  it("says when only part of a workbook was read", async () => {
    const rows = '<row><c r="ZZZ1"><v>x</v></c></row>'.repeat(200);
    fs.writeFileSync(p("Documents", "grande.xlsx"), zip({ "xl/worksheets/sheet1.xml": rows, "xl/worksheets/sheet2.xml": rows }));
    const { sheets, truncated, summary } = await OfficeDocumentExtractor.extractXlsx(p("Documents", "grande.xlsx"));
    expect(truncated).toBe(true);
    expect(sheets).toHaveLength(1);
    expect(summary).toContain(`${sheets[0]!.rows.length} filas leídas`);
  });

  it("keeps Excel values in their column", async () => {
    const file = p("Documents", "tabla.xlsx");
    fs.writeFileSync(
      file,
      zip({
        "xl/workbook.xml": "<workbook/>",
        "xl/sharedStrings.xml": "<sst><si><t>Mes</t></si><si><r><t>To</t></r><r><t>tal</t></r></si></sst>",
        "xl/worksheets/sheet1.xml":
          '<sheetData><row r="1"/><row r="2"><c r="A2" t="s"><v>0</v></c><c r="C2" t="s"><v>1</v></c></row>' +
          '<row r="3"><c r="A3" t="inlineStr"><is><t>Enero</t></is></c><c r="B3" s="1"/><c r="C3"><f>1+1</f><v>2</v></c></row></sheetData>',
      }),
    );
    const { sheets, truncated } = await OfficeDocumentExtractor.extractXlsx(file);
    expect(truncated).toBe(false);
    expect(sheets[0]!.rows).toEqual([["Mes", "", "Total"], ["Enero", "", "2"]]);
  });
});

/** Minimal ZIP like the ones Google Docs writes: sizes only in the central directory. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = zlib.deflateRawSync(Buffer.from(text));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(0x08, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), data);
    central.push(entry, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

describe("WindowsRecycleBin (injected runner)", () => {
  const answer = (stdout: string, extra: Partial<{ exitCode: number; timedOut: boolean }> = {}) => {
    const calls: Array<{ script: string; env: Readonly<Record<string, string>> }> = [];
    const runner: PowerShellRunner = async (script, env) => {
      calls.push({ script, env });
      return { stdout, exitCode: 0, timedOut: false, ...extra };
    };
    return { bin: new WindowsRecycleBin(runner), calls };
  };

  it("passes the path only through the environment", async () => {
    const target = "C:\\no-existe\\x'; Remove-Item C:\\ -Recurse; '.txt";
    const { bin, calls } = answer("OK");
    expect(await bin.trash(target)).toEqual({ ok: true });
    expect(calls).toEqual([{ script: RECYCLE_SCRIPT, env: { EV_RB_PATH: target, EV_RB_MODE: "delete" } }]);
  });

  it("only reports success when Windows says so and the file is gone", async () => {
    expect(await answer("OK").bin.trash(path.resolve("package.json"))).toEqual({ ok: false, reason: "FAILED" });
    expect(await answer("DISABLED").bin.trash("C:\\x")).toEqual({ ok: false, reason: "DISABLED" });
    expect(await answer("OK", { timedOut: true }).bin.trash("C:\\no-existe\\x")).toEqual({ ok: false, reason: "FAILED" });
    expect(await answer("OK", { exitCode: 1 }).bin.trash("C:\\no-existe\\x")).toEqual({ ok: false, reason: "FAILED" });
  });

  it("does not exist outside Windows", () => {
    expect(createRecycleBin("linux")).toBeNull();
  });
});
