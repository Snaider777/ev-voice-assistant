import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { MemoryCategoryValues, OwnerTypeValues, type MemoryEntry, type OwnerType } from "./types.js";

const StoredEntrySchema = z.object({
  id: z.string().min(1),
  ownerType: z.enum(OwnerTypeValues),
  ownerId: z.string().min(1).nullish().transform((v) => v ?? undefined),
  category: z.enum(MemoryCategoryValues),
  content: z.string(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

/** Checks a stored row; null when it is damaged or has no owner. */
export function toEntry(raw: unknown): MemoryEntry | null {
  const parsed = StoredEntrySchema.safeParse(raw);
  if (!parsed.success || (parsed.data.ownerType === "USER" && !parsed.data.ownerId)) return null;
  return parsed.data;
}

/** Folder of one owner inside the memory folder. */
export function ownerDir(basePath: string, ownerType: OwnerType, ownerId?: string): string {
  if (ownerType === "SHARED") return path.join(basePath, "shared");
  if (ownerType === "SYSTEM") return path.join(basePath, "system");
  if (!ownerId) throw new Error("ownerId required for USER memory");
  if (!/^[a-z0-9_-]+$/i.test(ownerId)) throw new Error(`Invalid owner id: ${ownerId}`);
  return path.join(basePath, ownerId);
}

/** Writes to a temporary file and renames it, so a crash never leaves half a file. */
export async function writeFileAtomic(file: string, data: string | Uint8Array): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.promises.open(tmp, "w");
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(tmp, file);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** Antivirus and OneDrive hold files for a moment, and Windows then refuses the rename. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 4 || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw e;
      await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
    }
  }
}

/** Moves a damaged file aside instead of overwriting it. Returns the copy's path. */
export async function setAside(file: string): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const copy = `${file}.corrupt-${stamp}`;
  await renameWithRetry(file, copy);
  return copy;
}

/** Entries of every owner stored as JSON, or only of files older than `before`. A damaged file is kept aside, never overwritten. */
export async function readJsonEntries(basePath: string, before = Infinity): Promise<MemoryEntry[]> {
  const dirs = await fs.promises.readdir(basePath, { withFileTypes: true }).catch(() => []);
  const out: MemoryEntry[] = [];
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const file = path.join(basePath, dir.name, "entries.json");
    if (!fs.existsSync(file) || (await fs.promises.stat(file)).mtimeMs >= before) continue;
    const raw = await fs.promises.readFile(file, "utf-8");
    let list: unknown;
    try {
      list = JSON.parse(raw);
    } catch {
      list = null;
    }
    if (!Array.isArray(list)) {
      await setAside(file);
      continue;
    }
    for (const item of list) {
      const entry = toEntry(item);
      if (entry) out.push(entry);
    }
  }
  return out;
}

const PendingSchema = z.object({ saved: z.array(z.string()), removed: z.array(z.string()) });
/** Ids of the memories saved and deleted without the database. No content: that stays in the file of its owner. */
export type PendingChanges = z.infer<typeof PendingSchema>;

const pendingFile = (basePath: string): string => path.join(basePath, "pending.json");

export async function readPending(basePath: string): Promise<PendingChanges | null> {
  try {
    return PendingSchema.parse(JSON.parse(await fs.promises.readFile(pendingFile(basePath), "utf-8")));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (!(e instanceof SyntaxError || e instanceof z.ZodError)) throw e; // a locked file can be tried again
    await setAside(pendingFile(basePath));
    return null;
  }
}

export async function writePending(basePath: string, pending: PendingChanges | null): Promise<void> {
  if (pending) return writeFileAtomic(pendingFile(basePath), JSON.stringify(pending));
  await fs.promises.rm(pendingFile(basePath), { force: true });
}

export function sameOwner(e: MemoryEntry, ownerType: OwnerType, ownerId?: string): boolean {
  return e.ownerType === ownerType && (ownerType !== "USER" || e.ownerId === ownerId);
}
