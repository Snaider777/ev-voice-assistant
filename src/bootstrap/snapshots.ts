import type { MemoryEntry } from "../core/memory/types.js";
import type { NoteStore } from "../tools/productivity/notes.js";
import type { ReminderStore } from "../tools/productivity/reminders.js";
import { describeWhen } from "../tools/productivity/when.js";
import type { SnapshotItem, SnapshotTopic } from "../ui/desktopBridge.js";

export interface SnapshotSources {
  /** null when memory is turned off. */
  memory: { recallForUser(userId: string): MemoryEntry[]; forget(id: string, userId: string): Promise<boolean> } | null;
  notes: Pick<NoteStore, "list" | "remove">;
  reminders: Pick<ReminderStore, "list" | "remove">;
  timeZone?: string;
  now?: () => Date;
}

const CATEGORY_NAMES: Record<string, string> = {
  USER_PREFERENCE: "Preferencia",
  PROJECT_CONTEXT: "Proyecto",
  WORKFLOW: "Rutina",
  CONTACT: "Contacto",
  REMINDER: "Recordatorio",
  CONVERSATION_SUMMARY: "Resumen",
  SHARED_MEMORY: "Compartido",
};

/** Lists and deletes what the panels show. Every call names the user: only their data and the shared items (§12, §54). */
export class Snapshots {
  constructor(private readonly sources: SnapshotSources) {}

  list(topic: SnapshotTopic, userId: string): SnapshotItem[] {
    const { notes, reminders, timeZone, now } = this.sources;
    switch (topic) {
      case "memory":
        return this.memories(userId)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .map((e) => ({ id: e.id, text: e.content, detail: CATEGORY_NAMES[e.category] ?? "Recuerdo", shared: e.ownerType === "SHARED" }));
      case "notes":
        return notes.list(userId).map((n) => ({ id: n.id, text: n.text, detail: this.date(n.createdAt), shared: n.shared }));
      case "reminders": {
        const current = now?.() ?? new Date();
        return reminders.list(userId).map((r) => ({ id: r.id, text: r.text, detail: describeWhen(new Date(r.dueAt), { now: current, timeZone }) }));
      }
    }
  }

  /** False when this user has no such item. */
  async remove(topic: SnapshotTopic, id: string, userId: string): Promise<boolean> {
    if (topic === "notes") return this.sources.notes.remove(userId, id);
    if (topic === "reminders") return this.sources.reminders.remove(userId, id);
    if (!this.memories(userId).some((e) => e.id === id)) return false;
    return this.sources.memory!.forget(id, userId);
  }

  private memories(userId: string): MemoryEntry[] {
    return (this.sources.memory?.recallForUser(userId) ?? []).filter(
      (e) => e.ownerType === "SHARED" || (e.ownerType === "USER" && e.ownerId === userId),
    );
  }

  private date(iso: string): string {
    const { timeZone } = this.sources;
    return new Date(iso).toLocaleDateString("es", { day: "numeric", month: "short", ...(timeZone ? { timeZone } : {}) });
  }
}
