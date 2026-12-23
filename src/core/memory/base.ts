import { randomUUID } from "node:crypto";
import path from "node:path";
import { ownerDir, sameOwner, writeFileAtomic } from "./files.js";
import { MemorySearch, type EmbedFn, type MemorySearchOptions } from "./search.js";
import type { MemoryCategory, MemoryEntry, MemoryQuery, OwnerType } from "./types.js";

export interface NewMemory {
  ownerType: OwnerType;
  ownerId?: string;
  category: MemoryCategory;
  content: string;
}

export interface BaseMemoryOptions {
  basePath: string; // e.g. ./data/memory
  /** Optional local embedding model for search by meaning. */
  embed?: EmbedFn;
}

/** What each user may see and delete (§30 §54). Subclasses only decide where it is saved. */
export abstract class BaseMemoryStore {
  protected readonly entries = new Map<string, MemoryEntry>();
  protected readonly basePath: string;
  private readonly searcher: MemorySearch;
  private queue: Promise<unknown> = Promise.resolve();
  private writeError: Error | null = null;

  protected constructor(opts: BaseMemoryOptions) {
    this.basePath = opts.basePath;
    this.searcher = new MemorySearch(opts.embed);
  }

  abstract load(): Promise<void>;
  /** Must be ready before the first change; loads what is on disk so it is never overwritten. */
  protected abstract ready(): Promise<void>;
  protected abstract save(change: { put?: MemoryEntry; remove?: MemoryEntry[] }, owner: { ownerType: OwnerType; ownerId?: string }): Promise<void>;

  /** Why the last change is only in memory and not on disk; null when it was saved. */
  get lastWriteError(): Error | null {
    return this.writeError;
  }

  async remember(params: NewMemory): Promise<MemoryEntry> {
    if (params.ownerType === "USER" && !params.ownerId) throw new Error("ownerId required for USER memory");
    await this.ready();
    const now = new Date();
    const entry: MemoryEntry = { id: randomUUID(), ...params, createdAt: now, updatedAt: now };
    this.entries.set(entry.id, entry);
    await this.commit({ put: entry }, entry);
    return entry;
  }

  recall(query: MemoryQuery, requestingUserId?: string): MemoryEntry[] {
    const text = query.textContains?.toLowerCase();
    return [...this.entries.values()].filter(
      (e) =>
        (!query.ownerType || e.ownerType === query.ownerType) &&
        (!query.ownerId || e.ownerId === query.ownerId) &&
        (!query.category || e.category === query.category) &&
        (!text || e.content.toLowerCase().includes(text)) &&
        (!requestingUserId || visibleTo(e, requestingUserId)),
    );
  }

  /** Own memories plus shared ones; never another user's. */
  recallForUser(userId: string, extra: Omit<MemoryQuery, "ownerId"> = {}): MemoryEntry[] {
    return this.recall(extra, userId);
  }

  /** The most relevant memories this user may see, best first. */
  async search(userId: string, query: string, opts: MemorySearchOptions = {}): Promise<MemoryEntry[]> {
    const ranked = await this.searcher.rank(this.recallForUser(userId), query, opts);
    return ranked.map((r) => r.entry);
  }

  async forget(entryId: string, requestingUserId: string): Promise<boolean> {
    await this.ready();
    const entry = this.entries.get(entryId);
    if (!entry) return false;
    if (entry.ownerType === "USER" && entry.ownerId !== requestingUserId) {
      throw new Error(`FORBIDDEN: entry ${entryId} pertenece al perfil privado de ${entry.ownerId}`);
    }
    this.entries.delete(entryId);
    await this.commit({ remove: [entry] }, entry);
    return true;
  }

  async clearForUser(userId: string): Promise<number> {
    await this.ready();
    const own = [...this.entries.values()].filter((e) => sameOwner(e, "USER", userId));
    for (const e of own) this.entries.delete(e.id);
    if (own.length > 0) await this.commit({ remove: own }, { ownerType: "USER", ownerId: userId });
    return own.length;
  }

  listAll(): MemoryEntry[] {
    return [...this.entries.values()];
  }

  count(): number {
    return this.entries.size;
  }

  /** One write at a time: two changes at once must not overwrite each other's file. */
  private async commit(change: { put?: MemoryEntry; remove?: MemoryEntry[] }, owner: { ownerType: OwnerType; ownerId?: string }): Promise<void> {
    const work = this.queue.then(() => this.save(change, owner));
    this.queue = work.catch(() => {});
    try {
      await work;
      this.writeError = null;
    } catch (e) {
      this.writeError = e instanceof Error ? e : new Error(String(e));
    }
  }

  protected async writeJson(owner: { ownerType: OwnerType; ownerId?: string }): Promise<void> {
    const file = path.join(ownerDir(this.basePath, owner.ownerType, owner.ownerId), "entries.json");
    const list = [...this.entries.values()].filter((e) => sameOwner(e, owner.ownerType, owner.ownerId));
    await writeFileAtomic(file, JSON.stringify(list, null, 2));
  }
}

function visibleTo(e: MemoryEntry, userId: string): boolean {
  return e.ownerType !== "USER" || e.ownerId === userId;
}
