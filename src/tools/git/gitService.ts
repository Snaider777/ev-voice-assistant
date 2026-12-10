import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitRepoInfo {
  name: string;
  fullPath: string;
  currentBranch?: string;
  hasUncommittedChanges?: boolean;
}

export interface GitRepoStatus {
  repoPath: string;
  branch: string;
  isClean: boolean;
  modifiedFiles: string[];
  untrackedFiles: string[];
  stagedFiles: string[];
  summary: string;
}

export interface GitCommitResult {
  committed: boolean;
  message: string;
  pushed: boolean;
  output: string;
}

export class GitService {
  private gitPath: string;

  constructor(gitPath: string = "git") {
    this.gitPath = gitPath;
  }

  private async runGit(repoPath: string, args: string[]): Promise<string> {
    try {
      const { stdout } = await execFileAsync(this.gitPath, args, {
        cwd: repoPath,
        windowsHide: true,
      });
      return stdout.trim();
    } catch (err: any) {
      const msg = err.stderr || err.message || String(err);
      throw new Error(`GIT_ERROR: ${msg.trim()}`);
    }
  }

  /**
   * Escanea recursivamente un directorio en busca de repositorios Git (que contengan carpeta .git)
   */
  async listLocalRepositories(baseDir: string, maxDepth: number = 3): Promise<GitRepoInfo[]> {
    const resolvedBase = path.resolve(baseDir);
    if (!fs.existsSync(resolvedBase)) {
      return [];
    }

    const repos: GitRepoInfo[] = [];

    const scan = async (currentDir: string, depth: number) => {
      if (depth > maxDepth) return;

      const gitDir = path.join(currentDir, ".git");
      if (fs.existsSync(gitDir)) {
        let currentBranch: string | undefined;
        try {
          currentBranch = await this.runGit(currentDir, ["branch", "--show-current"]);
        } catch {}

        repos.push({
          name: path.basename(currentDir),
          fullPath: currentDir,
          currentBranch,
        });
        return; // No escanear subcarpetas dentro de un repo ya encontrado
      }

      let entries: fs.Dirent[] = [];
      try {
        entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".git") {
          await scan(path.join(currentDir, entry.name), depth + 1);
        }
      }
    };

    await scan(resolvedBase, 0);
    return repos;
  }

  /**
   * Obtiene el estado detallado de un repositorio
   */
  async getStatus(repoPath: string): Promise<GitRepoStatus> {
    const resolved = path.resolve(repoPath);
    const branch = await this.runGit(resolved, ["branch", "--show-current"]);
    const rawStatus = await this.runGit(resolved, ["status", "--porcelain"]);

    const modifiedFiles: string[] = [];
    const untrackedFiles: string[] = [];
    const stagedFiles: string[] = [];

    if (rawStatus) {
      const lines = rawStatus.split("\n");
      for (const line of lines) {
        const indexStatus = line[0];
        const worktreeStatus = line[1];
        const filePath = line.slice(3).trim();

        if (indexStatus !== " " && indexStatus !== "?") {
          stagedFiles.push(filePath);
        }
        if (worktreeStatus === "M" || worktreeStatus === "D") {
          modifiedFiles.push(filePath);
        }
        if (indexStatus === "?" && worktreeStatus === "?") {
          untrackedFiles.push(filePath);
        }
      }
    }

    const isClean = modifiedFiles.length === 0 && untrackedFiles.length === 0 && stagedFiles.length === 0;

    let summary = `Repositorio en rama '${branch}'. `;
    if (isClean) {
      summary += `El árbol de trabajo está limpio.`;
    } else {
      const totalChanges = modifiedFiles.length + untrackedFiles.length + stagedFiles.length;
      summary += `Hay ${totalChanges} archivo(s) con cambios (${modifiedFiles.length} modificados, ${untrackedFiles.length} sin seguimiento, ${stagedFiles.length} en stage).`;
    }

    return {
      repoPath: resolved,
      branch: branch || "HEAD desasociado",
      isClean,
      modifiedFiles,
      untrackedFiles,
      stagedFiles,
      summary,
    };
  }

  /**
   * Lista las ramas locales del repositorio
   */
  async listBranches(repoPath: string): Promise<{ current: string; branches: string[] }> {
    const resolved = path.resolve(repoPath);
    const raw = await this.runGit(resolved, ["branch"]);
    const lines = raw.split("\n").map(l => l.trim()).filter(Boolean);

    let current = "";
    const branches: string[] = [];

    for (const line of lines) {
      if (line.startsWith("* ")) {
        current = line.slice(2).trim();
        branches.push(current);
      } else {
        branches.push(line);
      }
    }

    return { current, branches };
  }

  /**
   * Cambia de rama
   */
  async checkoutBranch(repoPath: string, branchName: string): Promise<string> {
    const resolved = path.resolve(repoPath);
    const out = await this.runGit(resolved, ["checkout", branchName]);
    return out || `Cambiado a la rama ${branchName}`;
  }

  /**
   * Descarga cambios remotos (git pull)
   */
  async pull(repoPath: string): Promise<string> {
    const resolved = path.resolve(repoPath);
    const out = await this.runGit(resolved, ["pull"]);
    return out || "Actualizado correctamente.";
  }

  /**
   * Analiza el diff y sugiere un mensaje semántico de commit
   */
  async suggestCommitMessage(repoPath: string): Promise<string> {
    const status = await this.getStatus(repoPath);
    if (status.isClean) {
      return "chore: no changes to commit";
    }

    const allChanged = [...status.stagedFiles, ...status.modifiedFiles, ...status.untrackedFiles];

    const hasTests = allChanged.some(f => f.includes("test") || f.includes("spec"));
    const hasDocs = allChanged.some(f => f.endsWith(".md") || f.includes("doc"));
    const hasConfig = allChanged.some(f => f.includes("config") || f.endsWith(".json") || f.endsWith(".env"));
    const hasTools = allChanged.some(f => f.includes("src/tools/"));
    const hasAI = allChanged.some(f => f.includes("ai") || f.includes("chatgpt") || f.includes("gemini"));

    if (hasTools && hasAI) {
      return "feat(ai-integration): enhance browser adapters and file injection";
    }
    if (hasTools) {
      return "feat(tools): add intelligent filesystem, git and ide integrations";
    }
    if (hasTests && allChanged.length <= 2) {
      return "test: add verification test suite";
    }
    if (hasDocs && allChanged.length <= 2) {
      return "docs: update voice guide and documentation";
    }
    if (hasConfig && allChanged.length <= 2) {
      return "chore(config): update environment configuration";
    }

    const primaryFile = allChanged[0];
    const base = path.basename(primaryFile);
    return `feat: update ${base} and related modules`;
  }

  /**
   * Ejecuta git add, commit y opcionalmente push
   */
  async commitAndPush(
    repoPath: string,
    message: string,
    options: { push?: boolean } = {}
  ): Promise<GitCommitResult> {
    const resolved = path.resolve(repoPath);
    await this.runGit(resolved, ["add", "-A"]);
    const commitOut = await this.runGit(resolved, ["commit", "-m", message]);

    let pushed = false;
    let pushOut = "";

    if (options.push) {
      try {
        pushOut = await this.runGit(resolved, ["push"]);
        pushed = true;
      } catch (err: any) {
        pushOut = `Error al hacer push: ${err.message}`;
      }
    }

    return {
      committed: true,
      message,
      pushed,
      output: `${commitOut}\n${pushOut}`.trim(),
    };
  }
}
