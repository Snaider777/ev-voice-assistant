import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SQLiteMemoryStore } from "../../src/core/memory/sqlite.js";

const broken = vi.hoisted(() => ({ value: false }));
vi.mock("sql.js", async (original) => {
  const real = await original<{ default: (...args: unknown[]) => unknown }>();
  return { default: (...args: unknown[]) => (broken.value ? Promise.reject(new Error("no wasm")) : real.default(...args)) };
});

describe("memory saved while SQLite is not available", () => {
  let base: string;
  const open = async (withSqlite: boolean) => {
    broken.value = !withSqlite;
    const store = new SQLiteMemoryStore({ basePath: base });
    await store.load();
    return store;
  };
  const save = (store: SQLiteMemoryStore, ownerId: string, content: string) => store.remember({ ownerType: "USER", ownerId, category: "USER_PREFERENCE", content });
  const contents = (store: SQLiteMemoryStore, userId: string) => store.recallForUser(userId).map((e) => e.content).sort();

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-pending-"));
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  it("comes back later, with its deletions, and each one with its owner", async () => {
    const first = await open(true);
    await save(first, "alex", "café");
    const gone = await save(first, "alex", "té");
    await save(first, "sam", "agua");

    const without = await open(false);
    await save(without, "alex", "mate");
    const short = await save(without, "sam", "jugo");
    await without.forget(gone.id, "alex");
    await without.forget(short.id, "sam");

    const later = await open(true);
    expect(contents(later, "alex")).toEqual(["café", "mate"]);
    expect(contents(later, "sam")).toEqual(["agua"]);
    expect(fs.existsSync(path.join(base, "pending.json"))).toBe(false);
    // It is in the database now, not only in this session
    expect(contents(await open(true), "alex")).toEqual(["café", "mate"]);
  });

  it("does not bring back what an old copy still has", async () => {
    const first = await open(true);
    const secret = await save(first, "alex", "borrado");
    const copy = path.join(base, "alex", "entries.json");
    const old = fs.readFileSync(copy);
    await first.forget(secret.id, "alex");
    fs.writeFileSync(copy, old);
    const without = await open(false);
    await save(without, "alex", "nuevo");
    expect(contents(await open(true), "alex")).toEqual(["nuevo"]);
  });

  it("a damaged list of changes is kept aside and EV starts", async () => {
    await save(await open(true), "alex", "café");
    fs.writeFileSync(path.join(base, "pending.json"), "{mal");
    expect(contents(await open(true), "alex")).toEqual(["café"]);
    expect(fs.readdirSync(base).some((f) => f.startsWith("pending.json.corrupt-"))).toBe(true);
  });
});
