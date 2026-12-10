import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GitService } from "../../src/tools/git/gitService.js";
import { VSCodeLauncher } from "../../src/tools/git/vscodeLauncher.js";
import { createGitTools } from "../../src/tools/git/tools.js";
import { Allowlist } from "../../src/security/allowlist.js";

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
