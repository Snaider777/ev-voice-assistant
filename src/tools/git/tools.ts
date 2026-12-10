import { z } from "zod";
import path from "node:path";
import type { EVTool } from "../types.js";
import type { Allowlist } from "../../security/allowlist.js";
import { GitService, type GitRepoInfo, type GitRepoStatus, type GitCommitResult } from "./gitService.js";
import { VSCodeLauncher } from "./vscodeLauncher.js";

export function createGitTools(allowlist: Allowlist): Record<string, EVTool> {
  const gitService = new GitService();
  const vscodeLauncher = new VSCodeLauncher();

  const listRepos: EVTool<{ baseDir?: string }, { repos: GitRepoInfo[]; summary: string }> = {
    name: "list_git_repos",
    description: "Lista repositorios Git locales disponibles (READ_ONLY)",
    inputSchema: z.object({ baseDir: z.string().optional() }),
    riskLevel: "READ_ONLY",
    async execute(input) {
      const searchRoot = input.baseDir ? path.resolve(input.baseDir) : path.resolve("..");
      allowlist.assertPathAllowed(searchRoot);
      const repos = await gitService.listLocalRepositories(searchRoot);
      const repoNames = repos.map(r => r.name).join(", ");
      const summary = repos.length > 0
        ? `Encontré ${repos.length} repositorio(s): ${repoNames}.`
        : "No encontré repositorios Git en esa ubicación.";
      return { success: true, tool: "list_git_repos", data: { repos, summary } };
    },
  };

  const getStatus: EVTool<{ repoPath?: string }, GitRepoStatus> = {
    name: "git_status",
    description: "Consulta el estado de cambios y rama actual de un repositorio (READ_ONLY)",
    inputSchema: z.object({ repoPath: z.string().optional() }),
    riskLevel: "READ_ONLY",
    async execute(input) {
      const target = input.repoPath ? path.resolve(input.repoPath) : path.resolve(".");
      allowlist.assertPathAllowed(target);
      const status = await gitService.getStatus(target);
      return { success: true, tool: "git_status", data: status };
    },
  };

  const listBranches: EVTool<{ repoPath?: string }, { current: string; branches: string[] }> = {
    name: "git_branches",
    description: "Lista las ramas de un repositorio (READ_ONLY)",
    inputSchema: z.object({ repoPath: z.string().optional() }),
    riskLevel: "READ_ONLY",
    async execute(input) {
      const target = input.repoPath ? path.resolve(input.repoPath) : path.resolve(".");
      allowlist.assertPathAllowed(target);
      const branches = await gitService.listBranches(target);
      return { success: true, tool: "git_branches", data: branches };
    },
  };

  const checkoutBranch: EVTool<{ branch: string; repoPath?: string }, { branch: string; output: string }> = {
    name: "git_checkout",
    description: "Cambia de rama en el repositorio (MEDIUM)",
    inputSchema: z.object({ branch: z.string().min(1), repoPath: z.string().optional() }),
    riskLevel: "MEDIUM",
    async execute(input) {
      const target = input.repoPath ? path.resolve(input.repoPath) : path.resolve(".");
      allowlist.assertPathAllowed(target);
      const output = await gitService.checkoutBranch(target, input.branch);
      return { success: true, tool: "git_checkout", data: { branch: input.branch, output } };
    },
  };

  const pull: EVTool<{ repoPath?: string }, { output: string }> = {
    name: "git_pull",
    description: "Descarga cambios remotos con git pull (MEDIUM)",
    inputSchema: z.object({ repoPath: z.string().optional() }),
    riskLevel: "MEDIUM",
    async execute(input) {
      const target = input.repoPath ? path.resolve(input.repoPath) : path.resolve(".");
      allowlist.assertPathAllowed(target);
      const output = await gitService.pull(target);
      return { success: true, tool: "git_pull", data: { output } };
    },
  };

  const suggestCommit: EVTool<{ repoPath?: string }, { suggestion: string }> = {
    name: "git_suggest_commit",
    description: "Sugiere un mensaje de commit a partir de los cambios detectados (READ_ONLY)",
    inputSchema: z.object({ repoPath: z.string().optional() }),
    riskLevel: "READ_ONLY",
    async execute(input) {
      const target = input.repoPath ? path.resolve(input.repoPath) : path.resolve(".");
      allowlist.assertPathAllowed(target);
      const suggestion = await gitService.suggestCommitMessage(target);
      return { success: true, tool: "git_suggest_commit", data: { suggestion } };
    },
  };

  const commit: EVTool<
    { message: string; repoPath?: string; push?: boolean },
    GitCommitResult
  > = {
    name: "git_commit",
    description: "Realiza git add, commit y opcionalmente push (MEDIUM)",
    inputSchema: z.object({
      message: z.string().min(1),
      repoPath: z.string().optional(),
      push: z.boolean().optional(),
    }),
    riskLevel: "MEDIUM",
    async execute(input) {
      const target = input.repoPath ? path.resolve(input.repoPath) : path.resolve(".");
      allowlist.assertPathAllowed(target);
      const result = await gitService.commitAndPush(target, input.message, { push: input.push });
      return { success: true, tool: "git_commit", data: result };
    },
  };

  const openVSCode: EVTool<{ path: string }, { path: string; launched: boolean }> = {
    name: "open_in_vscode",
    description: "Abre un proyecto en una ventana independiente de Visual Studio Code (MEDIUM)",
    inputSchema: z.object({ path: z.string().min(1) }),
    riskLevel: "MEDIUM",
    async execute(input) {
      allowlist.assertPathAllowed(input.path);
      const res = await vscodeLauncher.open(input.path, allowlist);
      if (!res.launched) {
        return { success: false, tool: "open_in_vscode", error: { code: "VSCODE_NOT_AVAILABLE", message: "No pude abrir Visual Studio Code." } };
      }
      return { success: true, tool: "open_in_vscode", data: res };
    },
  };

  return {
    list_git_repos: listRepos,
    git_status: getStatus,
    git_branches: listBranches,
    git_checkout: checkoutBranch,
    git_pull: pull,
    git_suggest_commit: suggestCommit,
    git_commit: commit,
    open_in_vscode: openVSCode,
  };
}
