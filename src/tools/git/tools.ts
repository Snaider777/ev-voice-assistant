import { z } from "zod";
import path from "node:path";
import type { EVTool } from "../types.js";
import type { Allowlist } from "../../security/allowlist.js";
import { assertAllowed, guarded, ToolError } from "../filesystem/toolError.js";
import { GitService, type GitRepoInfo, type GitRepoStatus, type GitCommitResult } from "./gitService.js";
import { ProjectResolver, type ProjectResolverOptions } from "./projectResolver.js";
import { secretRisk } from "./secretFiles.js";
import { VSCodeLauncher } from "./vscodeLauncher.js";

export interface GitToolsOptions extends ProjectResolverOptions {
  /** Injected in tests so no real window opens. */
  vscode?: VSCodeLauncher;
}

export function createGitTools(allowlist: Allowlist, options: GitToolsOptions = {}): Record<string, EVTool> {
  const gitService = new GitService();
  const vscodeLauncher = options.vscode ?? new VSCodeLauncher();
  const projects = new ProjectResolver(allowlist, options);

  /** EV's own repository when none is named. */
  function repo(repoPath: string | undefined): string {
    const target = repoPath ? projects.resolve(repoPath) : path.resolve(options.cwd ?? ".");
    assertAllowed(allowlist, target);
    return target;
  }

  /** " en Portafolio", or nothing for EV's own repository. */
  const where = (repoPath: string | undefined): string => (repoPath ? ` en ${path.basename(path.resolve(repoPath))}` : "");

  /** What the user must know before saying yes. Empty when it cannot be read: running the tool will explain why. */
  function warnings(repoPath: string | undefined, action: "commit" | "push" | "switch" | "pull"): string {
    const isCommit = action === "commit" || action === "push";
    try {
      const target = repo(repoPath);
      const names = isCommit ? gitService.pendingFiles(target).filter((f) => secretRisk(f) === "doubtful").map((f) => `"${path.basename(f)}"`) : [];
      const shown = names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} más`] : names;
      const files = names.length > 0 ? ` Incluye ${new Intl.ListFormat("es").format(shown)}, que ${names.length === 1 ? "puede" : "pueden"} tener datos privados.` : "";
      return files + (gitService.runsHooks(target, action) ? " Ese repositorio puede ejecutar comandos propios al hacerlo." : "");
    } catch (e) {
      return isCommit && (e as NodeJS.ErrnoException).code === "ETIMEDOUT" ? " Son muchos archivos y no alcancé a revisar si alguno tiene datos privados." : "";
    }
  }

  const listRepos: EVTool<{ baseDir?: string }, { repos: GitRepoInfo[]; summary: string }> = {
    name: "list_git_repos",
    description: "Lista repositorios Git locales disponibles (READ_ONLY)",
    inputSchema: z.object({ baseDir: z.string().optional() }),
    riskLevel: "READ_ONLY",
    describe: (out) => out.summary,
    execute: guarded("list_git_repos", async (input) => {
      const searchRoot = input.baseDir ? path.resolve(input.baseDir) : path.resolve(options.cwd ?? ".", "..");
      assertAllowed(allowlist, searchRoot);
      const repos = (await gitService.listLocalRepositories(searchRoot)).filter((r) => allowlist.isPathAllowed(r.fullPath, "list"));
      const summary = repos.length > 0
        ? `Encontré ${repos.length} repositorio${repos.length === 1 ? "" : "s"}: ${repos.map((r) => r.name).join(", ")}.`
        : "No encontré repositorios Git en esa ubicación.";
      return { repos, summary };
    }),
  };

  const getStatus: EVTool<{ repoPath?: string }, GitRepoStatus> = {
    name: "git_status",
    description: "Consulta el estado de cambios y rama actual de un repositorio (READ_ONLY)",
    inputSchema: z.object({ repoPath: z.string().optional() }),
    riskLevel: "READ_ONLY",
    describe: (out) => out.summary,
    execute: guarded("git_status", async (input) => gitService.getStatus(repo(input.repoPath))),
  };

  const listBranches: EVTool<{ repoPath?: string }, { current: string; branches: string[] }> = {
    name: "git_branches",
    description: "Lista las ramas de un repositorio (READ_ONLY)",
    inputSchema: z.object({ repoPath: z.string().optional() }),
    riskLevel: "READ_ONLY",
    describe: (out) => `Ramas disponibles: ${out.branches.join(", ")}.${out.current ? ` La actual es ${out.current}.` : ""}`,
    execute: guarded("git_branches", async (input) => gitService.listBranches(repo(input.repoPath))),
  };

  const checkoutBranch: EVTool<{ branch: string; repoPath?: string }, { branch: string; output: string }> = {
    name: "git_checkout",
    description: "Cambia a una rama existente sin descartar cambios sin guardar (MEDIUM)",
    inputSchema: z.object({ branch: z.string().min(1), repoPath: z.string().optional() }),
    riskLevel: "MEDIUM",
    mustAsk: (input) => warnings(input.repoPath, "switch") !== "",
    confirmation: (input) => `Voy a cambiar a la rama "${input.branch}"${where(input.repoPath)}.${warnings(input.repoPath, "switch")} ¿Cambio?`,
    describe: (out) => (out.output.startsWith("Ya estabas") ? out.output : `Listo, ahora estás en la rama ${out.branch}.`),
    execute: guarded("git_checkout", async (input) => gitService.checkoutBranch(repo(input.repoPath), input.branch)),
  };

  const pull: EVTool<{ repoPath?: string }, { output: string }> = {
    name: "git_pull",
    description: "Descarga los commits remotos si la rama puede avanzar sin mezclas (MEDIUM)",
    inputSchema: z.object({ repoPath: z.string().optional() }),
    riskLevel: "MEDIUM",
    mustAsk: (input) => warnings(input.repoPath, "pull") !== "",
    confirmation: (input) => `Voy a bajar los cambios remotos del repositorio${where(input.repoPath)}.${warnings(input.repoPath, "pull")} ¿Los bajo?`,
    describe: (out) => `${out.output}.`,
    execute: guarded("git_pull", async (input) => ({ output: await gitService.pull(repo(input.repoPath)) })),
  };

  const suggestCommit: EVTool<{ repoPath?: string }, { suggestion: string }> = {
    name: "git_suggest_commit",
    description: "Sugiere un mensaje de commit a partir de los cambios detectados (READ_ONLY)",
    inputSchema: z.object({ repoPath: z.string().optional() }),
    riskLevel: "READ_ONLY",
    describe: (out) => `Te sugiero este mensaje: "${out.suggestion}".`,
    execute: guarded("git_suggest_commit", async (input) => ({ suggestion: await gitService.suggestCommitMessage(repo(input.repoPath)) })),
  };

  const commit: EVTool<{ message: string; repoPath?: string; push?: boolean }, GitCommitResult> = {
    name: "git_commit",
    description: "Guarda todos los cambios en un commit y opcionalmente los sube (MEDIUM)",
    inputSchema: z.object({
      message: z.string().min(1),
      repoPath: z.string().optional(),
      push: z.boolean().optional(),
    }),
    riskLevel: "MEDIUM",
    mustAsk: (input) => warnings(input.repoPath, input.push ? "push" : "commit") !== "",
    confirmation: (input) =>
      `Voy a guardar todos los cambios${where(input.repoPath)} en un commit con el mensaje "${input.message}"${input.push ? " y a subirlo al servidor remoto" : ""}.${warnings(input.repoPath, input.push ? "push" : "commit")} ¿Lo hago?`,
    describe: (out) => {
      const base = `Listo, hice el commit "${out.message}"`;
      if (out.pushError) return `${base}, pero no pude subirlo. ${out.pushError}`;
      return `${base}${out.pushed ? " y lo subí" : ""}.`;
    },
    execute: guarded("git_commit", async (input) =>
      gitService.commitAndPush(repo(input.repoPath), input.message, {
        push: input.push,
        isSensitive: (file) => allowlist.checkPath(file, "read").reason === "PROTECTED_PATH",
      }),
    ),
  };

  const openVSCode: EVTool<{ path: string }, { path: string; launched: boolean }> = {
    name: "open_in_vscode",
    description: "Abre un proyecto (por nombre o ruta) o un archivo en una ventana independiente de Visual Studio Code (MEDIUM)",
    inputSchema: z.object({ path: z.string().min(1) }),
    riskLevel: "MEDIUM",
    confirmation: (input) => {
      let target = input.path;
      try {
        target = projects.resolve(input.path);
      } catch {
        // execute() explains why it could not be found
      }
      return `Voy a abrir ${target} en Visual Studio Code. ¿Lo abro?`;
    },
    describe: (out) => `Listo, abrí ${path.basename(out.path)} en Visual Studio Code.`,
    execute: guarded("open_in_vscode", async (input) => {
      const target = projects.resolve(input.path);
      assertAllowed(allowlist, target, "open");
      const res = await vscodeLauncher.open(target);
      if (!res.launched) throw new ToolError("VSCODE_NOT_AVAILABLE", "No pude abrir Visual Studio Code.");
      return res;
    }),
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
