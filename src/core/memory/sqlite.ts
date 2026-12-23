import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { BaseMemoryStore, type BaseMemoryOptions } from "./base.js";
import { readJsonEntries, readPending, setAside, writePending, toEntry, writeFileAtomic } from "./files.js";
import type { MemoryEntry, OwnerType } from "./types.js";

export interface SQLiteMemoryStoreOptions extends BaseMemoryOptions {
  dbFile?: string; // default ev.db
}

/** The part of sql.js used here. */
interface SqlDatabase {
  run(sql: string, params?: unknown[]): void;
  exec(sql: string): Array<{ columns: string[]; values: unknown[][] }>;
  export(): Uint8Array;
  close(): void;
}
interface SqlModule {
  Database: new (data?: Uint8Array) => SqlDatabase;
}

type Owner = { ownerType: OwnerType; ownerId?: string };

const COLUMNS = ["id", "ownerType", "ownerId", "category", "content", "createdAt", "updatedAt"] as const;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    ownerType TEXT NOT NULL,
    ownerId TEXT,
    category TEXT NOT NULL,
    content TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mem_owner ON memories(ownerType, ownerId);
  CREATE INDEX IF NOT EXISTS idx_mem_category ON memories(category);
`;

/**
 * SQLite memory (sql.js, WASM). The JSON file of each owner is kept as a backup: it feeds the
 * first migration and rebuilds the database if ev.db is damaged.
 */
export class SQLiteMemoryStore extends BaseMemoryStore {
  private readonly dbFile: string;
  private db: SqlDatabase | null = null;
  private starting: Promise<void> | null = null;
  private damagedCopy: string | null = null;
  /** Owners whose JSON copy could not be written, and may still hold what they deleted. */
  private readonly lateCopies = new Map<string, Owner>();

  constructor(opts: SQLiteMemoryStoreOptions) {
    super(opts);
    this.dbFile = opts.dbFile ?? path.join(opts.basePath, "ev.db");
  }

  load(): Promise<void> {
    return this.ready();
  }

  /** Path of the damaged database that was replaced at start, or null. */
  getDamagedCopy(): string | null {
    return this.damagedCopy;
  }

  protected ready(): Promise<void> {
    this.starting ??= this.start().catch((e: unknown) => {
      this.starting = null; // a locked file can be tried again
      throw e;
    });
    return this.starting;
  }

  private async start(): Promise<void> {
    await fs.promises.mkdir(this.basePath, { recursive: true });
    const SQL = await loadSqlJs();
    if (SQL) {
      const opened = await this.open(SQL);
      this.db = opened.db;
      for (const e of opened.entries) this.entries.set(e.id, e);
      // A database that could be read is the truth even when it is empty: the JSON files may keep what was deleted
      if (opened.existed) {
        await this.applyPending();
        return this.refreshCopies().catch(() => {});
      }
    }
    // New or rebuilt database: take what the JSON files have
    const saved = await readJsonEntries(this.basePath);
    for (const e of saved) {
      this.entries.set(e.id, e);
      this.put(e);
    }
    if (this.db && saved.length > 0) await writeFileAtomic(this.dbFile, this.db.export());
    if (this.db) await writePending(this.basePath, null); // everything has just been read
  }

  /** Brings into the database what was saved or deleted while sql.js could not be used. */
  private async applyPending(): Promise<void> {
    const pending = await readPending(this.basePath);
    if (!pending) return;
    for (const e of await readJsonEntries(this.basePath)) {
      if (!pending.saved.includes(e.id)) continue; // only those: the file may keep what was deleted
      this.entries.set(e.id, e);
      this.put(e);
    }
    for (const id of pending.removed) this.remove(id);
    await writeFileAtomic(this.dbFile, this.db!.export());
    await writePending(this.basePath, null);
  }

  private remove(id: string): void {
    this.entries.delete(id);
    this.db?.run("DELETE FROM memories WHERE id = ?", [id]);
  }

  /** sql.js only notices a damaged file when it reads it, so opening includes the first query. */
  private async open(SQL: SqlModule): Promise<{ db: SqlDatabase; entries: MemoryEntry[]; existed: boolean }> {
    if (fs.existsSync(this.dbFile)) {
      // A read error (file locked) is not damage: let it surface instead of replacing the database
      const data = await fs.promises.readFile(this.dbFile);
      try {
        if (data.length === 0) throw new Error("Empty database file"); // sql.js would open it as a new one
        const db = new SQL.Database(data);
        db.run(SCHEMA);
        return { db, entries: readRows(db), existed: true };
      } catch {
        this.damagedCopy = await setAside(this.dbFile);
      }
    }
    const db = new SQL.Database();
    db.run(SCHEMA);
    return { db, entries: [], existed: false };
  }

  /** Rewrites the copies that were left behind. One newer than the database is not touched: it was saved without sql.js. */
  private async refreshCopies(): Promise<void> {
    const { mtimeMs } = await fs.promises.stat(this.dbFile);
    for (const e of await readJsonEntries(this.basePath, mtimeMs)) if (!this.entries.has(e.id)) this.markLate(e);
    await this.writeLateCopies();
  }

  private markLate({ ownerType, ownerId }: Owner): void {
    this.lateCopies.set(ownerType === "USER" ? `USER ${ownerId}` : ownerType, { ownerType, ...(ownerId ? { ownerId } : {}) });
  }

  /** The memory is already in the database, so a copy that fails only waits for the next save. */
  private async writeLateCopies(): Promise<void> {
    for (const [key, owner] of [...this.lateCopies]) {
      await this.writeJson(owner).then(() => this.lateCopies.delete(key)).catch(() => {});
    }
  }

  private put(e: MemoryEntry): void {
    this.db?.run(`INSERT OR REPLACE INTO memories (${COLUMNS.join(", ")}) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
      e.id, e.ownerType, e.ownerId ?? null, e.category, e.content, e.createdAt.toISOString(), e.updatedAt.toISOString(),
    ]);
  }

  protected async save(change: { put?: MemoryEntry; remove?: MemoryEntry[] }, owner: Owner): Promise<void> {
    if (!this.db) {
      await this.writeJson(owner);
      if (!fs.existsSync(this.dbFile)) return; // a new database takes everything
      const { saved, removed } = (await readPending(this.basePath)) ?? { saved: [], removed: [] };
      const gone = (change.remove ?? []).map((e) => e.id);
      return writePending(this.basePath, {
        saved: [...saved.filter((id) => !gone.includes(id)), ...(change.put ? [change.put.id] : [])],
        removed: [...removed, ...gone],
      });
    }
    if (change.put) this.put(change.put);
    for (const e of change.remove ?? []) this.remove(e.id);
    await writeFileAtomic(this.dbFile, this.db.export());
    this.markLate(owner);
    await this.writeLateCopies();
  }

  getDbFile(): string {
    return this.dbFile;
  }

  /** For tests: raw SQL. */
  execSql(sql: string): unknown {
    return this.db ? this.db.exec(sql) : null;
  }
}

function readRows(db: SqlDatabase): MemoryEntry[] {
  const [table] = db.exec(`SELECT ${COLUMNS.join(", ")} FROM memories ORDER BY createdAt`);
  return (table?.values ?? [])
    .map((row) => toEntry(Object.fromEntries(COLUMNS.map((name, i) => [name, row[i]]))))
    .filter((e): e is MemoryEntry => e !== null);
}

async function loadSqlJs(): Promise<SqlModule | null> {
  try {
    const mod = (await import("sql.js")) as unknown as { default: (opts: { locateFile: (file: string) => string }) => Promise<SqlModule> };
    const wasm = createRequire(import.meta.url).resolve("sql.js/dist/sql-wasm.wasm");
    return await mod.default({ locateFile: () => wasm });
  } catch {
    // Without sql.js the JSON files are the store
    return null;
  }
}
