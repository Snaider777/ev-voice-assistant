import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Never open real windows, even if a check regresses.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const mocked = { ...actual, spawn: () => ({ on: () => {}, unref: () => {}, pid: 1 }) };
  return { ...mocked, default: mocked };
});

import { Allowlist } from "../../src/security/allowlist.js";
import { createAntigravityTools } from "../../src/tools/antigravity/tools.js";
import { createFilesystemTools } from "../../src/tools/filesystem/tools.js";
import { createGitTools } from "../../src/tools/git/tools.js";
import type { EVTool } from "../../src/tools/types.js";

const NETWORK = /^[\\/]{2}/;

/** Asking Windows about \\server\share already connects to that computer, so the check must come first. */
describe.runIf(process.platform === "win32")("no tool touches another computer before the path is checked", () => {
  let home: string;
  let touched: string[];
  let tools: Record<string, EVTool>;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ev-net-"));
    fs.mkdirSync(path.join(home, "Documents"));
    fs.writeFileSync(path.join(home, "Documents", "notas.txt"), "x");
    const allowlist = new Allowlist({ allowedRoots: [home], evRoot: home });
    tools = {
      ...createFilesystemTools(allowlist, { homeDir: home, projectRoot: home, platform: "win32" }),
      ...createGitTools(allowlist, { cwd: home, homeDir: home, projectRoots: [home] }),
      ...createAntigravityTools(allowlist, { brainPath: home, projectRoots: [home] }),
    };

    // Recorded and answered here: these paths never reach Windows.
    touched = [];
    const guard = (owner: object, name: string, missing: () => unknown) => {
      const real = (owner as Record<string, (...args: unknown[]) => unknown>)[name]!;
      vi.spyOn(owner as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation((...args) => {
        if (!NETWORK.test(String(args[0]))) return real.apply(owner, args);
        touched.push(`${name} ${String(args[0])}`);
        return missing();
      });
    };
    const notFound = () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    };
    guard(fs, "existsSync", () => false);
    for (const name of ["statSync", "lstatSync", "readdirSync", "readFileSync"]) guard(fs, name, notFound);
    guard(fs.realpathSync, "native", notFound);
    for (const name of ["stat", "readdir", "open", "readFile", "mkdir"]) guard(fs.promises, name, async () => notFound());
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each(["\\\\evil.example\\share\\x", "//evil.example/share/x", "\\\\?\\UNC\\evil.example\\share\\x"])("%s", async (target) => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["search_files_fuzzy", { query: "notas", dir: target }],
      ["search_files", { dir: target }],
      ["list_directory_guided", { dir: target }],
      ["read_file", { path: target }],
      ["open_file", { path: target }],
      ["reveal_in_explorer", { path: target }],
      ["open_user_folder", { folder: target }],
      ["create_file", { path: target }],
      ["copy_file", { from: "notas.txt", to: target }],
      ["rename_file", { from: "notas.txt", to: target }],
      ["delete_file", { path: target }],
      ["list_git_repos", { baseDir: target }],
      ["git_status", { repoPath: target }],
      ["git_branches", { repoPath: target }],
      ["git_suggest_commit", { repoPath: target }],
      ["git_commit", { repoPath: target, message: "x" }],
      ["git_checkout", { repoPath: target, branch: "main" }],
      ["git_pull", { repoPath: target }],
      ["open_in_vscode", { path: target }],
      ["open_antigravity_project", { projectPath: target }],
    ];
    for (const [name, input] of calls) {
      const tool = tools[name]!;
      tool.confirmation?.(input);
      const res = await tool.execute(input);
      if (name === "search_files_fuzzy") expect(res).toMatchObject({ success: true, data: { results: [] } });
      else expect(res, name).toMatchObject({ success: false, error: { code: "PATH_NOT_ALLOWED" } });
      expect(touched, name).toEqual([]);
    }
  });

  it("still searches by name when the spoken words include a blocked one", async () => {
    expect(await tools.open_file!.execute({ path: "notas token" })).toMatchObject({
      success: true,
      data: { path: path.join(home, "Documents", "notas.txt") },
    });
  });
});
