import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStore } from "../../src/core/memory/store.js";
import { SQLiteMemoryStore } from "../../src/core/memory/sqlite.js";
import { rankByWords } from "../../src/core/memory/search.js";
import type { MemoryEntry } from "../../src/core/memory/types.js";

let base: string;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-memory-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

const own = (content: string, ownerId = "alex") => ({ ownerType: "USER" as const, ownerId, category: "USER_PREFERENCE" as const, content });
const contents = (list: MemoryEntry[]) => list.map((e) => e.content);
const files = () => fs.readdirSync(base, { recursive: true }).map(String);

describe("memory on disk", () => {
  it("a damaged database is set aside, never overwritten, and rebuilt from the backup", async () => {
    const first = new SQLiteMemoryStore({ basePath: base });
    await first.remember(own("me gusta el té"));
    fs.writeFileSync(first.getDbFile(), "esto no es una base de datos");

    const second = new SQLiteMemoryStore({ basePath: base });
    await second.load();
    expect(contents(second.recallForUser("alex"))).toEqual(["me gusta el té"]);
    expect(fs.readFileSync(second.getDamagedCopy()!, "utf-8")).toBe("esto no es una base de datos");

    // The new database works on its own
    const third = new SQLiteMemoryStore({ basePath: base });
    await third.load();
    expect(third.getDamagedCopy()).toBeNull();
    expect(third.count()).toBe(1);
  });

  it("a damaged JSON file is set aside and the other users keep theirs", async () => {
    const store = new MemoryStore({ basePath: base });
    await store.remember(own("a"));
    await store.remember(own("b", "sam"));
    fs.writeFileSync(path.join(base, "alex", "entries.json"), '[{"id":');
    const again = new MemoryStore({ basePath: base });
    await again.load();
    expect(contents(again.recallForUser("sam"))).toEqual(["b"]);
    expect(files().join("|")).toContain("entries.json.corrupt-");
  });

  it("changes made at the same time are all saved, with no temporary files left", async () => {
    for (const make of [() => new MemoryStore({ basePath: base }), () => new SQLiteMemoryStore({ basePath: base })]) {
      const store = make();
      await store.load();
      const before = store.count();
      await Promise.all(Array.from({ length: 12 }, (_, i) => store.remember(own(`dato ${i}`))));
      const again = make();
      await again.load();
      expect(again.count()).toBe(before + 12);
    }
    expect(files().filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("saving before load() does not lose what was on disk", async () => {
    await new MemoryStore({ basePath: base }).remember(own("viejo"));
    await new MemoryStore({ basePath: base }).remember(own("nuevo"));
    const store = new MemoryStore({ basePath: base });
    await store.load();
    expect(contents(store.recallForUser("alex"))).toEqual(["viejo", "nuevo"]);
  });

  it("knows when a change did not reach the disk", async () => {
    const store = new MemoryStore({ basePath: base });
    await store.remember(own("a"));
    const rename = vi.spyOn(fs.promises, "rename").mockRejectedValue(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
    await store.remember(own("b"));
    expect(store.lastWriteError?.message).toBe("disk full");
    rename.mockRestore();
    await store.remember(own("c"));
    expect(store.lastWriteError).toBeNull();
  });

  describe("when the JSON copy is locked while something is deleted", () => {
    const copyOf = (owner: string) => fs.readFileSync(path.join(base, owner, "entries.json"), "utf-8");
    async function deleteWithLockedCopy() {
      const store = new SQLiteMemoryStore({ basePath: base });
      const secret = await store.remember(own("clave del regalo"));
      const rename = fs.promises.rename;
      const lock = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
        if (String(to).endsWith("entries.json")) throw Object.assign(new Error("locked"), { code: "ENOSPC" });
        return rename(from, to);
      });
      await store.forget(secret.id, "alex");
      lock.mockRestore();
      expect(copyOf("alex")).toContain("clave del regalo");
      return store;
    }

    it("it does not come back after a restart, and the copy is cleaned", async () => {
      const store = await deleteWithLockedCopy();
      const soon = new Date(Date.now() + 1000);
      fs.utimesSync(store.getDbFile(), soon, soon); // the two files may have been written in the same millisecond
      const again = new SQLiteMemoryStore({ basePath: base });
      await again.load();
      expect(again.count()).toBe(0);
      expect(copyOf("alex")).not.toContain("clave del regalo");
    });

    it("the next save cleans the copy, whoever it is for", async () => {
      const store = await deleteWithLockedCopy();
      await store.remember(own("me gusta el té", "sam"));
      expect(copyOf("alex")).not.toContain("clave del regalo");
      expect(copyOf("sam")).toContain("me gusta el té");
    });
  });

  it("a copy newer than the database is left as it is: it was saved without SQLite", async () => {
    const store = new SQLiteMemoryStore({ basePath: base });
    await store.remember(own("viejo"));
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(store.getDbFile(), old, old);
    await new MemoryStore({ basePath: base }).remember(own("solo en el JSON"));
    await new SQLiteMemoryStore({ basePath: base }).load();
    expect(fs.readFileSync(path.join(base, "alex", "entries.json"), "utf-8")).toContain("solo en el JSON");
  });

  it("an empty database file is rebuilt from the copies", async () => {
    const store = new SQLiteMemoryStore({ basePath: base });
    await store.remember(own("me gusta el té"));
    fs.writeFileSync(store.getDbFile(), "");
    const again = new SQLiteMemoryStore({ basePath: base });
    await again.load();
    expect(contents(again.recallForUser("alex"))).toEqual(["me gusta el té"]);
  });

  it("rejects an owner id that would leave the memory folder", async () => {
    const store = new MemoryStore({ basePath: base });
    await store.remember(own("x", "../fuera"));
    expect(store.lastWriteError).not.toBeNull();
    expect(fs.existsSync(path.join(base, "..", "fuera"))).toBe(false);
  });
});

describe("memory search", () => {
  const entry = (content: string, daysAgo = 0): MemoryEntry => {
    const at = new Date(Date.UTC(2026, 0, 31 - daysAgo));
    return { id: content, ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content, createdAt: at, updatedAt: at };
  };
  const now = new Date(Date.UTC(2026, 0, 31));
  const top = (entries: MemoryEntry[], query: string) => rankByWords(entries, query, now).map((r) => r.entry.content);

  it("ignores accents, plurals and filler words", () => {
    const entries = [entry("Mi café favorito es el de Tarrazú"), entry("La reunión de los lunes es a las 9")];
    expect(top(entries, "que cafe me gusta")).toEqual(["Mi café favorito es el de Tarrazú"]);
    expect(top(entries, "¿a qué hora son las reuniones?")).toEqual(["La reunión de los lunes es a las 9"]);
    expect(top(entries, "¿qué recuerdas de mí?")).toEqual([]);
    expect(top(entries, "astronomía")).toEqual([]);
  });

  it("a better match wins, and between equal ones the recent one", () => {
    expect(top([entry("clave del garaje"), entry("clave del wifi de casa", 200)], "clave wifi")[0]).toBe("clave del wifi de casa");
    expect(top([entry("trabajo en Heredia", 90), entry("trabajo en Cartago", 1)], "trabajo")[0]).toBe("trabajo en Cartago");
  });

  it("never returns another user's memories", async () => {
    const store = new MemoryStore({ basePath: base });
    await store.remember(own("clave del wifi", "sam"));
    await store.remember({ ownerType: "SHARED", category: "SHARED_MEMORY", content: "wifi de invitados" });
    expect(contents(await store.search("alex", "wifi"))).toEqual(["wifi de invitados"]);
  });

  it("uses meaning when an embedding function is given, and only for texts the user may see", async () => {
    const seen: string[] = [];
    const embed = async (texts: string[]) => {
      seen.push(...texts);
      return texts.map((t) => (/perro|mascota/.test(t) ? [1, 0] : [0, 1]));
    };
    const store = new MemoryStore({ basePath: base, embed });
    await store.remember(own("mi perro se llama Lucas"));
    await store.remember(own("trabajo en Cartago"));
    await store.remember(own("el perro de Sam", "sam"));
    expect(contents(await store.search("alex", "mascota"))).toEqual(["mi perro se llama Lucas"]);
    expect(seen).not.toContain("el perro de Sam");
  });

  it("still finds words when the embedding function fails", async () => {
    const store = new MemoryStore({ basePath: base, embed: async () => { throw new Error("sin modelo"); } });
    await store.remember(own("mi perro se llama Lucas"));
    expect(contents(await store.search("alex", "perro"))).toEqual(["mi perro se llama Lucas"]);
  });
});
