import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { MemoryEntry, MemoryCategory, OwnerType, MemoryQuery } from "./types.js";

export interface MemoryStoreOptions {
  basePath: string; // e.g. ./data/memory
}

/**
 * In-memory store with optional JSON persistence per namespace.
 * Namespaces: data/memory/{<userId>|shared}/entries.json
 * Isolation enforced by owner checks §30 §54.
 */
export class MemoryStore {
  private entries = new Map<string, MemoryEntry>();
  private basePath: string;

  constructor(opts: MemoryStoreOptions) {
    this.basePath = opts.basePath;
  }

  private nsDir(ownerType: OwnerType, ownerId?: string): string {
    if (ownerType === "SHARED") return path.join(this.basePath, "shared");
    if (ownerType === "SYSTEM") return path.join(this.basePath, "system");
    if (!ownerId) throw new Error("ownerId required for USER memory");
    return path.join(this.basePath, ownerId);
  }

  async remember(params: {
    ownerType: OwnerType;
    ownerId?: string;
    category: MemoryCategory;
    content: string;
  }): Promise<MemoryEntry> {
    if (params.ownerType === "USER" && !params.ownerId) {
      throw new Error("ownerId required for USER memory");
    }
    const now = new Date();
    const entry: MemoryEntry = {
      id: randomUUID(),
      ownerType: params.ownerType,
      ownerId: params.ownerId,
      category: params.category,
      content: params.content,
      createdAt: now,
      updatedAt: now,
    };
    this.entries.set(entry.id, entry);
    await this.persist(entry.ownerType, entry.ownerId);
    return entry;
  }

  /** Retrieve entries visible to requesting user */
  recall(query: MemoryQuery, requestingUserId?: string): MemoryEntry[] {
    let results = [...this.entries.values()];

    if (query.ownerType) {
      results = results.filter((e) => e.ownerType === query.ownerType);
    }
    if (query.ownerId) {
      results = results.filter((e) => e.ownerId === query.ownerId);
    }
    if (query.category) {
      results = results.filter((e) => e.category === query.category);
    }
    if (query.textContains) {
      const q = query.textContains.toLowerCase();
      results = results.filter((e) => e.content.toLowerCase().includes(q));
    }

    // Enforce isolation: private USER entries only visible to owner or if requesting SHARED
    if (requestingUserId) {
      results = results.filter((e) => {
        if (e.ownerType === "SHARED" || e.ownerType === "SYSTEM") return true;
        if (e.ownerType === "USER") return e.ownerId === requestingUserId;
        return false;
      });
    }

    return results;
  }

  /** Recall that respects isolation — returns only entries visible to userId */
  recallForUser(userId: string, extra?: Omit<MemoryQuery, "ownerId">): MemoryEntry[] {
    const all = [...this.entries.values()];
    return all.filter((e) => {
      if (e.ownerType === "SHARED" || e.ownerType === "SYSTEM") return true;
      return e.ownerType === "USER" && e.ownerId === userId;
    }).filter((e) => {
      if (!extra) return true;
      if (extra.ownerType && e.ownerType !== extra.ownerType) return false;
      if (extra.category && e.category !== extra.category) return false;
      if (extra.textContains && !e.content.toLowerCase().includes(extra.textContains.toLowerCase())) return false;
      return true;
    });
  }

  async forget(entryId: string, requestingUserId: string): Promise<boolean> {
    const entry = this.entries.get(entryId);
    if (!entry) return false;
    // Only owner or shared can be deleted by requester (shared deletable by any for FASE 1)
    if (entry.ownerType === "USER" && entry.ownerId !== requestingUserId) {
      throw new Error(`FORBIDDEN: entry ${entryId} pertenece al perfil privado de ${entry.ownerId}`);
    }
    this.entries.delete(entryId);
    await this.persist(entry.ownerType, entry.ownerId);
    return true;
  }

  async clearForUser(userId: string): Promise<number> {
    let count = 0;
    for (const [id, e] of this.entries.entries()) {
      if (e.ownerType === "USER" && e.ownerId === userId) {
        this.entries.delete(id);
        count++;
      }
    }
    await this.persist("USER", userId);
    return count;
  }

  listAll(): MemoryEntry[] {
    return [...this.entries.values()];
  }

  count(): number {
    return this.entries.size;
  }

  // Persistence (JSON per namespace) — optional for FASE 1, in-memory primary
  private async persist(ownerType: OwnerType, ownerId?: string): Promise<void> {
    try {
      const dir = this.nsDir(ownerType, ownerId);
      await fs.promises.mkdir(dir, { recursive: true });
      const file = path.join(dir, "entries.json");
      const subset = [...this.entries.values()].filter((e) => {
        if (ownerType === "SHARED") return e.ownerType === "SHARED";
        if (ownerType === "SYSTEM") return e.ownerType === "SYSTEM";
        return e.ownerType === "USER" && e.ownerId === ownerId;
      });
      await fs.promises.writeFile(file, JSON.stringify(subset, null, 2), "utf-8");
    } catch {
      // non-fatal in FASE 1
    }
  }

  async load(): Promise<void> {
    if (!fs.existsSync(this.basePath)) return;
    const namespaces = await fs.promises.readdir(this.basePath).catch(() => [] as string[]);
    for (const ns of namespaces) {
      const file = path.join(this.basePath, ns, "entries.json");
      if (!fs.existsSync(file)) continue;
      try {
        const raw = await fs.promises.readFile(file, "utf-8");
        const arr = JSON.parse(raw) as MemoryEntry[];
        for (const e of arr) {
          // revive dates
          e.createdAt = new Date(e.createdAt);
          e.updatedAt = new Date(e.updatedAt);
          this.entries.set(e.id, e);
        }
      } catch {
        // ignore corrupt
      }
    }
  }
}
