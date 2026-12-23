import { describe, it, expect } from "vitest";
import { Allowlist } from "../../src/security/allowlist.js";
import { createFilesystemTools } from "../../src/tools/filesystem/tools.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("Allowlist §28", () => {
  it("blocks path traversal and shell injection", () => {
    const al = new Allowlist({ allowedRoots: [path.resolve("./data")] });
    expect(al.isPathAllowed("./data/file.txt")).toBe(true);
    expect(al.isPathAllowed("../etc/passwd")).toBe(false);
    expect(al.isPathAllowed("./data/../etc/passwd")).toBe(false);
    expect(al.isPathAllowed("./data/file; rm -rf")).toBe(false);
    expect(al.isPathAllowed("./data/HKLM")).toBe(false);
  });

  it("allows app allowlist", () => {
    const al = new Allowlist();
    expect(al.isAppAllowed("code")).toBe(true);
    expect(al.isAppAllowed("notepad")).toBe(true);
    expect(al.isAppAllowed("cmd")).toBe(false);
    expect(al.isAppAllowed("powershell")).toBe(false);
  });
});

describe("Filesystem tools §28", () => {
  it("create/read/list isolated", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ev-fs-"));
    const al = new Allowlist({ allowedRoots: [tmp] });
    const tools = createFilesystemTools(al);
    const p = path.join(tmp, "notas.txt");
    const create = await tools["create_file"]!.execute({ path: p, content: "hola Sam" });
    expect(create.success).toBe(true);
    const read = await tools["read_file"]!.execute({ path: p });
    expect(read.success).toBe(true);
    expect((read as unknown as { data: { content: string } }).data.content).toContain("hola Sam");
    const list = await tools["search_files"]!.execute({ dir: tmp });
    expect((list as unknown as { data: { files: string[] } }).data.files).toContain("notas.txt");
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("blocks outside allowlist", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ev-fs-"));
    const al = new Allowlist({ allowedRoots: [tmp] });
    const tools = createFilesystemTools(al);
    expect(await tools["read_file"]!.execute({ path: "/etc/passwd" })).toMatchObject({ success: false, error: { code: "PATH_NOT_ALLOWED" } });
    expect(await tools["create_file"]!.execute({ path: "../../evil.txt", content: "x" })).toMatchObject({
      success: false,
      error: { code: "PATH_NOT_ALLOWED" },
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("never exposes raw shell (§28)", () => {
    const al = new Allowlist();
    expect(al.getAllowedApps()).not.toContain("cmd");
    expect(al.getAllowedApps()).not.toContain("powershell");
  });
});
