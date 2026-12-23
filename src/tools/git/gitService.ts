import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ToolError } from "../filesystem/toolError.js";
import { assertHarmless, assertLocal, checkNested, hasHooks, READ_SETTINGS, readBranch, submoduleFolders, uploadsToHooks } from "./repoTrust.js";
import { secretRisk } from "./secretFiles.js";

const execFileAsync = promisify(execFile);

const LOCAL_TIMEOUT_MS = 30_000;
const NETWORK_TIMEOUT_MS = 120_000;
/** The confirmation question waits for these commands. */
const PREVIEW_TIMEOUT_MS = 3_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

/** Folders that never hold the user's projects. */
const SKIPPED_DIRS = new Set(["node_modules", "appdata", "$recycle.bin"]);

/**
 * -z: names are not quoted or escaped and end in NUL. A submodule only counts when it points to another commit: to look
 * for changes inside it, git would use the settings of that other repository.
 */
const READ_STATUS = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=dirty"];
/** The submodules that the project has now, from any of its folders. */
const LIST_SUBMODULES = ["ls-files", "--stage", "-z", ":/"];
/** Commands that must run the hooks, as the user expects when saving or downloading, and that may download what is missing. */
const FOR_REAL: ReadonlySet<string> = new Set(["commit", "switch", "pull", "push"]);

/** Known Git failures → code and a sentence EV can say. Git runs in English (LC_ALL=C). */
const GIT_FAILURES: ReadonlyArray<[RegExp, string, string]> = [
  [/not a git repository/i, "NO_ES_REPOSITORIO", "Esa carpeta no es un repositorio de Git."],
  [/would be overwritten|your local changes/i, "CAMBIOS_SIN_GUARDAR", "Tienes cambios sin guardar que se perderían. No hice nada; guárdalos en un commit primero."],
  [/not possible to fast-forward|divergent|diverging/i, "RAMAS_DIVERGENTES", "Tu rama y la remota tienen cambios distintos. No mezclé nada; hay que hacerlo a mano."],
  [/no tracking information|no upstream|does not have any commits|no configured push destination/i, "SIN_REMOTO", "Esta rama no está conectada a una rama remota."],
  [/could not read username|authentication failed|permission denied|terminal prompts disabled/i, "SIN_PERMISO_REMOTO", "El servidor remoto no aceptó tus credenciales."],
  [/could not resolve host|unable to access|timed out/i, "SIN_CONEXION", "No pude conectar con el servidor remoto."],
  [/tell me who you are|unable to auto-detect email/i, "SIN_IDENTIDAD_GIT", "Git no tiene configurados tu nombre y correo."],
  [/dubious ownership/i, "REPOSITORIO_AJENO", "Git no confía en esa carpeta porque pertenece a otro usuario de Windows."],
];

function toGitError(err: unknown): ToolError {
  const e = err as { code?: unknown; killed?: boolean; stderr?: string; stdout?: string; message?: string };
  const raw = `${e.stderr ?? ""}${e.stdout ?? ""}`.trim() || e.message || String(err);
  if (e.code === "ENOENT") return new ToolError("GIT_NO_DISPONIBLE", "No encontré Git en este equipo, o esa carpeta no existe.");
  if (e.killed) return new ToolError("TIEMPO_AGOTADO", "Git tardó demasiado y lo detuve.");
  const known = GIT_FAILURES.find(([pattern]) => pattern.test(raw));
  return known ? new ToolError(known[1], known[2], raw) : new ToolError("GIT_ERROR", "Git no pudo completar la acción.", raw);
}

/** Git's own path, from PATH. Given only a name, Windows looks first in the working folder, which may be a stranger's project. */
export function findGitExecutable(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = fs.existsSync): string | null {
  const dirs = (env["PATH"] ?? env["Path"] ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir));
  if (env["ProgramFiles"]) dirs.push(path.join(env["ProgramFiles"], "Git", "cmd"));
  if (env["LOCALAPPDATA"]) dirs.push(path.join(env["LOCALAPPDATA"], "Programs", "Git", "cmd"));
  return dirs.map((dir) => path.join(dir, process.platform === "win32" ? "git.exe" : "git")).find(exists) ?? null;
}

/** Folders with a repository inside. Expects the output of LIST_SUBMODULES. */
function parseSubmodules(repoPath: string, output: string): string[] {
  return output
    .split("\0")
    .filter((entry) => entry.startsWith("160000 "))
    .map((entry) => path.join(repoPath, entry.slice(entry.indexOf("\t") + 1)))
    .filter((dir) => fs.existsSync(path.join(dir, ".git")));
}

interface Changes {
  modifiedFiles: string[];
  untrackedFiles: string[];
  stagedFiles: string[];
  /** Files whose content would go into a commit: all but the deleted ones. */
  included: string[];
}

/** Expects the output of READ_STATUS. */
function parseStatus(output: string): Changes {
  const changes: Changes = { modifiedFiles: [], untrackedFiles: [], stagedFiles: [], included: [] };
  const entries = output.split("\0").filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const [index, worktree] = [entries[i]![0], entries[i]![1]];
    const filePath = entries[i]!.slice(3);
    if (worktree !== "D" && !(index === "D" && worktree === " ")) changes.included.push(filePath);
    if (index === "?") {
      changes.untrackedFiles.push(filePath);
      continue;
    }
    if (index !== " ") changes.stagedFiles.push(filePath);
    if (worktree !== " ") changes.modifiedFiles.push(filePath);
    // Renames and copies are followed by the original name.
    if (index === "R" || index === "C" || worktree === "R" || worktree === "C") i++;
  }
  return changes;
}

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
  /** Why the push failed; the commit was made anyway. */
  pushError?: string;
  output: string;
}

export class GitService {
  private gitPath: string | null | undefined;

  constructor(gitPath?: string) {
    this.gitPath = gitPath;
  }

  /** What execFile needs for one git command. */
  private command(repoPath: string, args: string[], timeout: number) {
    // Not remembered when missing: Git may be installed while EV runs.
    this.gitPath ??= findGitExecutable();
    if (!this.gitPath) throw new ToolError("GIT_NO_DISPONIBLE", "No encontré Git en este equipo.");
    const fixed = ["-c", "core.quotepath=false", "-c", "core.fsmonitor=false"];
    const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
    env["GIT_TERMINAL_PROMPT"] = "0"; // never wait for a password that nobody can type
    env["NoDefaultCurrentDirectoryInExePath"] = "1"; // nor look for programs in the repository
    if (!FOR_REAL.has(args[0]!)) {
      // Nothing can exist below a file, so git finds no hooks there.
      fixed.push("-c", `core.hooksPath=${path.join(this.gitPath, "none")}`);
      env["GIT_NO_LAZY_FETCH"] = "1"; // a repository may say that its missing files are in another computer
    }
    if (args === READ_SETTINGS) fixed.push("--work-tree=."); // do not enter the one of the settings before checking it
    const options = { cwd: repoPath, windowsHide: true, timeout, maxBuffer: MAX_OUTPUT_BYTES, encoding: "utf8" as const, env };
    return [this.gitPath, [...fixed, ...args], options] as const;
  }

  /** Output keeps its leading spaces: in `status` the first column is a space when nothing is staged. */
  private async runGit(repoPath: string, args: string[], timeout = LOCAL_TIMEOUT_MS): Promise<string> {
    const command = this.command(repoPath, args, timeout);
    try {
      return (await execFileAsync(...command)).stdout.trimEnd();
    } catch (err) {
      throw toGitError(err);
    }
  }

  /** Only for the confirmation question, which is built without waiting. */
  private runGitSync(repoPath: string, args: string[]): string {
    const [file, argv, options] = this.command(repoPath, args, PREVIEW_TIMEOUT_MS);
    return execFileSync(file, argv, { ...options, stdio: ["ignore", "pipe", "ignore"] }).trimEnd();
  }

  /**
   * Must come before any other command: git obeys the settings of the repository it is in. The commands that change
   * something also enter its submodules, and each of those is another repository.
   */
  private async assertTrusted(repoPath: string, withSubmodules = false): Promise<void> {
    assertLocal(repoPath);
    assertHarmless(repoPath, await this.runGit(repoPath, READ_SETTINGS));
    if (!withSubmodules) return;
    await this.assertNestedLocal(repoPath);
    for (const folder of submoduleFolders(repoPath)) await this.assertTrusted(folder);
    for (const folder of parseSubmodules(repoPath, await this.runGit(repoPath, LIST_SUBMODULES))) await this.assertTrusted(folder, true);
  }

  /** Before looking for changes: git would open the repositories inside this one. */
  private async assertNestedLocal(repoPath: string): Promise<void> {
    const deadline = Date.now() + LOCAL_TIMEOUT_MS;
    for (const _pause of checkNested(repoPath, (dirs) => this.ignoredFolders(repoPath, dirs))) {
      if (Date.now() > deadline) throw new ToolError("TIEMPO_AGOTADO", "Ese proyecto tiene demasiadas carpetas y no alcancé a revisarlo.");
      await new Promise((r) => setImmediate(r));
    }
  }

  private assertNestedLocalSync(repoPath: string): void {
    const deadline = Date.now() + PREVIEW_TIMEOUT_MS;
    for (const _pause of checkNested(repoPath, (dirs) => this.ignoredFolders(repoPath, dirs))) {
      if (Date.now() > deadline) throw Object.assign(new Error("Too many folders"), { code: "ETIMEDOUT" });
    }
  }

  /** Those that git will not enter. None when git cannot tell. */
  private ignoredFolders(repoPath: string, dirs: string[]): Set<string> {
    const [file, argv, options] = this.command(repoPath, ["check-ignore", "-z", "--stdin"], PREVIEW_TIMEOUT_MS);
    try {
      const output = execFileSync(file, argv, { ...options, input: dirs.join("\0"), stdio: ["pipe", "pipe", "ignore"] });
      return new Set(output.split("\0").filter(Boolean));
    } catch {
      return new Set();
    }
  }

  private readSettingsSync(repoPath: string): string {
    assertLocal(repoPath);
    const settings = this.runGitSync(repoPath, READ_SETTINGS);
    assertHarmless(repoPath, settings);
    return settings;
  }

  /** Files a commit would take now. For the confirmation question. */
  pendingFiles(repoPath: string): string[] {
    this.readSettingsSync(repoPath);
    this.assertNestedLocalSync(repoPath);
    return parseStatus(this.runGitSync(repoPath, READ_STATUS)).included;
  }

  /** True when the action may run programs that come with the repository: its hooks. For the confirmation question. */
  runsHooks(repoPath: string, action: "commit" | "push" | "switch" | "pull"): boolean {
    if (hasHooks(repoPath)) return true;
    if (action === "commit") return false; // it does not enter the submodules
    const settings = this.readSettingsSync(repoPath);
    if (action === "push" && uploadsToHooks(repoPath, settings)) return true;
    return [...submoduleFolders(repoPath), ...parseSubmodules(repoPath, this.runGitSync(repoPath, LIST_SUBMODULES))].some(hasHooks);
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
        repos.push({
          name: path.basename(currentDir),
          fullPath: currentDir,
          currentBranch: readBranch(currentDir),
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
        if (entry.isDirectory() && !entry.name.startsWith(".") && !SKIPPED_DIRS.has(entry.name.toLowerCase())) {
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
    await this.assertTrusted(resolved);
    await this.assertNestedLocal(resolved);
    const branch = await this.runGit(resolved, ["branch", "--show-current"]);
    const { modifiedFiles, untrackedFiles, stagedFiles } = parseStatus(await this.runGit(resolved, READ_STATUS));
    const totalChanges = new Set([...modifiedFiles, ...untrackedFiles, ...stagedFiles]).size;
    const isClean = totalChanges === 0;

    let summary = branch ? `Repositorio en rama '${branch}'. ` : "El repositorio no está en ninguna rama. ";
    if (isClean) {
      summary += `El árbol de trabajo está limpio.`;
    } else {
      summary += `Hay ${totalChanges} archivo${totalChanges === 1 ? "" : "s"} con cambios (${modifiedFiles.length} modificados, ${untrackedFiles.length} sin seguimiento, ${stagedFiles.length} en stage).`;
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
    await this.assertTrusted(resolved);
    const current = await this.runGit(resolved, ["branch", "--show-current"]);
    const raw = await this.runGit(resolved, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"]);
    const branches = raw.split("\n").map((l) => l.trim()).filter(Boolean);
    // A repository without commits has a current branch but no refs yet.
    if (current && !branches.includes(current)) branches.push(current);
    return { current, branches };
  }

  /**
   * Cambia de rama con `git switch`, que nunca interpreta el nombre como una carpeta ni descarta
   * cambios: si alguno se perdiera, incluso en un archivo ignorado, falla sin tocar nada.
   * Devuelve el nombre real de la rama.
   */
  async checkoutBranch(repoPath: string, branchName: string): Promise<{ branch: string; output: string }> {
    const resolved = path.resolve(repoPath);
    await this.assertTrusted(resolved, true);
    const { current, branches } = await this.listBranches(resolved);
    const branch = matchBranch(branchName, branches) ?? matchBranch(branchName, await this.remoteBranches(resolved));
    if (!branch) {
      const names = branches.slice(0, 5).join(", ") || "ninguna";
      throw new ToolError("RAMA_NO_EXISTE", `No existe la rama "${branchName}". Las que hay son: ${names}.`, { branches });
    }
    if (branch === current) return { branch, output: `Ya estabas en la rama ${branch}.` };

    await this.runGit(resolved, ["switch", "--no-overwrite-ignore", branch]);
    const now = await this.runGit(resolved, ["branch", "--show-current"]);
    if (now !== branch) throw new ToolError("GIT_ERROR", `Git no cambió a la rama ${branch}.`);
    return { branch, output: `Cambiado a la rama ${branch}` };
  }

  /** Remote branch names without the remote ("origin/dev" → "dev"). */
  private async remoteBranches(repoPath: string): Promise<string[]> {
    const raw = await this.runGit(repoPath, ["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes"]);
    return raw.split("\n").map((l) => l.trim()).filter((l) => l && l !== "HEAD");
  }

  /**
   * Descarga cambios remotos. Solo avanza la rama (--ff-only): nunca crea mezclas ni conflictos.
   */
  async pull(repoPath: string): Promise<string> {
    const resolved = path.resolve(repoPath);
    await this.assertTrusted(resolved, true);
    const head = () => this.runGit(resolved, ["rev-parse", "HEAD"]);
    const before = await head();
    await this.runGit(resolved, ["pull", "--ff-only", "--no-rebase"], NETWORK_TIMEOUT_MS);
    const after = await head();
    if (before === after) return "Ya estaba al día";
    const count = Number(await this.runGit(resolved, ["rev-list", "--count", `${before}..${after}`]));
    return count === 1 ? "Bajé 1 commit nuevo" : `Bajé ${count} commits nuevos`;
  }

  /**
   * Sugiere un mensaje de commit que solo nombra los archivos que cambiaron.
   */
  async suggestCommitMessage(repoPath: string): Promise<string> {
    const status = await this.getStatus(repoPath);
    if (status.isClean) throw new ToolError("SIN_CAMBIOS", "No hay cambios para guardar en un commit.");

    const files = [...new Set([...status.stagedFiles, ...status.modifiedFiles, ...status.untrackedFiles])];
    const every = (test: (f: string) => boolean): boolean => files.every(test);
    const type = every((f) => /\.(?:md|txt|rst)$/i.test(f) || /(?:^|\/)docs?\//i.test(f))
      ? "docs"
      : every((f) => /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\./i.test(f))
        ? "test"
        : every((f) => /(?:^|\/)config\/|\.(?:json|ya?ml|toml|ini)$|(?:^|\/)\.[^/]+$/i.test(f))
          ? "chore"
          : "feat";
    const verb = every((f) => status.untrackedFiles.includes(f)) ? "add" : "update";
    const names = files.map((f) => path.posix.basename(f.replace(/\/$/, "")));
    const shown = names.slice(0, 3).join(", ");
    return `${type}: ${verb} ${shown}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;
  }

  /**
   * Ejecuta git add, commit y opcionalmente push
   */
  async commitAndPush(
    repoPath: string,
    message: string,
    options: { push?: boolean; isSensitive?: (fullPath: string) => boolean } = {}
  ): Promise<GitCommitResult> {
    const resolved = path.resolve(repoPath);
    await this.assertTrusted(resolved, true);
    const status = await this.runGit(resolved, READ_STATUS);
    if (!status) throw new ToolError("SIN_CAMBIOS", "No hay cambios para guardar en un commit.");

    // `add -A` would also take a forgotten .env.
    const secret = parseStatus(status).included.find((f) => secretRisk(f) === "secret" || options.isSensitive?.(path.join(resolved, f)));
    if (secret) {
      throw new ToolError("ARCHIVO_SENSIBLE", `No hice el commit porque incluiría "${path.basename(secret)}", que puede tener datos privados.`);
    }

    await this.runGit(resolved, ["add", "-A"]);
    const output = await this.runGit(resolved, ["commit", "-m", message]);
    if (!options.push) return { committed: true, message, pushed: false, output };

    try {
      const pushOut = await this.runGit(resolved, ["push"], NETWORK_TIMEOUT_MS);
      return { committed: true, message, pushed: true, output: `${output}\n${pushOut}`.trim() };
    } catch (err) {
      return { committed: true, message, pushed: false, output, pushError: (err as Error).message };
    }
  }
}

/** Exact name, or the only one that differs in upper/lower case (speech does not carry it). */
function matchBranch(name: string, branches: readonly string[]): string | undefined {
  const wanted = name.trim();
  if (branches.includes(wanted)) return wanted;
  const similar = [...new Set(branches)].filter((b) => b.toLowerCase() === wanted.toLowerCase());
  return similar.length === 1 ? similar[0] : undefined;
}
