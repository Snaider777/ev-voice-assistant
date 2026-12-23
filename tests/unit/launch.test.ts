import { describe, it, expect } from "vitest";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { launchDetached, findVSCodeExecutable } from "../../src/tools/system/launch.js";
import { VSCodeLauncher } from "../../src/tools/git/vscodeLauncher.js";
import { AntigravityController } from "../../src/tools/antigravity/controller.js";
import { Allowlist } from "../../src/security/allowlist.js";
import { createFakeSpawn } from "../helpers/fakeSpawn.js";

describe("launching desktop apps without a shell (§28)", () => {
  it("passes the path as one argument and never enables the shell", async () => {
    const fake = createFakeSpawn();
    const ok = await launchDetached("C:\\Apps\\Code.exe", ["--new-window", "C:\\x & calc.exe"], fake.spawnImpl);
    expect(ok).toBe(true);
    expect(fake.calls[0]!.args).toEqual(["--new-window", "C:\\x & calc.exe"]);
    expect(fake.calls[0]!.options["shell"]).toBe(false);
  });

  it("only keeps hand-made quotes when asked", async () => {
    const fake = createFakeSpawn();
    await launchDetached("explorer.exe", ['"C:\\a, b"'], fake.spawnImpl, { verbatim: true });
    await launchDetached("explorer.exe", ["C:\\a"], fake.spawnImpl);
    expect(fake.calls.map((c) => c.options["windowsVerbatimArguments"])).toEqual([true, false]);
  });

  it("reports false when the program does not exist", async () => {
    const fake = createFakeSpawn({ fail: true });
    expect(await launchDetached("no-existe.exe", [], fake.spawnImpl)).toBe(false);
  });

  it("finds Code.exe next to the code.cmd in PATH", () => {
    const bin = path.join("C:\\VSCode", "bin");
    const exe = path.resolve("C:\\VSCode", "Code.exe");
    const existing = new Set([path.join(bin, "code.cmd"), exe]);
    expect(findVSCodeExecutable({ PATH: `C:\\Windows${path.delimiter}${bin}` }, (p) => existing.has(p))).toBe(exe);
    expect(findVSCodeExecutable({ PATH: "" }, () => false)).toBeNull();
  });

  it("VS Code and Antigravity launchers use the injected spawn", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-launch-"));
    const allowlist = new Allowlist({ allowedRoots: [dir] });
    const vs = createFakeSpawn();
    const res = await new VSCodeLauncher("C:\\VSCode\\Code.exe", vs.spawnImpl).open(dir, allowlist);
    expect(res.launched).toBe(true);
    expect(vs.calls[0]!.command).toBe("C:\\VSCode\\Code.exe");
    expect(vs.calls[0]!.args).toEqual(["--new-window", path.resolve(dir)]);

    const ag = createFakeSpawn({ fail: true });
    const agRes = await new AntigravityController("Antigravity.exe", ag.spawnImpl).openProject(dir, { allowlist });
    expect(agRes.launched).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
