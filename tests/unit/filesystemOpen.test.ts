import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Never launch real windows from tests: every child_process entry point is mocked.
const { spawnMock, execMock } = vi.hoisted(() => ({ spawnMock: vi.fn(), execMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const mocked = { ...actual, spawn: spawnMock, exec: execMock, execFile: execMock, execSync: execMock };
  return { ...mocked, default: mocked };
});

import { Allowlist } from "../../src/security/allowlist.js";
import { createFilesystemTools } from "../../src/tools/filesystem/tools.js";
import { assertSafeShellTarget, buildExplorerArgs } from "../../src/tools/filesystem/opener.js";

type AnyResult = { success: boolean; data: Record<string, unknown>; error?: { code: string; message: string } };

describe("filesystem open tools — spawn explorer.exe without a shell", () => {
  let home: string;
  let tools: ReturnType<typeof createFilesystemTools>;
  const fakeChild = { on: vi.fn(), unref: vi.fn(), pid: 1234 as number | undefined };

  const p = (...parts: string[]) => path.join(home, ...parts);
  const run = async (name: string, input: unknown) => (await tools[name]!.execute(input as never)) as unknown as AnyResult;

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ev-open-"));
    for (const dir of ["Downloads", "Documents/Tareas Fisica", "OneDrive/Imágenes", "Pictures", "AppData/Local"]) {
      fs.mkdirSync(p(...dir.split("/")), { recursive: true });
    }
    fs.writeFileSync(p("Downloads", "segundo parcial quimica .pdf"), "pdf");
    fs.writeFileSync(p("Downloads", "Ventas & Gastos $2026.xlsx"), "xlsx");
    fs.writeFileSync(p("Downloads", "instalar.bat"), "@echo off");
    fs.writeFileSync(p("AppData", "Local", "secreto.pdf"), "x");
  });

  afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

  beforeEach(() => {
    spawnMock.mockReset();
    execMock.mockReset();
    fakeChild.on.mockReset();
    fakeChild.unref.mockReset();
    spawnMock.mockReturnValue(fakeChild);
    tools = createFilesystemTools(new Allowlist({ allowedRoots: [home] }), { homeDir: home, projectRoot: home, platform: "win32" });
  });

  it("exposes the new tools with their risk levels", () => {
    expect(tools.open_file!.riskLevel).toBe("LOW");
    expect(tools.reveal_in_explorer!.riskLevel).toBe("LOW");
    expect(tools.open_user_folder!.riskLevel).toBe("LOW");
    expect(tools.search_files_fuzzy!.riskLevel).toBe("READ_ONLY");
  });

  it("open_file opens an exact path with explorer.exe, detached, no shell", async () => {
    const target = p("Downloads", "segundo parcial quimica .pdf");
    const res = await run("open_file", { path: target });
    expect(res.data).toEqual({ path: target, exists: true, opened: true, source: "path" });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith("explorer.exe", [`"${target}"`], {
      detached: true,
      stdio: "ignore",
      shell: false,
      windowsVerbatimArguments: true,
    });
    expect(fakeChild.unref).toHaveBeenCalled();
    expect(execMock).not.toHaveBeenCalled();
  });

  it("open_file resolves a spoken name through the search pipeline", async () => {
    const res = await run("open_file", { path: "el pdf segundo parcial quimica" });
    expect(res.data.path).toBe(p("Downloads", "segundo parcial quimica .pdf"));
    expect(res.data.source).toBe("walk");
    expect(spawnMock.mock.calls[0]![1]).toEqual([`"${p("Downloads", "segundo parcial quimica .pdf")}"`]);
  });

  it("open_file accepts '&' and '$' in file names because no shell is involved", async () => {
    const target = p("Downloads", "Ventas & Gastos $2026.xlsx");
    await run("open_file", { path: target });
    expect(spawnMock).toHaveBeenCalledWith("explorer.exe", [`"${target}"`], expect.objectContaining({ shell: false }));
  });

  it("open_file refuses executables and scripts", async () => {
    expect((await run("open_file", { path: p("Downloads", "instalar.bat") })).error?.code).toBe("EJECUTABLE_BLOQUEADO");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("open_file refuses scripts, macro files, disk images and unknown types", async () => {
    for (const name of ["respaldo.py", "tarea.sh", "notas.docm", "disco.iso", "macro.ahk"]) {
      fs.writeFileSync(p("Downloads", name), "x");
      expect((await run("open_file", { path: p("Downloads", name) })).error?.code, name).toBe("EJECUTABLE_BLOQUEADO");
    }
    fs.writeFileSync(p("Downloads", "algo.zzq"), "x");
    expect((await run("open_file", { path: p("Downloads", "algo.zzq") })).error?.code).toBe("TIPO_NO_PERMITIDO");
    // By voice: "abre el script de respaldo" finds respaldo.py but never runs it.
    expect((await run("open_file", { path: "script de respaldo" })).error?.code).toBe("EJECUTABLE_BLOQUEADO");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("reports a failure when the Explorer process does not start", async () => {
    spawnMock.mockReturnValue({ ...fakeChild, pid: undefined });
    const res = await run("open_file", { path: p("Downloads", "segundo parcial quimica .pdf") });
    expect(res).toMatchObject({ success: false, error: { code: "NO_SE_PUDO_ABRIR" } });
  });

  it("open_file refuses protected locations inside the root (AppData)", async () => {
    expect((await run("open_file", { path: p("AppData", "Local", "secreto.pdf") })).error?.code).toBe("PATH_NOT_ALLOWED");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("open_file reports a missing file without spawning", async () => {
    expect((await run("open_file", { path: "zzqq archivo inexistente" })).error?.code).toBe("ARCHIVO_NO_EXISTE");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("reveal_in_explorer selects the file with /select,\"path\"", async () => {
    const target = p("Downloads", "segundo parcial quimica .pdf");
    const res = await run("reveal_in_explorer", { path: target });
    expect(res.data).toEqual({ path: target, revealed: true, source: "path" });
    expect(spawnMock).toHaveBeenCalledWith("explorer.exe", [`/select,"${target}"`], expect.objectContaining({ shell: false }));
  });

  it("open_user_folder opens aliases (descargas) and prefers OneDrive-redirected folders (imágenes)", async () => {
    const downloads = await run("open_user_folder", { folder: "mis descargas" });
    expect(downloads.data).toEqual({ folder: "mis descargas", path: p("Downloads"), alias: "descargas", opened: true, source: "alias" });
    expect(spawnMock).toHaveBeenLastCalledWith("explorer.exe", [`"${p("Downloads")}"`], expect.objectContaining({ shell: false }));

    const pictures = await run("open_user_folder", { folder: "la carpeta de imágenes" });
    expect(pictures.data.path).toBe(p("OneDrive", "Imágenes"));
    expect(pictures.data.alias).toBe("imagenes");
  });

  it("open_user_folder finds a folder by name when it is not an alias", async () => {
    const res = await run("open_user_folder", { folder: "tareas de física" });
    expect(res.data.path).toBe(p("Documents", "Tareas Fisica"));
    expect(res.data.source).toBe("walk");
  });

  it("open_user_folder reports unknown folders", async () => {
    expect((await run("open_user_folder", { folder: "zzqq carpeta inexistente" })).error?.code).toBe("CARPETA_NO_EXISTE");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("uses xdg-open with argv (no shell) off Windows", async () => {
    const linuxTools = createFilesystemTools(new Allowlist({ allowedRoots: [home] }), { homeDir: home, projectRoot: home, platform: "linux" });
    const target = p("Downloads", "segundo parcial quimica .pdf");
    await linuxTools.open_file!.execute({ path: target } as never);
    expect(spawnMock).toHaveBeenCalledWith("xdg-open", [target], { detached: true, stdio: "ignore", shell: false });
  });
});

describe("explorer argv helpers", () => {
  it("quotes paths, strips trailing separators and builds /select,", () => {
    expect(buildExplorerArgs("C:\\Users\\u\\a,b c\\", "open")).toEqual(['"C:\\Users\\u\\a,b c"']);
    expect(buildExplorerArgs("C:\\", "open")).toEqual(['"C:\\."']);
    expect(buildExplorerArgs("C:\\x\\f.pdf", "reveal")).toEqual(['/select,"C:\\x\\f.pdf"']);
  });

  it("rejects relative paths, quotes and control characters", () => {
    expect(() => assertSafeShellTarget("relativo.pdf")).toThrow(/RUTA_INVALIDA/);
    expect(() => assertSafeShellTarget(path.resolve('a".pdf'))).toThrow(/RUTA_INVALIDA/);
    expect(() => assertSafeShellTarget(path.resolve("a\nb.pdf"))).toThrow(/RUTA_INVALIDA/);
  });
});
