import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Restricted allowlist layer §28 — never expose raw cmd/PowerShell to LLM.
 * Only controlled tools with explicit allowlists.
 *
 * Path checks, in order:
 *  1. blocked patterns on the raw string and on its real path (traversal, shell metacharacters, registry, secrets);
 *  2. the path and its real path must be inside an allowed root (case-insensitive on Windows).
 *     For a path that does not exist yet, the real path of its nearest existing folder is used,
 *     so junctions, symlinks and 8.3 names cannot redirect a write;
 *  3. deny-list: protected segments BELOW the matched root (AppData, .ssh, browser "User Data"...),
 *     dot files and folders of the user's home (.codex, .claude.json...), protected names anywhere
 *     (Login Data, Cookies, .env, ntuser.dat...), EV's own private stores (data\, config\local.json)
 *     and .git for read/write/copy/delete.
 *
 * A path outside the roots is refused before the disk is touched. Callers must check first and only
 * then ask whether the file exists: for \\server\share that question already contacts another computer.
 */

export interface AllowlistConfig {
  allowedRoots: string[]; // absolute or relative to project
  allowedApps: string[]; // e.g. ["code", "notepad"]
  allowedScripts: string[]; // scriptIds
  blockedPatterns: RegExp[];
  /** EV's project folder; its private stores are never accessible. Defaults to the working and install folders. */
  evRoot: string;
  /** Extra private locations, e.g. a memory folder configured outside data\. */
  privatePaths: string[];
}

/**
 * What the caller will do with the path. Callers that pass an operation promise they never hand
 * the path to a shell (fs APIs or spawn with shell:false), so '&' and '$' — legal in Windows
 * file names — are accepted for them. Calls WITHOUT an operation keep the strict legacy checks.
 */
export type PathOperation = "read" | "list" | "open" | "write" | "copy" | "delete";

export interface PathCheckResult {
  allowed: boolean;
  reason?: "BLOCKED_PATTERN" | "OUTSIDE_ROOTS" | "PROTECTED_PATH";
  detail?: string;
}

/** Strict legacy set, used when no operation is given (callers may still use a shell). */
export const DEFAULT_BLOCKED: RegExp[] = [
  /\.\.(?:\/|\\)/, // path traversal
  /[<>|&;`$]/, // shell injection
  /HKLM|HKCU|registry/i,
  /credential|password|token/i,
];

/** For shell-free operations: same as DEFAULT_BLOCKED but allows '&' and '$' in file names. */
export const SHELL_FREE_BLOCKED: RegExp[] = [
  /\.\.(?:\/|\\)/, // path traversal
  /[<>|;`]/, // still never valid/needed in paths EV opens
  /[\u0000-\u001f]/, // control characters
  /HKLM|HKCU|registry/i,
  /credential|password|token/i,
];

/** Directory/file names never accessible below an allowed root. Lowercase. */
export const PROTECTED_SEGMENTS: ReadonlySet<string> = new Set([
  "appdata",
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  "user data", // Chromium/Edge/Brave profile stores
]);

/** Names denied anywhere in the path (credential/browser/secret stores). Lowercase. */
export const PROTECTED_NAMES: ReadonlySet<string> = new Set([
  "login data",
  "login data-journal",
  "cookies",
  "cookies-journal",
  "local state",
  "web data",
  ".git-credentials",
  ".netrc",
  "_netrc",
  ".npmrc",
  ".pypirc",
  "auth.json",
  "oauth_creds.json",
]);

const PROTECTED_NAME_PATTERNS: readonly RegExp[] = [
  /^ntuser\./i, // ntuser.dat, ntuser.dat.log1, ntuser.ini
  /^\.env(?:\.(?!example$|sample$|template$)[^.]+)*$/i, // .env, .env.local — not .env.example
];

/** Consecutive segments denied anywhere (EV's isolated browser profiles, §25). */
const PROTECTED_SEQUENCES: ReadonlyArray<readonly string[]> = [
  ["data", "browser"],
  ["data", "browser-profile"],
];

/** Stores inside data\ that no root can open: every user's memory, voice profiles, session token, browser profiles. */
const PRIVATE_STORES = ["memory", "speaker", "runtime", "browser", "browser-profile"] as const;

/** Folder this file is installed in (src/security or dist/security → project folder). */
const INSTALL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** .git internals: no reading (may hold tokens), writing (hooks = code execution), copying or deleting. */
const GIT_PROTECTED_OPERATIONS: ReadonlySet<PathOperation> = new Set(["read", "write", "copy", "delete"]);

const IS_WINDOWS = process.platform === "win32";

function comparable(p: string): string {
  return IS_WINDOWS ? p.toLowerCase() : p;
}

/** Windows ignores trailing dots and spaces ("data." is "data"), so the rules must ignore them too. */
function trimSegment(segment: string): string {
  return IS_WINDOWS ? segment.replace(/(?<![. ])[. ]+$/, "") || segment : segment;
}

function splitSegments(p: string): string[] {
  return p.split(/[\\/]+/).filter(Boolean).map((s) => trimSegment(s).toLowerCase());
}

function cleanPath(p: string): string {
  return p.split(path.sep).map(trimSegment).join(path.sep);
}

function isWithin(target: string, root: string): boolean {
  const t = comparable(target);
  const r = comparable(root);
  if (t === r) return true;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return t.startsWith(prefix);
}

function realPathOrUndefined(p: string): string | undefined {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
}

/**
 * Real location of a path, also when it does not exist yet: resolves the nearest existing folder
 * and appends the missing part. Returns null if something exists but cannot be resolved (broken
 * link, no access), because writing there could land anywhere.
 */
function realTarget(target: string): string | null {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    const real = realPathOrUndefined(current);
    if (real) return path.join(real, ...missing);
    try {
      fs.lstatSync(current);
      return null;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    }
    const parent = path.dirname(current);
    if (parent === current) return target;
    missing.unshift(path.basename(current));
    current = parent;
  }
}

function withRealPath(p: string): string[] {
  const real = realPathOrUndefined(p);
  return real && comparable(real) !== comparable(p) ? [p, real] : [p];
}

function userHome(): string {
  return process.env.USERPROFILE || os.homedir();
}

function defaultRoots(): string[] {
  const home = userHome();
  return [path.resolve("."), ...(home ? [home] : [])];
}

function findProtectedName(segments: readonly string[]): string | undefined {
  for (const seg of segments) {
    if (PROTECTED_NAMES.has(seg)) return seg;
    if (PROTECTED_NAME_PATTERNS.some((re) => re.test(seg))) return seg;
  }
  return undefined;
}

/** True for a file name that always holds secrets (.env, .npmrc, auth.json), in any folder. */
export function isProtectedName(name: string): boolean {
  return findProtectedName(splitSegments(name)) !== undefined;
}

function findProtectedSequence(segments: readonly string[]): string | undefined {
  for (const seq of PROTECTED_SEQUENCES) {
    for (let i = 0; i + seq.length <= segments.length; i++) {
      if (seq.every((s, j) => segments[i + j] === s)) return seq.join(path.sep);
    }
  }
  return undefined;
}

function findProtectedSegment(segments: readonly string[], op?: PathOperation): string | undefined {
  for (const seg of segments) {
    if (PROTECTED_SEGMENTS.has(seg)) return seg;
    if (seg === ".git" && op && GIT_PROTECTED_OPERATIONS.has(op)) return seg;
  }
  return undefined;
}

export class Allowlist {
  private allowedRoots: string[];
  private allowedApps: Set<string>;
  private allowedScripts: Set<string>;
  private blocked: RegExp[];
  private shellFreeBlocked: RegExp[];
  private privateDirs: string[];
  private dataDirs: string[];
  private configDirs: string[];
  private homeDirs: string[];

  /** A plain list is taken as the allowed roots. */
  constructor(config: Partial<AllowlistConfig> | string[] = {}) {
    const cfg: Partial<AllowlistConfig> = Array.isArray(config) ? { allowedRoots: config } : config;
    // Default roots: project dir + the user's profile (NOT all of C:\Users).
    this.allowedRoots = (cfg.allowedRoots ?? defaultRoots()).map((p) => path.resolve(p));
    this.allowedApps = new Set((cfg.allowedApps ?? ["code", "notepad", "msedge", "chrome", "explorer"]).map((s) => s.toLowerCase()));
    this.allowedScripts = new Set(cfg.allowedScripts ?? ["hello", "list-files"]);
    this.blocked = cfg.blockedPatterns ?? DEFAULT_BLOCKED;
    // Custom patterns apply to every operation; only the default set is relaxed for shell-free ops.
    this.shellFreeBlocked = cfg.blockedPatterns ?? SHELL_FREE_BLOCKED;

    const evRoots = [...new Set(cfg.evRoot ? [path.resolve(cfg.evRoot)] : [path.resolve("."), INSTALL_ROOT])].flatMap(withRealPath);
    this.dataDirs = evRoots.flatMap((root) => withRealPath(path.join(root, "data")));
    this.configDirs = evRoots.flatMap((root) => withRealPath(path.join(root, "config")));
    this.homeDirs = withRealPath(path.resolve(userHome()));
    this.privateDirs = [
      ...this.dataDirs.flatMap((dir) => PRIVATE_STORES.map((store) => path.join(dir, store))),
      ...(cfg.privatePaths ?? []).map((p) => path.resolve(p)).flatMap(withRealPath),
    ];
  }

  /** Detailed check; never throws. */
  checkPath(requested: string, op?: PathOperation): PathCheckResult {
    const blocked = this.checkPatterns(requested, op);
    if (blocked) return blocked;

    const resolved = path.resolve(requested);
    // "file.txt::$DATA" reaches the same file under a name the rules below would not recognize.
    if (IS_WINDOWS && resolved.replace(/^[a-z]:/i, "").includes(":")) {
      return { allowed: false, reason: "BLOCKED_PATTERN", detail: "NTFS stream" };
    }
    const first = this.checkResolved(resolved, op);
    if (!first.allowed) return first;

    const real = realTarget(resolved);
    if (real === null) return { allowed: false, reason: "OUTSIDE_ROOTS", detail: "unresolvable link" };
    // A short 8.3 name or a link must not hide a name that would be refused if written in full.
    if (comparable(real) !== comparable(resolved)) return this.checkPatterns(real, op) ?? this.checkResolved(real, op);
    return first;
  }

  private checkPatterns(target: string, op?: PathOperation): PathCheckResult | undefined {
    const pattern = (op ? this.shellFreeBlocked : this.blocked).find((pat) => pat.test(target));
    return pattern && { allowed: false, reason: "BLOCKED_PATTERN", detail: String(pattern) };
  }

  isPathAllowed(requested: string, op?: PathOperation): boolean {
    return this.checkPath(requested, op).allowed;
  }

  isAppAllowed(appName: string): boolean {
    return this.allowedApps.has(appName.toLowerCase());
  }

  isScriptAllowed(scriptId: string): boolean {
    return this.allowedScripts.has(scriptId);
  }

  /** Throws `PATH_NOT_ALLOWED: ...` (every denial kind keeps this prefix for compatibility). */
  assertPathAllowed(p: string, op?: PathOperation): void {
    const result = this.checkPath(p, op);
    if (result.allowed) return;
    if (result.reason === "PROTECTED_PATH") {
      throw new Error(`PATH_NOT_ALLOWED: ${p} es una ruta protegida (${result.detail})`);
    }
    if (result.reason === "BLOCKED_PATTERN") {
      throw new Error(`PATH_NOT_ALLOWED: ${p} contiene un patrón bloqueado (BLOCKED_PATTERN ${result.detail})`);
    }
    throw new Error(`PATH_NOT_ALLOWED: ${p} fuera de raíces permitidas`);
  }

  assertAppAllowed(app: string): void {
    if (!this.isAppAllowed(app)) throw new Error(`APP_NOT_ALLOWED: ${app} no está en allowlist`);
  }

  assertScriptAllowed(id: string): void {
    if (!this.isScriptAllowed(id)) throw new Error(`SCRIPT_NOT_ALLOWED: ${id} no está en allowlist`);
  }

  getAllowedRoots(): string[] {
    return [...this.allowedRoots];
  }
  getAllowedApps(): string[] {
    return [...this.allowedApps];
  }

  /** Roots containing the target (also matching each root's real path, e.g. 8.3 temp dirs). */
  private rootsFor(target: string): string[] {
    const roots: string[] = [];
    for (const root of this.allowedRoots) {
      if (isWithin(target, root)) roots.push(root);
      // A root that does not exist yet may still sit below a short name or a link
      const realRoot = realTarget(root);
      if (realRoot && comparable(realRoot) !== comparable(root) && isWithin(target, realRoot)) roots.push(realRoot);
    }
    return roots;
  }

  private checkResolved(target: string, op?: PathOperation): PathCheckResult {
    const allSegments = splitSegments(target);
    const protectedName = findProtectedName(allSegments);
    if (protectedName) return { allowed: false, reason: "PROTECTED_PATH", detail: protectedName };
    const sequence = findProtectedSequence(allSegments);
    if (sequence) return { allowed: false, reason: "PROTECTED_PATH", detail: sequence };

    const privateStore = this.findPrivateStore(target);
    if (privateStore) return { allowed: false, reason: "PROTECTED_PATH", detail: privateStore };

    const roots = this.rootsFor(target);
    if (roots.length === 0) return { allowed: false, reason: "OUTSIDE_ROOTS" };

    // Segment rules apply below the root: an explicitly configured root (e.g. a temp dir
    // inside AppData) stays usable, but the default profile root never exposes AppData.
    let lastDenial: string | undefined;
    for (const root of roots) {
      const denied =
        findProtectedSegment(splitSegments(path.relative(root, target)), op) ?? this.findHomeDotEntry(target, root) ?? this.findDataDir(target, root);
      if (!denied) return { allowed: true };
      lastDenial = denied;
    }
    return { allowed: false, reason: "PROTECTED_PATH", detail: lastDenial };
  }

  /**
   * Programs keep their sessions and keys in dot files and folders of the user's home (.codex, .claude.json).
   * Only there: .vscode or .github inside a project are ordinary folders.
   */
  private findHomeDotEntry(target: string, root: string): string | undefined {
    const home = this.homeDirs.find((dir) => isWithin(target, dir) && isWithin(dir, root));
    const first = home && splitSegments(path.relative(home, target))[0];
    return first?.startsWith(".") ? first : undefined;
  }

  /** EV's private stores, denied to every user and for every operation (§12, §54). */
  private findPrivateStore(target: string): string | undefined {
    const clean = cleanPath(target);
    if (this.privateDirs.some((dir) => isWithin(clean, dir))) return "datos privados de EV";
    const isLocalConfig = /^(?:.+\.)?local\.json$/i.test(path.basename(clean));
    if (isLocalConfig && this.configDirs.some((dir) => isWithin(clean, dir))) return "configuración privada de EV";
    return undefined;
  }

  /** The rest of data\ is closed too, unless a root was explicitly configured inside it. */
  private findDataDir(target: string, root: string): string | undefined {
    const clean = cleanPath(target);
    const dir = this.dataDirs.find((d) => isWithin(clean, d));
    return dir && !this.dataDirs.some((d) => isWithin(root, d)) ? "datos de EV" : undefined;
  }
}
