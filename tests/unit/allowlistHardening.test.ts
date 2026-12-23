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

  it.each([" ", "."])("a very long run of %j in a name does not freeze EV", (char) => {
    const al = new Allowlist({ allowedRoots: [root] });
    const start = performance.now();
    al.isPathAllowed(path.join(root, `a${char.repeat(80_000)}x`), "read");
    expect(performance.now() - start).toBeLessThan(500);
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

  it.runIf(isWindows)("follows junctions also for files that do not exist yet", () => {
    const al = new Allowlist({ allowedRoots: [root] });
    const link = path.join(root, "salida");
    const broken = path.join(root, "roto");
    fs.symlinkSync(outside, link, "junction");
    fs.symlinkSync(path.join(outside, "no-existe"), broken, "junction");
    try {
      expect(al.isPathAllowed(path.join(link, "sub", "evil.cmd"), "write")).toBe(false);
      expect(al.isPathAllowed(path.join(broken, "evil.cmd"), "write")).toBe(false);
      expect(al.isPathAllowed(path.join(root, "nueva", "sub", "notas.txt"), "write")).toBe(true);
    } finally {
      fs.unlinkSync(link);
      fs.unlinkSync(broken);
    }
  });

  it.runIf(isWindows)("sees through short 8.3 names, trailing dots and NTFS streams", () => {
    const al = new Allowlist({ allowedRoots: [root] });
    const appData = path.join(root, "AppData");
    fs.mkdirSync(appData, { recursive: true });
    fs.symlinkSync(appData, path.join(root, "APPDAT~1"), "junction"); // same effect as a short name, on any disk
    expect(al.isPathAllowed(path.join(root, "APPDAT~1", "nuevo.txt"), "write")).toBe(false);
    fs.unlinkSync(path.join(root, "APPDAT~1"));
    expect(al.isPathAllowed(path.join(root, ".ssh.", "id_rsa"), "read")).toBe(false);
    expect(al.isPathAllowed(path.join(root, "proyecto", ".env::$DATA"), "read")).toBe(false);
  });

  it("closes the dot files and folders of the home folder, but not those of a project", () => {
    vi.stubEnv("USERPROFILE", root);
    const al = new Allowlist();
    const denied = [[".codex", "auth.json"], [".gemini", "oauth_creds.json"], [".claude.json"], [".config", "gh", "hosts.yml"], [".gitconfig"], [".nueva-herramienta", "sesion"]];
    for (const parts of denied) {
      for (const op of ["open", "read", "list", "copy", "delete", "write"] as const) {
        expect(al.checkPath(path.join(root, ...parts), op), `${op} ${parts.join("/")}`).toMatchObject({ allowed: false, reason: "PROTECTED_PATH" });
      }
    }
    expect(al.isPathAllowed(path.join(root, "dev", "web", ".vscode", "settings.json"), "read")).toBe(true);
    expect(al.isPathAllowed(path.join(root, "dev", "web", ".github", "ci.yml"), "read")).toBe(true);
    // A folder chosen on purpose stays usable, like the one inside AppData above.
    const chosen = new Allowlist({ allowedRoots: [path.join(root, ".proyectos")] });
    expect(chosen.isPathAllowed(path.join(root, ".proyectos", "web", "index.html"), "read")).toBe(true);
  });

  it.runIf(isWindows)("accepts a root that does not exist yet below a link or a short name", () => {
    const link = path.join(outside, "enlace");
    fs.symlinkSync(root, link, "junction");
    try {
      const al = new Allowlist({ allowedRoots: [path.join(link, "nueva")] });
      expect(al.isPathAllowed(path.join(link, "nueva", "nota.txt"), "write")).toBe(true);
      expect(al.isPathAllowed(path.join(link, "otra", "nota.txt"), "write")).toBe(false);
    } finally {
      fs.unlinkSync(link);
    }
  });

  it("denies the sign-in files of other programs in any folder", () => {
    const al = new Allowlist({ allowedRoots: [root] });
    for (const name of ["auth.json", "oauth_creds.json", "_netrc", ".netrc"]) expect(al.isPathAllowed(path.join(root, "copia", name), "read"), name).toBe(false);
  });

  it.runIf(isWindows)("applies the blocked names to the real path behind a link or a short name", () => {
    const al = new Allowlist({ allowedRoots: [root] });
    const store = path.join(root, "password store");
    fs.mkdirSync(store);
    fs.writeFileSync(path.join(store, "nota.txt"), "x");
    // Same effect as the short name PASSWO~1, also on disks that do not create them.
    fs.symlinkSync(store, path.join(root, "cosas"), "junction");
    try {
      expect(al.checkPath(path.join(root, "cosas", "nota.txt"), "read")).toMatchObject({ allowed: false, reason: "BLOCKED_PATTERN" });
      expect(al.checkPath(path.join(root, "cosas", "nueva.txt"), "write")).toMatchObject({ allowed: false, reason: "BLOCKED_PATTERN" });
    } finally {
      fs.unlinkSync(path.join(root, "cosas"));
    }
  });

  it("closes EV's private stores to every user and operation", () => {
    const al = new Allowlist({ allowedRoots: [root], evRoot: path.join(root, "EV"), privatePaths: [path.join(root, "otra-memoria")] });
    const denied = [
      ["EV", "data", "memory", "ev.db"],
      ["EV", "data", "speaker", "alex.json"],
      ["EV", "data", "runtime", "ipc.json"],
      ["EV", "data", "notas.txt"],
      ["EV", "data"],
      ["EV", "config", "local.json"],
      ["EV", "config", "voice-corrections.local.json"],
      ["otra-memoria", "sam", "entries.json"],
    ];
    for (const parts of denied) {
      for (const op of ["open", "read", "list", "copy", "delete", "write"] as const) {
        expect(al.isPathAllowed(path.join(root, ...parts), op), `${op} ${parts.join("/")}`).toBe(false);
      }
    }
    expect(al.isPathAllowed(path.join(root, "EV", "config", "default.json"), "read")).toBe(true);
    expect(al.isPathAllowed(path.join(root, "otro", "data", "ventas.csv"), "read")).toBe(true);
  });

  it("protects the real EV folder by default", () => {
    vi.stubEnv("USERPROFILE", root);
    const al = new Allowlist();
    expect(al.isPathAllowed("data/memory/ev.db", "delete")).toBe(false);
    expect(al.isPathAllowed("config/local.json", "read")).toBe(false);
    // An explicit root inside data\ still cannot open the private stores.
    const inData = new Allowlist({ allowedRoots: [path.resolve("data")] });
    expect(inData.isPathAllowed("data/notas.txt", "write")).toBe(true);
    expect(inData.isPathAllowed("data/memory/ev.db", "read")).toBe(false);
  });

  it("takes a plain list as the allowed roots", () => {
    expect(new Allowlist([root]).getAllowedRoots()).toEqual([path.resolve(root)]);
  });
});
