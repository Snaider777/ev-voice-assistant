import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { MemoryEntry, MemoryCategory, OwnerType, MemoryQuery } from "./types.js";

export interface SQLiteMemoryStoreOptions {
  basePath: string;
  dbFile?: string; // default ev.db
}

/**
 * SQLite-backed memory store (FASE 6) using sql.js (WASM).
 * Namespaces are logical (ownerType+ownerId), stored in single table.
 * Isolation enforced via queries (§30 §54).
 * Also handles JSON migration for backward compat.
 */
export class SQLiteMemoryStore {
  private basePath: string;
  private dbFile: string;
  private entries = new Map<string, MemoryEntry>();
  private db: unknown | null = null;
  private SQL: unknown | null = null;
  private initialized = false;

  constructor(opts: SQLiteMemoryStoreOptions) {
    this.basePath = opts.basePath;
    this.dbFile = opts.dbFile ?? path.join(opts.basePath, "ev.db");
  }

  private async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    fs.mkdirSync(this.basePath, { recursive: true });

    // Try to load sql.js
    let SQL: unknown;
    try {
      const mod = await import("sql.js");
      const initSqlJs = (mod as unknown as { default: (opts: unknown) => Promise<unknown> }).default;
      const wasmPath = path.resolve("node_modules/sql.js/dist/sql-wasm.wasm");
      SQL = await initSqlJs({
        locateFile: (file: string) => {
          if (file.endsWith(".wasm") && fs.existsSync(wasmPath)) return wasmPath;
          return file;
        },
      });
      this.SQL = SQL;
    } catch (e) {
      // Fallback: no SQLite available, will use in-memory + JSON only
      // eslint-disable-next-line no-console
      console.warn("[SQLiteMemoryStore] sql.js not available, fallback to JSON:", (e as Error).message);
      return;
    }

    const SQLCtor = SQL as {
      Database: new (data?: Uint8Array) => {
        run: (sql: string) => void;
        exec: (sql: string) => Array<{ columns: string[]; values: unknown[][] }>;
        prepare: (sql: string) => { run: (params: unknown[]) => void; free: () => void };
        export: () => Uint8Array;
      };
    };

    let db: InstanceType<(typeof SQLCtor)["Database"]>;
    if (fs.existsSync(this.dbFile)) {
      try {
        const buf = fs.readFileSync(this.dbFile);
        db = new SQLCtor.Database(buf);
      } catch {
        db = new SQLCtor.Database();
      }
    } else {
      db = new SQLCtor.Database();
    }

    db.run(`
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
    `);

    // Load existing rows into memory map
    const res = db.exec("SELECT id, ownerType, ownerId, category, content, createdAt, updatedAt FROM memories");
    if (res.length > 0) {
      const rows = res[0]!.values;
      for (const row of rows) {
        const [id, ownerType, ownerId, category, content, createdAt, updatedAt] = row as [string, string, string | null, string, string, string, string];
        const entry: MemoryEntry = {
          id,
          ownerType: ownerType as OwnerType,
          ownerId: ownerId ?? undefined,
          category: category as MemoryCategory,
          content,
          createdAt: new Date(createdAt),
          updatedAt: new Date(updatedAt),
        };
        this.entries.set(id, entry);
      }
    }

    this.db = db;
  }

  private persistToFile(): void {
    if (!this.db) return;
    try {
      const db = this.db as { export: () => Uint8Array };
      const data = db.export();
      fs.mkdirSync(path.dirname(this.dbFile), { recursive: true });
      fs.writeFileSync(this.dbFile, Buffer.from(data));
    } catch {
      // non-fatal
    }
  }

  private upsertRow(entry: MemoryEntry): void {
    if (!this.db) return;
    const db = this.db as {
      prepare: (sql: string) => { run: (params: unknown[]) => void; free: () => void };
    };
    const stmt = db.prepare(
      "INSERT OR REPLACE INTO memories (id, ownerType, ownerId, category, content, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    stmt.run([entry.id, entry.ownerType, entry.ownerId ?? null, entry.category, entry.content, entry.createdAt.toISOString(), entry.updatedAt.toISOString()]);
    stmt.free();
    this.persistToFile();
  }

  private deleteRow(id: string): void {
    if (!this.db) return;
    const db = this.db as {
      prepare: (sql: string) => { run: (params: unknown[]) => void; free: () => void };
    };
    const stmt = db.prepare("DELETE FROM memories WHERE id = ?");
    stmt.run([id]);
    stmt.free();
    this.persistToFile();
  }

  async remember(params: { ownerType: OwnerType; ownerId?: string; category: MemoryCategory; content: string }): Promise<MemoryEntry> {
    await this.init();
    if (params.ownerType === "USER" && !params.ownerId) throw new Error("ownerId required for USER memory");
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
    this.upsertRow(entry);
    // Also persist JSON for compat
    await this.persistJson(entry.ownerType, entry.ownerId);
    return entry;
  }

  recall(query: MemoryQuery, requestingUserId?: string): MemoryEntry[] {
    let results = [...this.entries.values()];
    if (query.ownerType) results = results.filter((e) => e.ownerType === query.ownerType);
    if (query.ownerId) results = results.filter((e) => e.ownerId === query.ownerId);
    if (query.category) results = results.filter((e) => e.category === query.category);
    if (query.textContains) {
      const q = query.textContains.toLowerCase();
      results = results.filter((e) => e.content.toLowerCase().includes(q));
    }
    if (requestingUserId) {
      results = results.filter((e) => {
        if (e.ownerType === "SHARED" || e.ownerType === "SYSTEM") return true;
        if (e.ownerType === "USER") return e.ownerId === requestingUserId;
        return false;
      });
    }
    return results;
  }

  recallForUser(userId: string, extra?: Omit<MemoryQuery, "ownerId">): MemoryEntry[] {
    const all = [...this.entries.values()];
    return all
      .filter((e) => {
        if (e.ownerType === "SHARED" || e.ownerType === "SYSTEM") return true;
        return e.ownerType === "USER" && e.ownerId === userId;
      })
      .filter((e) => {
        if (!extra) return true;
        if (extra.ownerType && e.ownerType !== extra.ownerType) return false;
        if (extra.category && e.category !== extra.category) return false;
        if (extra.textContains && !e.content.toLowerCase().includes(extra.textContains.toLowerCase())) return false;
        return true;
      });
  }

  async forget(entryId: string, requestingUserId: string): Promise<boolean> {
    await this.init();
    const entry = this.entries.get(entryId);
    if (!entry) return false;
    if (entry.ownerType === "USER" && entry.ownerId !== requestingUserId) {
      throw new Error(`FORBIDDEN: entry ${entryId} pertenece al perfil privado de ${entry.ownerId}`);
    }
    this.entries.delete(entryId);
    this.deleteRow(entryId);
    await this.persistJson(entry.ownerType, entry.ownerId);
    return true;
  }

  async clearForUser(userId: string): Promise<number> {
    await this.init();
    let count = 0;
    for (const [id, e] of this.entries.entries()) {
      if (e.ownerType === "USER" && e.ownerId === userId) {
        this.entries.delete(id);
        this.deleteRow(id);
        count++;
      }
    }
    await this.persistJson("USER", userId);
    return count;
  }

  listAll(): MemoryEntry[] {
    return [...this.entries.values()];
  }

  count(): number {
    return this.entries.size;
  }

  private async persistJson(ownerType: OwnerType, ownerId?: string): Promise<void> {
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
      // non-fatal
    }
  }

  private nsDir(ownerType: OwnerType, ownerId?: string): string {
    if (ownerType === "SHARED") return path.join(this.basePath, "shared");
    if (ownerType === "SYSTEM") return path.join(this.basePath, "system");
    if (!ownerId) throw new Error("ownerId required for USER memory");
    return path.join(this.basePath, ownerId);
  }

  async load(): Promise<void> {
    await this.init();
    // If DB already has entries, skip JSON migration (already loaded)
    if (this.entries.size > 0) return;
    // Otherwise, migrate from JSON files if exist (FASE 1-5 compat)
    if (!fs.existsSync(this.basePath)) return;
    const namespaces = await fs.promises.readdir(this.basePath).catch(() => [] as string[]);
    for (const ns of namespaces) {
      const file = path.join(this.basePath, ns, "entries.json");
      if (!fs.existsSync(file)) continue;
      // Skip db file itself
      if (ns === "ev.db") continue;
      try {
        const raw = await fs.promises.readFile(file, "utf-8");
        const arr = JSON.parse(raw) as MemoryEntry[];
        for (const e of arr) {
          e.createdAt = new Date(e.createdAt);
          e.updatedAt = new Date(e.updatedAt);
          if (!this.entries.has(e.id)) {
            this.entries.set(e.id, e);
            this.upsertRow(e);
          }
        }
      } catch {
        // ignore
      }
    }
  }

  /** For tests: get db file path */
  getDbFile(): string {
    return this.dbFile;
  }

  /** For tests: raw SQL exec */
  execSql(sql: string): unknown {
    if (!this.db) return null;
    const db = this.db as { exec: (s: string) => unknown };
    return db.exec(sql);
  }
}
