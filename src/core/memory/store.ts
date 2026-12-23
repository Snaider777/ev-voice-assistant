import { BaseMemoryStore, type BaseMemoryOptions } from "./base.js";
import { readJsonEntries } from "./files.js";
import type { MemoryEntry, OwnerType } from "./types.js";

export type MemoryStoreOptions = BaseMemoryOptions;

/** Memory saved as one JSON file per owner: <basePath>/{<userId>|shared|system}/entries.json */
export class MemoryStore extends BaseMemoryStore {
  private loading: Promise<void> | null = null;

  constructor(opts: MemoryStoreOptions) {
    super(opts);
  }

  load(): Promise<void> {
    return this.ready();
  }

  protected ready(): Promise<void> {
    this.loading ??= readJsonEntries(this.basePath).then(
      (list) => list.forEach((e) => this.entries.set(e.id, e)),
      (e: unknown) => {
        this.loading = null; // a locked file can be tried again
        throw e;
      },
    );
    return this.loading;
  }

  protected save(_change: { put?: MemoryEntry; remove?: MemoryEntry[] }, owner: { ownerType: OwnerType; ownerId?: string }): Promise<void> {
    return this.writeJson(owner);
  }
}
