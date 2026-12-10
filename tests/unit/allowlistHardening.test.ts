import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Allowlist } from "../../src/security/allowlist.js";

const isWindows = process.platform === "win32";

describe("Allowlist hardening (§28)", () => {
  let root: string;
  let outside: string;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ev-allow-root-"));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "ev-allow-out-"));
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to project root + USERPROFILE (not all of C:\\Users)", () => {
    vi.stubEnv("USERPROFILE", root);
    const al = new Allowlist();
    expect(al.getAllowedRoots()).toEqual([path.resolve("."), path.resolve(root)]);
    expect(al.isPathAllowed(path.join(root, "Downloads", "a.pdf"), "open")).toBe(true);
    expect(al.isPathAllowed(path.join(path.dirname(root), "otro-usuario", "a.pdf"), "open")).toBe(false);
    expect(al.getAllowedRoots().map((r) => r.toLowerCase())).not.toContain("c:\\users");
  });

  it.each([
    ["AppData", "Local", "Google", "x.pdf"],
    ["AppData", "Roaming", "notas.txt"],
    [".ssh", "id_rsa"],
    [".gnupg", "pubring.kbx"],
    [".aws", "config"],
    [".azure", "azureProfile.json"],
    ["Chrome", "User Data", "Default", "History"],
    ["Edge", "Default", "Login Data"],
    ["perfil", "Cookies"],
    ["perfil", "Local State"],
    ["proyecto", ".env"],
    ["proyecto", ".env.local"],
    ["ntuser.dat"],
    ["EV", "data", "browser", "alex", "Preferences"],
  ])("denies protected path %s/... for every operation", (...segments) => {
    const al = new Allowlist({ allowedRoots: [root] });
    const target = path.join(root, ...segments);
    for (const op of ["open", "read", "list", "copy", "delete", "write"] as const) {
      expect(al.isPathAllowed(target, op), `${op} ${target}`).toBe(false);
    }
    expect(al.isPathAllowed(target)).toBe(false);
    expect(() => al.assertPathAllowed(target, "open")).toThrow(/PATH_NOT_ALLOWED: .*ruta protegida/);
  });

  it("allows ordinary files and .env.example templates", () => {
    const al = new Allowlist({ allowedRoots: [root] });
    expect(al.isPathAllowed(path.join(root, "Documentos", "informe.pdf"), "open")).toBe(true);
    expect(al.isPathAllowed(path.join(root, "proyecto", ".env.example"), "read")).toBe(true);
    expect(al.isPathAllowed(path.join(root, "cookies-receta.pdf"), "open")).toBe(true);
  });

  it("protects .git for read/write/copy/delete but not for listing or legacy (git tools) calls", () => {
    const al = new Allowlist({ allowedRoots: [root] });
    const gitConfig = path.join(root, "repo", ".git", "config");
    for (const op of ["read", "write", "copy", "delete"] as const) expect(al.isPathAllowed(gitConfig, op)).toBe(false);
    expect(al.isPathAllowed(gitConfig, "list")).toBe(true);
    expect(al.isPathAllowed(path.join(root, "repo"))).toBe(true);
  });

  it("applies segment rules below the root, so an explicit root inside AppData still works", () => {
    // os.tmpdir() is normally %LOCALAPPDATA%\Temp on Windows.
    const al = new Allowlist({ allowedRoots: [root] });
    expect(al.isPathAllowed(path.join(root, "notas.txt"), "write")).toBe(true);
    const appDataIndex = root.toLowerCase().indexOf(`${path.sep}appdata${path.sep}`);
    if (appDataIndex > 0) {
      const profileRoot = new Allowlist({ allowedRoots: [root.slice(0, appDataIndex)] });
      expect(profileRoot.isPathAllowed(path.join(root, "notas.txt"), "read")).toBe(false);
    }
  });

  it("allows '&' and '$' in names for shell-free operations only", () => {
    const al = new Allowlist({ allowedRoots: [root] });
    const name = path.join(root, "Ventas & Gastos $2026.xlsx");
    expect(al.isPathAllowed(name, "open")).toBe(true);
    expect(al.isPathAllowed(name, "copy")).toBe(true);
    expect(al.isPathAllowed(name)).toBe(false); // legacy callers may still use a shell
    expect(al.isPathAllowed(path.join(root, "a;calc.pdf"), "open")).toBe(false);
    expect(al.isPathAllowed(path.join(root, "..", "x.pdf"), "open")).toBe(false);
    expect(al.isPathAllowed(`${root}${path.sep}..${path.sep}x.pdf`, "open")).toBe(false);
    expect(al.isPathAllowed(path.join(root, "bad\u0007name.pdf"), "open")).toBe(false);
  });

  it("keeps legacy error messages for outside-root paths", () => {
    const al = new Allowlist({ allowedRoots: [root] });
    expect(() => al.assertPathAllowed(path.join(outside, "x.txt"))).toThrow(/PATH_NOT_ALLOWED: .*fuera de raíces permitidas/);
    expect(al.checkPath(path.join(outside, "x.txt"), "open")).toEqual({ allowed: false, reason: "OUTSIDE_ROOTS" });
  });

  it.runIf(isWindows)("compares paths case-insensitively on Windows", () => {
    const al = new Allowlist({ allowedRoots: [root] });
    expect(al.isPathAllowed(path.join(root.toUpperCase(), "Informe.PDF"), "open")).toBe(true);
    expect(al.isPathAllowed(path.join(root, "APPDATA", "x.txt"), "open")).toBe(false);
    expect(al.isPathAllowed(path.join(root, ".SSH", "id_rsa"), "read")).toBe(false);
  });

  it.runIf(isWindows)("follows junctions: a link inside a root pointing outside is denied", () => {
    const al = new Allowlist({ allowedRoots: [root] });
    const link = path.join(root, "atajo");
    fs.writeFileSync(path.join(outside, "secreto.txt"), "x");
    fs.symlinkSync(outside, link, "junction");
    try {
      expect(al.isPathAllowed(path.join(link, "secreto.txt"), "read")).toBe(false);
    } finally {
      fs.unlinkSync(link); // removes the junction itself, never the target's contents
    }
  });
});
