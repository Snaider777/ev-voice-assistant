import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GitService } from "../../src/tools/git/gitService.js";
import { VSCodeLauncher } from "../../src/tools/git/vscodeLauncher.js";
import { createGitTools } from "../../src/tools/git/tools.js";
import { Allowlist } from "../../src/security/allowlist.js";
import type { ToolResult } from "../../src/tools/types.js";
import { createFakeSpawn } from "../helpers/fakeSpawn.js";

const execFileAsync = promisify(execFile);

describe("11.4 Gestión de Git / GitHub y Lanzamiento de VS Code", () => {
  const testRepoDir = path.resolve("./data/test_git_repo");
  let gitService: GitService;
  let allowlist: Allowlist;

  beforeAll(async () => {
    await fs.promises.mkdir(testRepoDir, { recursive: true });
    // Inicializar repositorio Git de prueba
    await execFileAsync("git", ["init", "-b", "main"], { cwd: testRepoDir });
    await execFileAsync("git", ["config", "user.name", "Alex777"], { cwd: testRepoDir });
    await execFileAsync("git", ["config", "user.email", "tester@example.com"], { cwd: testRepoDir });

    // Crear un archivo inicial y hacer commit
    const readme = path.join(testRepoDir, "README.md");
    await fs.promises.writeFile(readme, "# Test Repo");
    await execFileAsync("git", ["add", "README.md"], { cwd: testRepoDir });
    await execFileAsync("git", ["commit", "-m", "chore: initial commit"], { cwd: testRepoDir });

    gitService = new GitService();
    allowlist = new Allowlist({
      allowedRoots: [testRepoDir, path.resolve(".")],
    });
  });

  afterAll(async () => {
    try {
      await fs.promises.rm(testRepoDir, { recursive: true, force: true });
    } catch {}
  });

  it("obtiene el estado de la rama actual y modificaciones del repositorio", async () => {
    // Crear un archivo modificado
    await fs.promises.writeFile(path.join(testRepoDir, "nuevo.ts"), "export const a = 1;");

    const status = await gitService.getStatus(testRepoDir);
    expect(status.branch).toBe("main");
    expect(status.isClean).toBe(false);
    expect(status.untrackedFiles).toContain("nuevo.ts");
    expect(status.summary).toContain("Repositorio en rama 'main'");
  });

  it("lista las ramas del repositorio local", async () => {
    const branches = await gitService.listBranches(testRepoDir);
    expect(branches.branches).toContain("main");
    expect(branches.current).toBe("main");
  });

  it("genera una sugerencia semántica de commit a partir de los cambios", async () => {
    const suggestion = await gitService.suggestCommitMessage(testRepoDir);
    expect(typeof suggestion).toBe("string");
    expect(suggestion.length).toBeGreaterThan(0);
    expect(suggestion).toContain("nuevo.ts");
  });

  it("escanea y encuentra repositorios locales con carpeta .git", async () => {
    const repos = await gitService.listLocalRepositories(path.dirname(testRepoDir), 2);
    const found = repos.find(r => r.fullPath === testRepoDir);
    expect(found).toBeDefined();
    expect(found?.name).toBe("test_git_repo");
    expect(found?.currentBranch).toBe("main");
  });

  it("ejecuta herramientas de Git respetando allowlist", async () => {
    const tools = createGitTools(allowlist);
    const statusRes = await tools.git_status.execute({ repoPath: testRepoDir });
    expect(statusRes.success).toBe(true);
    expect(statusRes.data.branch).toBe("main");

    const suggestRes = await tools.git_suggest_commit.execute({ repoPath: testRepoDir });
    expect(suggestRes.success).toBe(true);
    expect(suggestRes.data.suggestion).toBeTruthy();

    const commitRes = await tools.git_commit.execute({
      repoPath: testRepoDir,
      message: "feat: add nuevo.ts module",
    });
    expect(commitRes.success).toBe(true);
    expect(commitRes.data.committed).toBe(true);
  });

  it("bloquea operaciones de VS Code fuera de allowlist", async () => {
    const launcher = new VSCodeLauncher();
    await expect(
      launcher.open("C:\\Windows\\System32", allowlist)
    ).rejects.toThrow("PATH_NOT_ALLOWED");
  });
});

// Many git processes per test: a loaded machine needs more than the default time.
describe("Git nunca pierde trabajo ni inventa resultados", { timeout: 60_000 }, () => {
  let template: string;
  let base: string;
  let repo: string;
  let tools: ReturnType<typeof createGitTools>;
  let vscode: ReturnType<typeof createFakeSpawn>;
  const git = async (...args: string[]) => (await execFileAsync("git", args, { cwd: repo })).stdout;
  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), content);
  };
  const read = (name: string) => fs.readFileSync(path.join(repo, name), "utf8");
  const run = async (name: string, input: unknown) => (await tools[name]!.execute(input)) as ToolResult<any>;

  const remove = (dir: string) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

  beforeAll(async () => {
    template = fs.mkdtempSync(path.join(os.tmpdir(), "ev-git-template-"));
    repo = template;
    await git("init", "-q", "-b", "main");
    await git("config", "user.name", "Alex");
    await git("config", "user.email", "alex@example.com");
    await git("config", "core.autocrlf", "false");
    write("src/a.ts", "uno");
    write("docs/guia.md", "guia");
    write(".gitignore", "notas.txt\n");
    await git("add", "-A");
    await git("commit", "-q", "-m", "inicio");
    await git("branch", "desarrollo");
  }, 60_000);
  afterAll(() => remove(template));

  beforeEach(() => {
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ev-git-")));
    repo = path.join(base, "proyectos", "EV");
    fs.cpSync(template, repo, { recursive: true });
    vscode = createFakeSpawn();
    tools = createGitTools(new Allowlist({ allowedRoots: [base], evRoot: repo }), {
      cwd: repo,
      homeDir: base,
      projectRoots: [path.join(base, "proyectos")],
      vscode: new VSCodeLauncher("C:\\VSCode\\Code.exe", vscode.spawnImpl),
    });
  });
  afterEach(() => remove(base));

  it("lee bien un cambio sin stage, acentos y renombrados", async () => {
    write("src/a.ts", "dos");
    write("año nuevo.md", "x");
    await git("mv", "docs/guia.md", "docs/manual.md");
    const status = await new GitService().getStatus(repo);
    expect(status.modifiedFiles).toEqual(["src/a.ts"]);
    expect(status.stagedFiles).toEqual(["docs/manual.md"]);
    expect(status.untrackedFiles).toEqual(["año nuevo.md"]);
    expect(status.summary).toContain("3 archivos con cambios (1 modificados, 1 sin seguimiento, 1 en stage)");
  });

  it("no descarta cambios si el nombre de la rama es una carpeta", async () => {
    write("src/a.ts", "trabajo sin guardar");
    expect(await run("git_checkout", { branch: "src" })).toMatchObject({ success: false, error: { code: "RAMA_NO_EXISTE" } });
    expect(await run("git_checkout", { branch: "--force" })).toMatchObject({ success: false, error: { code: "RAMA_NO_EXISTE" } });
    expect(read("src/a.ts")).toBe("trabajo sin guardar");
  });

  it("cambia de rama y conserva lo pendiente, o falla sin tocar nada", async () => {
    expect(await run("git_checkout", { branch: "Desarrollo" })).toMatchObject({ success: true, data: { branch: "desarrollo" } });
    expect((await git("branch", "--show-current")).trim()).toBe("desarrollo");
    write("src/a.ts", "version de desarrollo");
    write("notas.txt", "de la rama");
    await git("add", "-f", "notas.txt", "src/a.ts");
    await git("commit", "-q", "-m", "cambio");
    await git("switch", "-q", "main");

    write("src/a.ts", "sin guardar");
    expect(await run("git_checkout", { branch: "desarrollo" })).toMatchObject({ success: false, error: { code: "CAMBIOS_SIN_GUARDAR" } });
    expect(read("src/a.ts")).toBe("sin guardar");
    await git("restore", "src/a.ts");
    // Un archivo ignorado tampoco se reemplaza.
    write("notas.txt", "mis notas");
    expect((await run("git_checkout", { branch: "desarrollo" })).success).toBe(false);
    expect(read("notas.txt")).toBe("mis notas");
  });

  it("el commit solo dice lo que pasó", async () => {
    expect(await run("git_commit", { message: "nada" })).toMatchObject({ success: false, error: { code: "SIN_CAMBIOS" } });
    expect(await run("git_suggest_commit", {})).toMatchObject({ success: false, error: { code: "SIN_CAMBIOS" } });

    write("nuevo/.env", "KEY=1");
    expect(await run("git_commit", { message: "todo" })).toMatchObject({ success: false, error: { code: "ARCHIVO_SENSIBLE" } });
    fs.rmSync(path.join(repo, "nuevo"), { recursive: true });

    write("src/main.ts", "x");
    write("src/tools/ai.ts", "x");
    expect(await run("git_suggest_commit", {})).toMatchObject({ data: { suggestion: "feat: add main.ts, ai.ts" } });
    const res = await run("git_commit", { message: "feat: algo", push: true });
    expect(res).toMatchObject({ success: true, data: { committed: true, pushed: false } });
    if (res.success) expect(tools.git_commit!.describe!(res.data, {})).toContain("pero no pude subirlo");
  });

  it("pull solo avanza la rama", async () => {
    expect((await run("git_pull", {})).success).toBe(false);
    const remote = path.join(base, "remoto.git");
    await git("clone", "-q", "--bare", repo, remote);
    await git("remote", "add", "origin", remote);
    await git("fetch", "-q");
    await git("branch", "-q", "-u", "origin/main");
    expect(await run("git_pull", {})).toMatchObject({ success: true, data: { output: "Ya estaba al día" } });
    await git("commit", "-q", "--allow-empty", "-m", "remoto");
    await git("push", "-q");
    await git("reset", "-q", "--hard", "HEAD~1");
    expect(await run("git_pull", {})).toMatchObject({ success: true, data: { output: "Bajé 1 commit nuevo" } });
    await git("reset", "-q", "--hard", "HEAD~1");
    await git("commit", "-q", "--allow-empty", "-m", "local");
    expect(await run("git_pull", {})).toMatchObject({ success: false, error: { code: "RAMAS_DIVERGENTES" } });
  });

  it("dice que la carpeta no es un repositorio", async () => {
    const dir = path.join(base, "proyectos", "Suelto");
    fs.mkdirSync(dir);
    expect(await run("git_status", { repoPath: dir })).toMatchObject({ success: false, error: { code: "NO_ES_REPOSITORIO" } });
  });

  it("abre en VS Code el proyecto por su nombre y nunca crea carpetas", async () => {
    const portfolio = path.join(base, "proyectos", "Mi-Portafolio");
    fs.mkdirSync(portfolio);
    expect(tools.open_in_vscode!.confirmation!({ path: "portafolio" })).toContain(portfolio);
    expect(await run("open_in_vscode", { path: "mi portafolio" })).toMatchObject({ success: true, data: { path: portfolio, launched: true } });
    expect(vscode.calls[0]!.args).toEqual(["--new-window", portfolio]);

    expect(await run("open_in_vscode", { path: "Inexistente" })).toMatchObject({ success: false, error: { code: "PROYECTO_NO_EXISTE" } });
    expect(fs.existsSync(path.join(repo, "Inexistente"))).toBe(false);
    fs.mkdirSync(path.join(base, "proyectos", "Portafolio-viejo"));
    expect(await run("open_in_vscode", { path: "portafolio" })).toMatchObject({ success: false, error: { code: "PROYECTO_AMBIGUO" } });
    expect(vscode.calls).toHaveLength(1);
  });
});
