import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, default: { ...actual, spawn: spawnMock }, spawn: spawnMock };
});

import {
  WindowsIndexSearcher,
  WINDOWS_INDEX_SCRIPT,
  indexUrlToPath,
  parseIndexOutput,
  spawnPowerShellRunner,
  type PowerShellRunner,
  type PowerShellRunResult,
} from "../../src/tools/filesystem/windowsIndex.js";

const HOME = "C:\\Users\\tester";

function fakeRunner(result: PowerShellRunResult | Error) {
  const calls: Array<{ script: string; env: Record<string, string>; timeoutMs: number }> = [];
  const runner: PowerShellRunner = async (script, env, timeoutMs) => {
    calls.push({ script, env: { ...env }, timeoutMs });
    if (result instanceof Error) throw result;
    return result;
  };
  return { runner, calls };
}

function searcher(runner: PowerShellRunner, extra: { now?: () => number } = {}) {
  return new WindowsIndexSearcher({ runner, homeDir: HOME, platform: "win32", timeoutMs: 5000, ...extra });
}

const SAMPLE = JSON.stringify([
  { u: "file:C:/Users/tester/Downloads/segundo parcial quimica .pdf", m: "2026-11-10T10:00:00.0000000Z", s: 1024, t: ".pdf" },
  { u: "file:C:/Users/tester/OneDrive/Escritorio/Año Escolar/Parciales", m: "2026-11-01T10:00:00.0000000Z", s: null, t: "Directory" },
]);

describe("WindowsIndexSearcher (injected runner)", () => {
  it("maps index rows to real paths (ItemUrl), sizes, dates and folder flags", async () => {
    const { runner } = fakeRunner({ stdout: SAMPLE, exitCode: 0, timedOut: false });
    const rows = await searcher(runner).search({ terms: ["segundo", "parcial"] });
    expect(rows).toHaveLength(2);
    expect(rows![0]).toMatchObject({
      fullPath: "C:\\Users\\tester\\Downloads\\segundo parcial quimica .pdf",
      name: "segundo parcial quimica .pdf",
      isDirectory: false,
      size: 1024,
    });
    expect(rows![0]!.modifiedAt?.toISOString()).toBe("2026-11-10T10:00:00.000Z");
    expect(rows![1]).toMatchObject({ name: "Parciales", isDirectory: true });
    expect(rows![1]!.size).toBeUndefined();
  });

  it("passes user terms ONLY through env vars, never through the script text", async () => {
    const { runner, calls } = fakeRunner({ stdout: "[]", exitCode: 0, timedOut: false });
    const evil = "x'; Remove-Item C:\\ -Recurse; '";
    await searcher(runner).search({ terms: ["informe", evil], extensions: [".pdf"], scope: "C:\\Users\\tester\\Downloads", maxResults: 20 });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.script).toBe(WINDOWS_INDEX_SCRIPT);
    expect(call.script).not.toContain("informe");
    expect(call.script).not.toContain("Remove-Item");
    expect(JSON.parse(call.env.EV_FS_QUERY!)).toEqual(["informe", evil]);
    expect(JSON.parse(call.env.EV_FS_EXTS!)).toEqual([".pdf"]);
    expect(call.env.EV_FS_SCOPE).toBe("C:\\Users\\tester\\Downloads");
    expect(call.env.EV_FS_MAX).toBe("20");
    expect(call.timeoutMs).toBe(5000);
  });

  it("defaults the scope to the user's profile", async () => {
    const { runner, calls } = fakeRunner({ stdout: "[]", exitCode: 0, timedOut: false });
    await searcher(runner).search({ terms: ["nomina"] });
    expect(calls[0]!.env.EV_FS_SCOPE).toBe(HOME);
  });

  it("returns [] for an empty result set", async () => {
    const { runner } = fakeRunner({ stdout: "[]", exitCode: 0, timedOut: false });
    expect(await searcher(runner).search({ terms: ["nada"] })).toEqual([]);
  });

  it("returns null on timeout (callers fall back to the walker)", async () => {
    const { runner } = fakeRunner({ stdout: "", exitCode: null, timedOut: true });
    expect(await searcher(runner).search({ terms: ["lento"] })).toBeNull();
  });

  it("returns null on malformed output, non-zero exit or runner failure", async () => {
    expect(await searcher(fakeRunner({ stdout: "<html>oops", exitCode: 0, timedOut: false }).runner).search({ terms: ["a"] })).toBeNull();
    expect(await searcher(fakeRunner({ stdout: '"just a string"', exitCode: 0, timedOut: false }).runner).search({ terms: ["a"] })).toBeNull();
    expect(await searcher(fakeRunner({ stdout: "[]", exitCode: 1, timedOut: false }).runner).search({ terms: ["a"] })).toBeNull();
    expect(await searcher(fakeRunner(new Error("spawn failed")).runner).search({ terms: ["a"] })).toBeNull();
  });

  it("does not run PowerShell off Windows or for empty queries", async () => {
    const { runner, calls } = fakeRunner({ stdout: "[]", exitCode: 0, timedOut: false });
    const linux = new WindowsIndexSearcher({ runner, homeDir: HOME, platform: "linux" });
    expect(await linux.search({ terms: ["a"] })).toBeNull();
    expect(await searcher(runner).search({ terms: ["  "], extensions: [] })).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("backs off after repeated hard failures", async () => {
    let now = 1_000_000;
    const { runner, calls } = fakeRunner({ stdout: "", exitCode: 1, timedOut: false });
    const s = searcher(runner, { now: () => now });
    await s.search({ terms: ["a"] });
    await s.search({ terms: ["a"] });
    await s.search({ terms: ["a"] });
    expect(calls).toHaveLength(2);
    now += 11 * 60 * 1000;
    await s.search({ terms: ["a"] });
    expect(calls).toHaveLength(3);
  });
});

describe("index output helpers", () => {
  it("converts ItemUrl to a Windows path and rejects non-local URLs", () => {
    expect(indexUrlToPath("file:C:/Users/x/a b/ñ.pdf")).toBe("C:\\Users\\x\\a b\\ñ.pdf");
    expect(indexUrlToPath("file:///D:/data/x.txt")).toBe("D:\\data\\x.txt");
    expect(indexUrlToPath("mapi://{S-1-5}/inbox")).toBeUndefined();
    expect(indexUrlToPath("file://server/share/x")).toBeUndefined();
  });

  it("accepts the PowerShell 5.1 single-object form and a BOM", () => {
    const rows = parseIndexOutput('\uFEFF{"u":"file:C:/x/y.txt","m":null,"s":3,"t":".txt"}');
    expect(rows).toEqual([{ fullPath: "C:\\x\\y.txt", name: "y.txt", isDirectory: false, size: 3, itemType: ".txt" }]);
    expect(parseIndexOutput("")).toBeNull();
  });

  it("script reads terms from env, escapes quotes for SQL and strips LIKE wildcards", () => {
    expect(WINDOWS_INDEX_SCRIPT).toContain("$env:EV_FS_QUERY");
    expect(WINDOWS_INDEX_SCRIPT).toContain(`.Replace("'", "''")`);
    expect(WINDOWS_INDEX_SCRIPT).toContain("[%_\\[\\]\"*]");
    expect(WINDOWS_INDEX_SCRIPT).toContain("Search.CollatorDSO");
    expect(WINDOWS_INDEX_SCRIPT).toContain("System.ItemUrl");
  });
});

describe("spawnPowerShellRunner", () => {
  beforeEach(() => spawnMock.mockReset());

  function fakeChild(stdout: string, code: number) {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: vi.fn() });
    setImmediate(() => {
      child.stdout.emit("data", Buffer.from(stdout, "utf8"));
      child.emit("close", code);
    });
    return child;
  }

  it("spawns powershell.exe without a shell, with an encoded constant script and env payload", async () => {
    spawnMock.mockImplementation(() => fakeChild("[]", 0));
    const result = await spawnPowerShellRunner(WINDOWS_INDEX_SCRIPT, { EV_FS_QUERY: '["informe"]' }, 1000);
    expect(result).toEqual({ stdout: "[]", exitCode: 0, timedOut: false });
    const [cmd, args, opts] = spawnMock.mock.calls[0]!;
    expect(cmd).toBe("powershell.exe");
    expect(args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(Buffer.from(args[3], "base64").toString("utf16le")).toBe(WINDOWS_INDEX_SCRIPT);
    expect(opts.shell).toBe(false);
    expect(opts.env.EV_FS_QUERY).toBe('["informe"]');
  });

  it("kills the process and reports a timeout", async () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: vi.fn() });
    spawnMock.mockImplementation(() => child);
    const result = await spawnPowerShellRunner("x", {}, 10);
    expect(result.timedOut).toBe(true);
    expect(child.kill).toHaveBeenCalled();
  });
});
