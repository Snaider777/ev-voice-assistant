import { randomUUID } from "node:crypto";
import { z } from "zod";
import { OwnedJsonStore, SHARED_OWNER } from "./jsonStore.js";

export const NoteSchema = z.object({
  id: z.string().min(1),
  /** Who wrote it, also for shared notes. */
  authorId: z.string().min(1),
  shared: z.boolean(),
  text: z.string().min(1),
  createdAt: z.string(),
});
export type Note = z.infer<typeof NoteSchema>;

/** Notes per user, plus the shared ones everyone can read and delete (§54). */
export class NoteStore {
  private readonly store: OwnedJsonStore<Note>;

  constructor(dir: string, private readonly now: () => number = Date.now) {
    this.store = new OwnedJsonStore(dir, "notes.json", NoteSchema);
  }

  add(userId: string, text: string, shared = false): Note {
    if (userId === SHARED_OWNER) throw new Error("A note needs an author");
    const note: Note = { id: randomUUID(), authorId: userId, shared, text, createdAt: new Date(this.now()).toISOString() };
    const owner = shared ? SHARED_OWNER : userId;
    this.store.write(owner, [...this.store.read(owner), note]);
    return note;
  }

  /** The user's own notes and the shared ones, newest first. */
  list(userId: string): Note[] {
    return [...this.store.read(userId), ...this.store.read(SHARED_OWNER)].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  /** False when this user has no such note; someone else's private note looks the same as a missing one. */
  remove(userId: string, id: string): boolean {
    for (const owner of [userId, SHARED_OWNER]) {
      const items = this.store.read(owner);
      const rest = items.filter((n) => n.id !== id);
      if (rest.length === items.length) continue;
      this.store.write(owner, rest);
      return true;
    }
    return false;
  }
}
