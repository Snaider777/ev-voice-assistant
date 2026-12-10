import { describe, it, expect } from "vitest";
import { MemoryStore } from "../../src/core/memory/store.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ev-mem-"));
  return d;
}

describe("MemoryStore isolation §8 §30 §54", () => {
  it("alex memory not visible to sam", async () => {
    const base = tmpDir();
    const store = new MemoryStore({ basePath: base });
    await store.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "prefiero respuestas técnicas y cortas" });
    await store.remember({ ownerType: "USER", ownerId: "sam", category: "USER_PREFERENCE", content: "prefiero respuestas más explicadas" });

    const sMem = store.recallForUser("alex");
    expect(sMem.some((e) => e.content.includes("técnicas y cortas"))).toBe(true);
    expect(sMem.some((e) => e.content.includes("más explicadas"))).toBe(false);

    const yMem = store.recallForUser("sam");
    expect(yMem.some((e) => e.content.includes("más explicadas"))).toBe(true);
    expect(yMem.some((e) => e.content.includes("técnicas y cortas"))).toBe(false);

    // shared visible to both
    await store.remember({ ownerType: "SHARED", category: "SHARED_MEMORY", content: "lista de compras compartida" });
    expect(store.recallForUser("alex").some((e) => e.content.includes("compras compartida"))).toBe(true);
    expect(store.recallForUser("sam").some((e) => e.content.includes("compras compartida"))).toBe(true);

    fs.rmSync(base, { recursive: true, force: true });
  });

  it("forget forbidden for other user", async () => {
    const base = tmpDir();
    const store = new MemoryStore({ basePath: base });
    const entry = await store.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "secreto alex" });
    await expect(store.forget(entry.id, "sam")).rejects.toThrow(/FORBIDDEN/);
    // owner can delete
    expect(await store.forget(entry.id, "alex")).toBe(true);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("clearForUser only clears own", async () => {
    const base = tmpDir();
    const store = new MemoryStore({ basePath: base });
    await store.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "a" });
    await store.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "b" });
    await store.remember({ ownerType: "USER", ownerId: "sam", category: "USER_PREFERENCE", content: "c" });
    const n = await store.clearForUser("alex");
    expect(n).toBe(2);
    expect(store.recallForUser("sam").length).toBe(1);
    expect(store.recallForUser("alex").length).toBe(0);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("recall with owner filter", async () => {
    const base = tmpDir();
    const store = new MemoryStore({ basePath: base });
    await store.remember({ ownerType: "SHARED", category: "SHARED_MEMORY", content: "shared 1" });
    await store.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "private alex" });
    const sharedOnly = store.recall({ ownerType: "SHARED" });
    expect(sharedOnly.every((e) => e.ownerType === "SHARED")).toBe(true);
    fs.rmSync(base, { recursive: true, force: true });
  });
});
