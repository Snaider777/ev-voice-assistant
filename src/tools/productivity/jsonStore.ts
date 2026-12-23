import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { z } from "zod";

/** Owner of the data everyone in the house can see (§54). No profile may use this id. */
export const SHARED_OWNER = "shared";

const OWNER_ID = /^[a-z0-9_-]{1,64}$/i;

/** One JSON list per owner: <dir>/<ownerId>/<file>. Writes are atomic and synchronous, so two calls never overlap. */
export class OwnedJsonStore<T> {
  private readonly cache = new Map<string, T[]>();

  constructor(
    private readonly dir: string,
    private readonly fileName: string,
    private readonly itemSchema: z.ZodType<T>,
  ) {}

  read(ownerId: string): T[] {
    const cached = this.cache.get(ownerId);
    if (cached) return [...cached];
    const items = this.load(this.fileFor(ownerId));
    this.cache.set(ownerId, items);
    return [...items];
  }

  /** Throws when it could not be saved; what was in memory stays as it was. */
  write(ownerId: string, items: readonly T[]): void {
    const file = this.fileFor(ownerId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(items, null, 2), "utf-8");
      replaceFile(tmp, file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    this.cache.set(ownerId, [...items]);
  }

  /** Owners with a file on disk. */
  owners(): string[] {
    if (!fs.existsSync(this.dir)) return [];
    return fs
      .readdirSync(this.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && OWNER_ID.test(d.name) && fs.existsSync(path.join(this.dir, d.name, this.fileName)))
      .map((d) => d.name);
  }

  private fileFor(ownerId: string): string {
    if (!OWNER_ID.test(ownerId)) throw new Error(`Invalid owner id: ${ownerId}`);
    return path.join(this.dir, ownerId, this.fileName);
  }

  private load(file: string): T[] {
    if (!fs.existsSync(file)) return [];
    // A read error (file locked) must not look like an empty list, or the next write would erase it
    const raw = fs.readFileSync(file, "utf-8");
    try {
      return this.itemSchema.array().parse(JSON.parse(raw));
    } catch {
      // Keep the damaged file for repair instead of overwriting it
      fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      return [];
    }
  }
}

/** Antivirus and OneDrive hold files for a moment, and Windows then refuses the rename. */
function replaceFile(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 4 || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}
