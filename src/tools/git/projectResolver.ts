/** Finds the folder of a project named by voice ("abre el proyecto Portafolio en Visual Studio Code"). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Allowlist } from "../../security/allowlist.js";
import { normalizeString } from "../filesystem/fuzzy.js";
import { assertAllowed, ToolError } from "../filesystem/toolError.js";
import { matchFolderAlias, resolveFolderAlias } from "../filesystem/userFolders.js";

export interface ProjectResolverOptions {
  /** Folders that contain projects (config.antigravity.projectRoots). Defaults to the usual ones. */
  projectRoots?: string[];
  homeDir?: string;
  /** EV's own folder; its neighbours are also projects. */
  cwd?: string;
}

const NOT_PROJECTS = new Set(["node_modules", "dist", "appdata"]);

function compact(name: string): string {
  return normalizeString(name).replace(/[\s._-]+/g, "");
}

export class ProjectResolver {
  private readonly cwd: string;
  private readonly home: string;
  private readonly roots: string[];

  constructor(
    private readonly allowlist: Allowlist,
    options: ProjectResolverOptions = {},
  ) {
    this.cwd = path.resolve(options.cwd ?? ".");
    this.home = options.homeDir ?? os.homedir();
    const configured = (options.projectRoots ?? []).map((r) => path.resolve(r.replace(/^~(?=$|[\\/])/, this.home)));
    const ctx = { homeDir: this.home, projectRoot: this.cwd };
    const usual = [
      resolveFolderAlias("escritorio", ctx),
      resolveFolderAlias("documentos", ctx),
      path.join(this.home, "dev"),
      path.join(this.home, "source", "repos"),
    ].filter((p): p is string => p !== undefined);
    this.roots = [path.dirname(this.cwd), ...(configured.length > 0 ? configured : usual)];
  }

  /** Existing file or folder. Never creates anything. */
  resolve(requested: string): string {
    const text = requested.trim().replace(/^["']+|["']+$/g, "");
    if (path.isAbsolute(text) || /[\\/]/.test(text) || /^\.+$/.test(text)) {
      const literal = path.resolve(this.cwd, text);
      assertAllowed(this.allowlist, literal, "open"); // before touching the disk: it may be another computer
      if (!fs.existsSync(literal)) throw new ToolError("PROYECTO_NO_EXISTE", `No encontré "${text}".`);
      return literal;
    }
    const alias = matchFolderAlias(text);
    const aliasDir = alias && resolveFolderAlias(alias, { homeDir: this.home, projectRoot: this.cwd });
    if (aliasDir) return aliasDir;

    const wanted = compact(text);
    const projects = this.list();
    const exact = projects.filter((p) => compact(path.basename(p)) === wanted);
    const matches = exact.length > 0 ? exact : projects.filter((p) => wanted.length >= 3 && compact(path.basename(p)).includes(wanted));
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      const places = matches.slice(0, 4).join(", ");
      throw new ToolError("PROYECTO_AMBIGUO", `Hay varios proyectos que se llaman así: ${places}. Dime cuál.`, { matches });
    }
    throw new ToolError("PROYECTO_NO_EXISTE", `No encontré ningún proyecto llamado "${text}".`);
  }

  private list(): string[] {
    const found = new Map<string, string>();
    for (const root of this.roots) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue; // The folder does not exist on this machine
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || NOT_PROJECTS.has(entry.name.toLowerCase())) continue;
        const full = path.join(root, entry.name);
        found.set(full.toLowerCase(), full);
      }
    }
    return [...found.values()];
  }
}
