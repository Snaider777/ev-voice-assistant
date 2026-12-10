import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Restricted allowlist layer §28 — never expose raw cmd/PowerShell to LLM.
 * Only controlled tools with explicit allowlists.
 *
 * Path checks, in order:
 *  1. blocked patterns on the raw string (traversal, shell metacharacters, registry, secrets);
 *  2. the path (and its real path, if it exists — defeats junctions/symlinks) must be inside an
 *     allowed root (case-insensitive on Windows);
 *  3. deny-list: protected segments BELOW the matched root (AppData, .ssh, browser "User Data"...),
 *     protected names anywhere (Login Data, Cookies, .env, ntuser.dat...), EV's own browser
 *     profile store (data\browser), and .git for read/write/copy/delete.
 */

export interface AllowlistConfig {
  allowedRoots: string[]; // absolute or relative to project
  allowedApps: string[]; // e.g. ["code", "notepad"]
  allowedScripts: string[]; // scriptIds
  blockedPatterns: RegExp[];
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
  ".npmrc",
  ".pypirc",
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

/** .git internals: no reading (may hold tokens), writing (hooks = code execution), copying or deleting. */
const GIT_PROTECTED_OPERATIONS: ReadonlySet<PathOperation> = new Set(["read", "write", "copy", "delete"]);

const IS_WINDOWS = process.platform === "win32";

function comparable(p: string): string {
  return IS_WINDOWS ? p.toLowerCase() : p;
}

function splitSegments(p: string): string[] {
  return p.split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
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

function defaultRoots(): string[] {
  const home = process.env.USERPROFILE || os.homedir();
  return [path.resolve("."), ...(home ? [home] : [])];
}

function findProtectedName(segments: readonly string[]): string | undefined {
  for (const seg of segments) {
    if (PROTECTED_NAMES.has(seg)) return seg;
    if (PROTECTED_NAME_PATTERNS.some((re) => re.test(seg))) return seg;
  }
  return undefined;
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

  constructor(cfg: Partial<AllowlistConfig> = {}) {
    // Default roots: project dir + the user's profile (NOT all of C:\Users).
    this.allowedRoots = (cfg.allowedRoots ?? defaultRoots()).map((p) => path.resolve(p));
    this.allowedApps = new Set((cfg.allowedApps ?? ["code", "notepad", "msedge", "chrome", "explorer"]).map((s) => s.toLowerCase()));
    this.allowedScripts = new Set(cfg.allowedScripts ?? ["hello", "list-files"]);
    this.blocked = cfg.blockedPatterns ?? DEFAULT_BLOCKED;
    // Custom patterns apply to every operation; only the default set is relaxed for shell-free ops.
    this.shellFreeBlocked = cfg.blockedPatterns ?? SHELL_FREE_BLOCKED;
  }

  /** Detailed check; never throws. */
  checkPath(requested: string, op?: PathOperation): PathCheckResult {
    const patterns = op ? this.shellFreeBlocked : this.blocked;
    for (const pat of patterns) {
      if (pat.test(requested)) return { allowed: false, reason: "BLOCKED_PATTERN", detail: String(pat) };
    }

    const resolved = path.resolve(requested);
    const first = this.checkResolved(resolved, op);
    if (!first.allowed) return first;

    const real = realPathOrUndefined(resolved);
    if (real && comparable(real) !== comparable(resolved)) return this.checkResolved(real, op);
    return first;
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
      const realRoot = realPathOrUndefined(root);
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

    const roots = this.rootsFor(target);
    if (roots.length === 0) return { allowed: false, reason: "OUTSIDE_ROOTS" };

    // Segment rules apply below the root: an explicitly configured root (e.g. a temp dir
    // inside AppData) stays usable, but the default profile root never exposes AppData.
    let lastDenial: string | undefined;
    for (const root of roots) {
      const denied = findProtectedSegment(splitSegments(path.relative(root, target)), op);
      if (!denied) return { allowed: true };
      lastDenial = denied;
    }
    return { allowed: false, reason: "PROTECTED_PATH", detail: lastDenial };
  }
}
