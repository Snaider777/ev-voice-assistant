/**
 * What a repository would make git do. The folder may be a stranger's project downloaded with its .git, and git obeys
 * the settings, the hooks and the paths it finds there. The files are read here, without git.
 */
import fs from "node:fs";
import path from "node:path";
import { ToolError } from "../filesystem/toolError.js";

/** Shows the settings of every file with its scope, without following `include.path`. It only reads. */
export const READ_SETTINGS = ["config", "--list", "--show-scope", "--no-includes", "-z"];

/**
 * Settings whose value is a program, or another file with more settings. They are in .git/config, so they arrive with a
 * project downloaded as a ZIP, and `git status` is enough to run some of them. A name may contain any character ("s").
 */
const RUNS_PROGRAM = new RegExp(
  [
    String.raw`^(?!alias\.).+\.(?:clean|smudge|process|command|textconv|external|driver|program|defaultkeycommand|helper|askpass|sshcommand|gitproxy|alternaterefscommand|recentobjectshook|uploadpack|receivepack|vcs)$`,
    String.raw`^include(?:if\..+)?\.path$`,
    String.raw`^protocol\.(?:ext\.)?allow$`,
    String.raw`^lfs\.customtransfer\..+\.path$`,
  ].join("|"),
  "is",
);
/** The address of a remote may be a network folder: it is only used when the user asks to download or upload. */
const REMOTE_ADDRESS = /^(?:remote|url|submodule|branch)\./;

/** \\server\share, also after what git accepts before a path: ":(optional)" or a scheme such as "files://". */
function isNetworkPath(target: string): boolean {
  return /^(?::\(optional\)|[a-z]+:\/\/)?[\\/]{2,}[^\\/]/i.test(target);
}

/** Text of a file, or nothing when it is missing or is a folder. */
function read(...parts: string[]): string {
  try {
    return fs.readFileSync(path.join(...parts), "utf8");
  } catch {
    return "";
  }
}

function entries(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** The folder and the ones that contain it: git looks for the repository in all of them. */
function upwards(repoPath: string): string[] {
  let dir = repoPath;
  try {
    dir = fs.realpathSync.native(repoPath); // where git goes when the folder is a link
  } catch {
    // git will say that it does not exist
  }
  const all = [dir];
  while (path.dirname(dir) !== dir) all.push((dir = path.dirname(dir)));
  return all;
}

/** What a file that leads to another folder says: a .git file (worktrees and submodules), "commondir" or "alternates". */
function pointers(...file: string[]): string[] {
  return read(...file)
    .replace(/^gitdir:/, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function refuse(repoPath: string, reason: string, details?: unknown): never {
  throw new ToolError(
    "REPOSITORIO_CON_COMANDOS",
    `No usé Git en "${path.basename(repoPath)}" porque su configuración ${reason}. Si confías en ese proyecto, hazlo desde la terminal.`,
    details,
  );
}

/** Refuses a repository that keeps a part in another computer: git would connect as soon as it starts, whatever the command. */
export function assertLocal(repoPath: string): void {
  const all = upwards(repoPath);
  if (isNetworkPath(all[0] ?? repoPath)) return; // a folder of the user in a network drive
  if (all.some(networkCheck())) refuse(repoPath, "usa archivos de otra computadora");
}

/** Whether git, on reaching a folder, would go on in another computer. */
function networkCheck(): (dir: string) => boolean {
  const seen = new Set<string>();
  const leavesThisPc = (dir: string): boolean => {
    if (seen.has(dir)) return false;
    seen.add(dir);
    const follow = (base: string, file: string) =>
      // Git also accepts a path in quotes with escaped characters, and never writes it.
      pointers(dir, file).some((target) => isNetworkPath(target) || target.startsWith('"') || leavesThisPc(path.resolve(dir, base, target)));
    return follow(".", ".git") || follow(".", "commondir") || follow("objects", "objects/info/alternates") || follow(".", "info/alternates");
  };
  return (dir) => leavesThisPc(dir) || leavesThisPc(path.join(dir, ".git"));
}

/** Folders between two pauses of the walk below. */
const WALK_STEP = 200;

/**
 * Same check for the folders inside the project: looking for changes, git opens every repository it finds there.
 * It is a generator so that who calls decides how long to wait and when to let EV do other things.
 * `ignored` says which of the given folders git will not enter; it is asked only about node_modules, by far the largest.
 */
export function* checkNested(repoPath: string, ignored: (dirs: string[]) => Set<string>): Generator<void, void, void> {
  const [start = repoPath] = upwards(repoPath);
  if (isNetworkPath(start)) return;
  const leaves = networkCheck();
  const root = findRepository(start)?.project ?? start;
  const packages: string[] = [];
  let visited = 0;
  const walk = function* (pending: string[], skipPackages: boolean): Generator<void, void, void> {
    for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
      const inside = entries(dir);
      if (dir !== root && inside.some((e) => e.name.toLowerCase() === ".git") && leaves(dir)) refuse(repoPath, "usa archivos de otra computadora");
      for (const entry of inside) {
        if (!entry.isDirectory() || entry.name.toLowerCase() === ".git") continue; // git does not follow links
        (skipPackages && entry.name === "node_modules" ? packages : pending).push(path.join(dir, entry.name));
      }
      if (++visited % WALK_STEP === 0) yield;
    }
  };
  yield* walk([root], true);
  if (packages.length === 0) return;
  const skipped = ignored(packages);
  yield* walk(packages.filter((dir) => !skipped.has(dir)), false);
}

function isGitFolder(dir: string): boolean {
  return fs.existsSync(path.join(dir, "HEAD")) && ["objects", "commondir"].some((name) => fs.existsSync(path.join(dir, name)));
}

/** The folder of the project and the one where git keeps its data. Undefined when it is not a repository. */
function findRepository(repoPath: string): { project: string; data: string } | undefined {
  for (const project of upwards(repoPath)) {
    const data = path.resolve(project, pointers(project, ".git")[0] ?? ".git");
    if (isNetworkPath(data) && !isNetworkPath(project)) return undefined;
    if (isGitFolder(data)) return { project, data };
    if (isGitFolder(project)) return { project, data: project };
  }
  return undefined;
}

/** Settings that come with the repository. Expects the output of READ_SETTINGS. */
function ownSettings(output: string): Array<[key: string, value: string]> {
  const fields = output.split("\0");
  const own: Array<[string, string]> = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i] !== "local" && fields[i] !== "worktree") continue; // the user's own settings
    const [key = "", ...value] = fields[i + 1]!.split("\n");
    own.push([key, value.join("\n")]);
  }
  return own;
}

/** Empty (turned off), Git LFS as it installs itself, or the name of a credential helper that comes with Git. */
function isUsualValue(key: string, value: string): boolean {
  if (value === "") return true;
  if (/^filter\.lfs\./.test(key)) return /^git-lfs (?:(?:clean|smudge(?: --skip)?) -- %f|filter-process(?: --skip)?)$/.test(value);
  return /^credential\..*helper$/s.test(key) && /^[\w-]+$/.test(value);
}

/** True when the files of the project would be those of another folder. */
function takesOtherFolder(repoPath: string, worktree: string): boolean {
  const found = findRepository(repoPath);
  if (!found || /[\\/]\.git[\\/]/.test(found.project)) return false; // where git keeps a submodule: the project is elsewhere
  return path.relative(found.project, path.resolve(found.data, worktree)) !== "";
}

/** Refuses a repository whose settings would start a program, contact another computer or take the files of another folder. */
export function assertHarmless(repoPath: string, settings: string): void {
  for (const [key, value] of ownSettings(settings)) {
    if (RUNS_PROGRAM.test(key) && !isUsualValue(key, value)) refuse(repoPath, "puede ejecutar programas en tu PC", { setting: key });
    if (!REMOTE_ADDRESS.test(key) && isNetworkPath(value)) refuse(repoPath, "usa archivos de otra computadora", { setting: key });
    if (key === "core.worktree" && takesOtherFolder(repoPath, value)) refuse(repoPath, "usa los archivos de otra carpeta", { setting: key });
  }
}

/** Folders where git keeps the submodules, also those of other branches: switching or downloading brings them back. */
export function submoduleFolders(repoPath: string): string[] {
  const inside = (dir: string): string[] =>
    entries(dir)
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dir, entry.name))
      .flatMap((sub) => (isGitFolder(sub) ? [sub, ...inside(path.join(sub, "modules"))] : inside(sub)));
  const found = findRepository(repoPath);
  return found ? inside(path.join(found.data, "modules")) : [];
}

/** True when the repository has hooks: programs of its own that run when saving, switching, downloading or uploading. */
export function hasHooks(repoPath: string): boolean {
  assertLocal(repoPath);
  const found = findRepository(repoPath);
  if (!found) return false;
  const shared = path.resolve(found.data, pointers(found.data, "commondir")[0] ?? ".");
  return (
    entries(path.join(shared, "hooks")).some((entry) => !entry.name.endsWith(".sample")) ||
    // Another folder for them, which may not exist until the download brings it.
    [read(shared, "config"), read(found.data, "config.worktree")].some((text) => /hookspath/i.test(text))
  );
}

/** True when uploading ends in a folder with hooks: with no server in between, they run in this PC. */
export function uploadsToHooks(repoPath: string, settings: string): boolean {
  const project = findRepository(repoPath)?.project ?? repoPath;
  const isFolder = (address: string) => /^(?:[a-z]:[\\/]|[.\\/]|[^:]*$)/i.test(address);
  return ownSettings(settings).some(([key, value]) => {
    const replacement = /^url\.(.*)\.(?:push)?insteadof$/s.exec(key)?.[1];
    const address = replacement ?? (/^remote\..*\.(?:push)?url$/s.test(key) ? value : undefined);
    if (address === undefined) return false;
    if (address.startsWith("file:") || isNetworkPath(address)) return true; // not worth connecting only to look
    return isFolder(address) && (replacement !== undefined || hasHooks(path.resolve(project, address)));
  });
}

/** Current branch, read from the files. */
export function readBranch(repoPath: string): string | undefined {
  const data = findRepository(repoPath)?.data;
  const branch = data && /^ref: refs\/heads\/(.+)$/m.exec(read(data, "HEAD"))?.[1];
  return branch === ".invalid" ? undefined : branch; // what the "reftable" format writes there
}
