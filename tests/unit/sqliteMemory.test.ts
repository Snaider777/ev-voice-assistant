import { describe, it, expect } from "vitest";
import { SQLiteMemoryStore } from "../../src/core/memory/sqlite.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function tmpBase(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ev-sqlite-"));
}

describe("SQLiteMemoryStore — FASE 6", () => {
  it("stores and isolates per user (alex/sam)", async () => {
    const base = tmpBase();
    const store = new SQLiteMemoryStore({ basePath: base });
    await store.load();
    await store.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "prefiero respuestas técnicas y cortas" });
    await store.remember({ ownerType: "USER", ownerId: "sam", category: "USER_PREFERENCE", content: "prefiero respuestas más explicadas" });

    expect(store.recallForUser("alex").some((e) => e.content.includes("técnicas y cortas"))).toBe(true);
    expect(store.recallForUser("alex").some((e) => e.content.includes("más explicadas"))).toBe(false);
    expect(store.recallForUser("sam").some((e) => e.content.includes("más explicadas"))).toBe(true);
    expect(store.recallForUser("sam").some((e) => e.content.includes("técnicas y cortas"))).toBe(false);

    fs.rmSync(base, { recursive: true, force: true });
  });

  it("shared memory visible to both", async () => {
    const base = tmpBase();
    const store = new SQLiteMemoryStore({ basePath: base });
    await store.load();
    await store.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "privado alex" });
    await store.remember({ ownerType: "SHARED", category: "SHARED_MEMORY", content: "lista de compras compartida" });
    expect(store.recallForUser("alex").some((e) => e.content.includes("compras compartida"))).toBe(true);
    expect(store.recallForUser("sam").some((e) => e.content.includes("compras compartida"))).toBe(true);
    expect(store.recallForUser("sam").some((e) => e.content.includes("privado alex"))).toBe(false);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("persists to SQLite file and reloads", async () => {
    const base = tmpBase();
    const store = new SQLiteMemoryStore({ basePath: base });
    await store.load();
    await store.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "persist test" });
    const dbFile = store.getDbFile();
    expect(fs.existsSync(dbFile)).toBe(true);

    // New instance should load same data
    const store2 = new SQLiteMemoryStore({ basePath: base });
    await store2.load();
    expect(store2.recallForUser("alex").some((e) => e.content.includes("persist test"))).toBe(true);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("forget enforces privacy", async () => {
    const base = tmpBase();
    const store = new SQLiteMemoryStore({ basePath: base });
    await store.load();
    const entry = await store.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "secreto" });
    await expect(store.forget(entry.id, "sam")).rejects.toThrow(/FORBIDDEN/);
    expect(await store.forget(entry.id, "alex")).toBe(true);
    expect(store.recallForUser("alex").length).toBe(0);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("clearForUser only clears own", async () => {
    const base = tmpBase();
    const store = new SQLiteMemoryStore({ basePath: base });
    await store.load();
    await store.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "a" });
    await store.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "b" });
    await store.remember({ ownerType: "USER", ownerId: "sam", category: "USER_PREFERENCE", content: "c" });
    const n = await store.clearForUser("alex");
    expect(n).toBe(2);
    expect(store.recallForUser("sam").length).toBe(1);
    expect(store.recallForUser("alex").length).toBe(0);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("migrates from JSON entries.json (FASE 1-5 compat)", async () => {
    const base = tmpBase();
    const alexDir = path.join(base, "alex");
    fs.mkdirSync(alexDir, { recursive: true });
    const entry = {
      id: "migrated-id",
      ownerType: "USER",
      ownerId: "alex",
      category: "USER_PREFERENCE",
      content: "migrated content",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(alexDir, "entries.json"), JSON.stringify([entry], null, 2));
    const store = new SQLiteMemoryStore({ basePath: base });
    await store.load();
    expect(store.recallForUser("alex").some((e) => e.content.includes("migrated content"))).toBe(true);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("SQL injection treated as data not execution (§53)", async () => {
    const base = tmpBase();
    const store = new SQLiteMemoryStore({ basePath: base });
    await store.load();
    const malicious = "'; DROP TABLE memories; --";
    await store.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: malicious });
    // Table should still exist
    const all = store.listAll();
    expect(all.some((e) => e.content === malicious)).toBe(true);
    const exec = store.execSql("SELECT count(*) as c FROM memories");
    expect(exec).toBeDefined();
    fs.rmSync(base, { recursive: true, force: true });
  });
});
