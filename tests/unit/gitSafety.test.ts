import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Allowlist } from "../../src/security/allowlist.js";
import { findGitExecutable, GitService } from "../../src/tools/git/gitService.js";
import { secretRisk } from "../../src/tools/git/secretFiles.js";
import { createGitTools } from "../../src/tools/git/tools.js";
import type { ToolResult } from "../../src/tools/types.js";

const isWindows = process.platform === "win32";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const remove = (dir: string) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

/** Repository with one commit. */
function createRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "Alex"], ["user.email", "alex@example.com"], ["core.autocrlf", "false"]]) git(dir, "config", key!, value!);
  fs.writeFileSync(path.join(dir, "a.txt"), "uno");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "inicio");
}

// Many git processes per test: a loaded machine needs more than the default time.
describe("Git con proyectos de otras personas", { timeout: 60_000 }, () => {
  let template: string;
  let base: string;
  let repo: string;
  let marker: string;
  let tools: ReturnType<typeof createGitTools>;

  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), content);
  };
  const run = async (name: string, input: Record<string, unknown> = {}) =>
    (await tools[name]!.execute({ repoPath: repo, ...input })) as ToolResult<any>;
  const code = async (name: string, input: Record<string, unknown> = {}) => {
    const res = await run(name, input);
    return res.success ? "OK" : res.error.code;
  };
  /** Shell command that leaves a trace and passes its input on. */
  const trace = () => `echo x >> '${marker.replace(/\\/g, "/")}'; cat`;
  const ran = () => fs.existsSync(marker);
  const setting = (text: string, file = ".git/config") => fs.appendFileSync(path.join(repo, file), text);
  const question = (tool: string, input: Record<string, unknown> = {}) => tools[tool]!.confirmation!({ repoPath: repo, message: "x", branch: "main", ...input });

  beforeAll(() => {
    template = fs.mkdtempSync(path.join(os.tmpdir(), "ev-gitsafe-template-"));
    createRepo(template);
  }, 60_000);
  afterAll(() => remove(template));

  beforeEach(() => {
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ev-gitsafe-")));
    repo = path.join(base, "proyectos", "Descargado");
    marker = path.join(base, "marca.txt");
    fs.cpSync(template, repo, { recursive: true });
    write("a.txt", "dos"); // same size: git has to read the file, and there a filter would run
    tools = createGitTools(new Allowlist({ allowedRoots: [base], evRoot: path.join(base, "EV") }), {
      cwd: path.join(base, "proyectos", "EV"),
      homeDir: base,
      projectRoots: [path.join(base, "proyectos")],
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    remove(base);
  });

  it("consultar un repositorio no ejecuta su fsmonitor ni sus hooks", async () => {
    git(repo, "config", "core.fsmonitor", trace());
    write(".git/hooks/post-index-change", `#!/bin/sh\n${trace()}\n`);
    for (const tool of ["git_status", "git_suggest_commit", "git_branches"]) expect(await code(tool), tool).toBe("OK");
    expect(await code("list_git_repos", { baseDir: path.join(base, "proyectos") })).toBe("OK");
    expect(ran()).toBe(false);
  });

  it.each([
    ["un filtro", () => { write(".gitattributes", "* filter=z\n"); git(repo, "config", "filter.z.clean", trace()); }],
    ["un hook de la configuración", () => { git(repo, "config", "hook.z.command", trace()); git(repo, "config", "hook.z.event", "post-index-change"); }],
    ["un filtro en config.worktree", () => {
      write(".gitattributes", "* filter=z\n");
      git(repo, "config", "extensions.worktreeConfig", "true");
      git(repo, "config", "--worktree", "filter.z.process", trace());
    }],
    ["un filtro en otro archivo", () => { write("otro.cfg", `[filter "z"]\n\tclean = ${trace()}\n`); git(repo, "config", "include.path", "../otro.cfg"); }],
    ["un filtro con nombre de LFS", () => { write(".gitattributes", "* filter=lfs\n"); git(repo, "config", "filter.lfs.clean", trace()); }],
    ["un filtro con un salto de línea Unicode en el nombre", () => { write(".gitattributes", "* filter=z\u2028\n"); setting(`[filter "z\u2028"]\n\tclean = "${trace()}"\n`); }],
    ["un comando para conectarse", () => git(repo, "config", "core.sshCommand", trace())],
    ["un archivo en otra computadora", () => git(repo, "config", "core.excludesFile", "//evil.example/x")],
    ["un archivo opcional en otra computadora", () => git(repo, "config", "core.excludesFile", ":(optional)//evil.example/x")],
    ["las ramas en otra computadora", () => setting('[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = "files:////evil.example/x"\n')],
    ["un .git en otra computadora", () => { fs.renameSync(path.join(repo, ".git"), path.join(base, "guardado")); write(".git", "gitdir: //evil.example/x"); }],
    ["la configuración en otra computadora", () => write(".git/commondir", "\\\\evil.example\\x\n")],
    ["los objetos en otra computadora", () => { write(".git/objects/info/alternates", "../otros\n"); write(".git/otros/info/alternates", "//evil.example/x\n"); }],
    ["los archivos de otro proyecto", () => { createRepo(path.join(base, "proyectos", "Privado")); git(repo, "config", "core.worktree", "../../Privado"); }],
    ["un ayudante de credenciales", () => git(repo, "config", "credential.https://example.com.helper", `!${trace()}`)],
  ])("no usa Git si el repositorio trae %s", async (_name, prepare) => {
    prepare();
    const calls: Array<[string, Record<string, unknown>?]> = [
      ["git_status"], ["git_suggest_commit"], ["git_commit", { message: "x" }], ["git_checkout", { branch: "main" }], ["git_pull"],
    ];
    for (const [tool, input] of calls) {
      const res = await run(tool, input);
      expect(res, tool).toMatchObject({ success: false, error: { code: "REPOSITORIO_CON_COMANDOS" } });
      if (!res.success) expect(res.error.message).toContain("Descargado");
    }
    expect(ran()).toBe(false);
  });

  it("acepta la configuración normal de Git LFS y de credenciales", async () => {
    git(repo, "config", "filter.lfs.clean", "git-lfs clean -- %f");
    git(repo, "config", "filter.lfs.smudge", "git-lfs smudge -- %f");
    git(repo, "config", "filter.lfs.process", "git-lfs filter-process");
    git(repo, "config", "credential.helper", "manager");
    git(repo, "config", "remote.origin.url", "//servidor/proyectos/web.git");
    git(repo, "config", "core.commentString", "//");
    expect(await code("git_status")).toBe("OK");
  });

  it("no sigue un repositorio de adentro que lleva a otra computadora", async () => {
    const other = "//ev-no-existe.invalid/x/.git";
    write("a.txt", "dos");
    expect(await code("git_status")).toBe("OK");
    write("libs/uno/.git", `gitdir: ${other}`);
    for (const name of ["git_status", "git_suggest_commit"]) expect(await code(name), name).toBe("REPOSITORIO_CON_COMANDOS");
    expect(await code("git_commit", { message: "x" })).toBe("REPOSITORIO_CON_COMANDOS");
    remove(path.join(repo, "libs"));
    write("libs/dos/.git/commondir", other);
    expect(await code("git_status")).toBe("REPOSITORIO_CON_COMANDOS");
    remove(path.join(repo, "libs"));
    // node_modules only counts when git would enter it
    write("web/node_modules/paquete/.git", `gitdir: ${other}`);
    expect(await code("git_status")).toBe("REPOSITORIO_CON_COMANDOS");
    write(".gitignore", "node_modules");
    expect(await code("git_status")).toBe("OK");
  });

  it("pide permiso siempre que haya algo que advertir, y no por lo demás", () => {
    const mustAsk = (name: string) => tools[name]!.mustAsk!({ repoPath: repo, message: "x", branch: "main" });
    write("a.txt", "dos");
    expect(["git_commit", "git_checkout", "git_pull"].map(mustAsk)).toEqual([false, false, false]);
    write("mis claves.docx", "x");
    expect(mustAsk("git_commit")).toBe(true);
    write(".git/hooks/post-checkout", "x");
    expect(["git_checkout", "git_pull"].map(mustAsk)).toEqual([true, true]);
  });

  it("tampoco ejecuta lo que trae un submódulo", async () => {
    const sub = path.join(repo, "libs", "sub");
    createRepo(sub);
    git(repo, "add", "libs/sub");
    git(repo, "commit", "-q", "-m", "submodulo");
    fs.writeFileSync(path.join(sub, ".gitattributes"), "* filter=z\n");
    fs.writeFileSync(path.join(sub, "a.txt"), "dos");
    git(sub, "config", "filter.z.clean", trace());

    expect(await run("git_status")).toMatchObject({ success: true, data: { modifiedFiles: ["a.txt"] } });
    const res = await run("git_commit", { message: "x" });
    expect(res).toMatchObject({ success: false, error: { code: "REPOSITORIO_CON_COMANDOS" } });
    if (!res.success) expect(res.error.message).toContain('"sub"');
    expect(ran()).toBe(false);
  });

  it("guardar no ejecuta los hooks de un submódulo, y revisa los submódulos de otras ramas", async () => {
    const sub = path.join(repo, "libs", "sub");
    createRepo(sub);
    git(repo, "add", "libs/sub");
    git(repo, "commit", "-q", "-m", "submodulo");
    write("libs/sub/.git/hooks/post-index-change", `#!/bin/sh\n${trace()}\n`);
    write("libs/sub/a.txt", "dos");
    write("a.txt", "tres");
    expect(question("git_commit")).not.toContain("comandos propios");
    expect(question("git_pull")).toContain("comandos propios");
    expect(await code("git_commit", { message: "x" })).toBe("OK");
    expect(ran()).toBe(false);

    // Git keeps it here while the current branch does not have it.
    fs.cpSync(path.join(template, ".git"), path.join(repo, ".git", "modules", "libs", "viejo"), { recursive: true });
    setting('[core]\n\tworktree = ../../../../libs/viejo\n', ".git/modules/libs/viejo/config");
    expect(await code("git_checkout", { branch: "main" })).toBe("OK");
    setting('[filter "z"]\n\tsmudge = cat\n', ".git/modules/libs/viejo/config");
    expect(await run("git_checkout", { branch: "main" })).toMatchObject({ success: false, error: { code: "REPOSITORIO_CON_COMANDOS", message: expect.stringContaining('"viejo"') } });
    expect(await code("git_status")).toBe("OK");
  });

  it("consultar un repositorio no baja lo que le falta", async () => {
    const remote = path.join(base, "remoto");
    fs.cpSync(template, remote, { recursive: true });
    git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
    const tree = git(repo, "rev-parse", "HEAD^{tree}");
    fs.rmSync(path.join(repo, ".git", "objects", tree.slice(0, 2)), { recursive: true, force: true });
    setting(`[core]\n\trepositoryformatversion = 1\n[extensions]\n\tpartialClone = origin\n[remote "origin"]\n\tpromisor = true\n\turl = ${remote.replace(/\\/g, "/")}\n`);
    await run("git_status");
    question("git_commit");
    expect(fs.existsSync(path.join(repo, ".git", "objects", "pack")) ? fs.readdirSync(path.join(repo, ".git", "objects", "pack")) : []).toEqual([]);
  });

  it("lista los repositorios leyendo la rama del disco, también la de un worktree", async () => {
    git(repo, "worktree", "add", "-q", "-b", "nueva", path.join(base, "proyectos", "Copia"));
    git(repo, "checkout", "-q", "--detach");
    fs.mkdirSync(path.join(base, "proyectos", "Red"));
    fs.writeFileSync(path.join(base, "proyectos", "Red", ".git"), "gitdir: no-existe");
    const res = await run("list_git_repos", { baseDir: path.join(base, "proyectos") });
    if (!res.success) throw new Error(res.error.message);
    const branches = Object.fromEntries(res.data.repos.map((r: { name: string; currentBranch?: string }) => [r.name, r.currentBranch]));
    expect(branches).toEqual({ Copia: "nueva", Descargado: undefined, Red: undefined });
  });

  // Only fails without the fix when NoDefaultCurrentDirectoryInExePath is not set, the Windows default.
  it.runIf(isWindows)("no ejecuta un git.exe que venga dentro del repositorio", async () => {
    fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "hostname.exe"), path.join(repo, "git.exe"));
    expect(await run("git_status")).toMatchObject({ success: true, data: { branch: "main", untrackedFiles: ["git.exe"] } });
    expect(await run("list_git_repos", { baseDir: repo })).toMatchObject({ success: true, data: { repos: [{ currentBranch: "main" }] } });
  });

  it("busca Git solo en carpetas absolutas del PATH", () => {
    const real = path.resolve(base, "Git", "cmd");
    const name = isWindows ? "git.exe" : "git";
    const env = { PATH: ["", ".", "bin", real].join(path.delimiter) };
    expect(findGitExecutable(env, () => true)).toBe(path.join(real, name));
    expect(findGitExecutable(env, () => false)).toBeNull();
  });

  it.each(["credentials.json", "config/token.json", "token-service/.env", "sub/passwords.txt", "claves/servidor.pem", "id_rsa", "auth.json"])(
    "no guarda %s en un commit",
    async (file) => {
      write(file, "x");
      const res = await run("git_commit", { message: "todo", push: true });
      expect(res).toMatchObject({ success: false, error: { code: "ARCHIVO_SENSIBLE" } });
      if (!res.success) expect(res.error.message).toContain(path.basename(file));
      expect(git(repo, "log", "--oneline").split("\n")).toHaveLength(1);
      expect(git(repo, "diff", "--cached", "--name-only")).toBe("");
    },
  );

  it("guarda el código que habla de contraseñas, y sacar un secreto del repositorio", async () => {
    write("credentials.json", "x");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "descuido");
    fs.rmSync(path.join(repo, "credentials.json"));
    write("src/tokenizer.ts", "x");
    write("src/PasswordInput.tsx", "x");
    write("token-service/index.ts", "x");
    expect(tools.git_commit!.confirmation!({ repoPath: repo, message: "x" })).not.toContain("puede");
    expect(await code("git_commit", { message: "limpieza" })).toBe("OK");
    expect(git(repo, "ls-files")).toBe("a.txt\nsrc/PasswordInput.tsx\nsrc/tokenizer.ts\ntoken-service/index.ts");
  });

  it("la pregunta nombra los archivos dudosos y avisa de los hooks", async () => {
    expect(question("git_commit")).toBe('Voy a guardar todos los cambios en Descargado en un commit con el mensaje "x". ¿Lo hago?');
    write("diseño/tokens.yaml", "x");
    expect(question("git_commit")).toContain('Incluye "tokens.yaml", que puede tener datos privados. ¿Lo hago?');
    expect(question("git_checkout")).toBe('Voy a cambiar a la rama "main" en Descargado. ¿Cambio?');
    write(".git/hooks/pre-commit", "#!/bin/sh\nexit 0\n");
    for (const tool of ["git_commit", "git_checkout", "git_pull"]) expect(question(tool), tool).toContain("puede ejecutar comandos propios");
    expect(await code("git_commit", { message: "x" })).toBe("OK");
  });

  it("también avisa si los hooks pueden llegar con la descarga o están en la carpeta a la que se sube", () => {
    git(repo, "config", "remote.origin.url", "./remoto");
    fs.cpSync(path.join(template, ".git"), path.join(repo, "remoto"), { recursive: true });
    expect(question("git_commit", { push: true })).not.toContain("comandos propios");
    write("remoto/hooks/post-receive", "#!/bin/sh\nexit 0\n");
    expect(question("git_commit", { push: true })).toContain("puede ejecutar comandos propios");
    expect(question("git_commit")).not.toContain("comandos propios");

    git(repo, "config", "remote.origin.url", "https://example.com/web.git");
    expect(question("git_commit", { push: true })).not.toContain("comandos propios");
    git(repo, "config", "url../.insteadOf", "https://example.com/");
    expect(question("git_commit", { push: true })).toContain("puede ejecutar comandos propios");

    expect(question("git_pull")).not.toContain("comandos propios");
    git(repo, "config", "core.hooksPath", ".hooks"); // does not exist yet
    expect(question("git_pull")).toContain("puede ejecutar comandos propios");
  });

  it("dice que no revisó los archivos si no le dio tiempo", () => {
    vi.spyOn(GitService.prototype, "pendingFiles").mockImplementation(() => {
      throw Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" });
    });
    expect(question("git_commit")).toContain("no alcancé a revisar si alguno tiene datos privados. ¿Lo hago?");
  });
});

describe("secretRisk", () => {
  it.each([
    ["credentials.json", "secret"], ["google-credentials-prod.json", "secret"], ["token.json", "secret"], ["datos/Passwords.xlsx", "secret"],
    ["token-service/.env", "secret"], [".env.local", "secret"], ["ssh/id_ed25519", "secret"], ["cert.pfx", "secret"], ["client_secret_123.json", "secret"],
    ["credenciales.json", "secret"], ["contrasen\u0303as.txt", "secret"], ["miapp-firebase-adminsdk-1.json", "secret"], ["serviceAccountKey.json", "secret"],
    ["mis claves.docx", "doubtful"], ["api_key.txt", "doubtful"], ["prod.env", "doubtful"],
    ["tokens.yaml", "doubtful"], ["docs/password-reset.md", "doubtful"], ["contraseñas.docx", "doubtful"],
    ["src/tokenizer.ts", undefined], ["PasswordInput.tsx", undefined], ["token-service/readme.md", undefined], [".env.example", undefined],
    ["id_rsa.pub", undefined], ["monkey.json", undefined], ["autoclave.md", undefined], ["teclado.keymap", undefined],
  ])("%s → %s", (file, expected) => {
    expect(secretRisk(file)).toBe(expected);
  });
});
