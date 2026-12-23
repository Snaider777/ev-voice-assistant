import { randomUUID } from "node:crypto";
import { z } from "zod";
import { OwnedJsonStore, SHARED_OWNER } from "./jsonStore.js";

const IsoDate = z.string().refine((v) => !Number.isNaN(Date.parse(v)), "Invalid date");

export const ReminderSchema = z.object({
  id: z.string().min(1),
  ownerId: z.string().min(1),
  text: z.string().min(1),
  dueAt: IsoDate,
  createdAt: IsoDate,
  /** Set once it was announced; it never fires again. */
  deliveredAt: IsoDate.optional(),
});
export type Reminder = z.infer<typeof ReminderSchema>;

/** Delivered reminders are kept for a while, then dropped. */
const KEEP_DELIVERED_MS = 7 * 24 * 60 * 60_000;

/** Private reminders, one file per user (§54). */
export class ReminderStore {
  private readonly store: OwnedJsonStore<Reminder>;
  private readonly listeners = new Set<() => void>();

  constructor(dir: string, private readonly now: () => number = Date.now) {
    this.store = new OwnedJsonStore(dir, "reminders.json", ReminderSchema);
  }

  add(ownerId: string, text: string, dueAt: Date): Reminder {
    if (ownerId === SHARED_OWNER) throw new Error("Reminders belong to one user");
    const reminder: Reminder = {
      id: randomUUID(),
      ownerId,
      text,
      dueAt: dueAt.toISOString(),
      createdAt: new Date(this.now()).toISOString(),
    };
    this.store.write(ownerId, [...this.store.read(ownerId), reminder]);
    this.changed();
    return reminder;
  }

  /** Pending reminders of one user, the next one first. */
  list(ownerId: string): Reminder[] {
    return this.store
      .read(ownerId)
      .filter((r) => r.deliveredAt === undefined)
      .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
  }

  remove(ownerId: string, id: string): boolean {
    const items = this.store.read(ownerId);
    const rest = items.filter((r) => r.id !== id);
    if (rest.length === items.length) return false;
    this.store.write(ownerId, rest);
    this.changed();
    return true;
  }

  /** Every user's pending reminders. For the scheduler only: never show them to someone else. */
  pendingOfEveryone(): Reminder[] {
    return this.store.owners().filter((o) => o !== SHARED_OWNER).flatMap((o) => this.list(o));
  }

  markDelivered(reminder: Pick<Reminder, "id" | "ownerId">): void {
    const now = this.now();
    const items = this.store
      .read(reminder.ownerId)
      .map((r) => (r.id === reminder.id ? { ...r, deliveredAt: new Date(now).toISOString() } : r))
      .filter((r) => r.deliveredAt === undefined || now - Date.parse(r.deliveredAt) < KEEP_DELIVERED_MS);
    this.store.write(reminder.ownerId, items);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}

export interface Clock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  // Never keeps the process alive by itself
  setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * Longest single wait. Timers overflow above 2^31 ms and drift while the PC sleeps or its
 * clock changes, so far reminders are simply checked again every minute.
 */
export const MAX_WAIT_MS = 60_000;

export interface ReminderSchedulerOptions {
  store: ReminderStore;
  /** Announces it. Return false (or throw) if it could not be announced yet: it is tried again. */
  onDue(reminder: Reminder): void | boolean | Promise<void | boolean>;
  clock?: Clock;
  onError?(error: unknown): void;
}

/** Announces each reminder once, including those that came due while EV was closed. */
export class ReminderScheduler {
  private readonly clock: Clock;
  private timer: unknown = null;
  private running = false;
  private stopListening: (() => void) | null = null;
  private readonly inProgress = new Set<string>();
  /** Announced now, even if the disk refused to save it: never announce twice. */
  private readonly announced = new Set<string>();

  constructor(private readonly opts: ReminderSchedulerOptions) {
    this.clock = opts.clock ?? systemClock;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopListening = this.opts.store.onChange(() => this.schedule());
    void this.check();
  }

  stop(): void {
    this.running = false;
    this.stopListening?.();
    this.stopListening = null;
    this.clearTimer();
  }

  /** Announces what is due. Also call it when the active user changes. */
  async check(): Promise<void> {
    if (!this.running) return;
    try {
      const now = this.clock.now();
      const due = this.pending().filter((r) => Date.parse(r.dueAt) <= now && !this.inProgress.has(r.id));
      for (const reminder of due) this.inProgress.add(reminder.id);
      for (const reminder of due) await this.deliver(reminder);
    } catch (e) {
      this.opts.onError?.(e);
    }
    this.schedule();
  }

  private async deliver(reminder: Reminder): Promise<void> {
    try {
      // Stopped, or deleted while an earlier one was being announced
      if (!this.running || !this.opts.store.list(reminder.ownerId).some((r) => r.id === reminder.id)) return;
      if ((await this.opts.onDue(reminder)) === false) return;
      this.announced.add(reminder.id);
      this.opts.store.markDelivered(reminder);
    } catch (e) {
      this.opts.onError?.(e);
    } finally {
      this.inProgress.delete(reminder.id);
    }
  }

  private pending(): Reminder[] {
    return this.opts.store.pendingOfEveryone().filter((r) => !this.announced.has(r.id));
  }

  private schedule(): void {
    this.clearTimer();
    if (!this.running) return;
    let wait = MAX_WAIT_MS;
    try {
      const now = this.clock.now();
      // Overdue ones still here were postponed by onDue: they wait for the next check
      for (const r of this.pending()) {
        const left = Date.parse(r.dueAt) - now;
        if (left > 0) wait = Math.min(wait, left);
      }
    } catch (e) {
      this.opts.onError?.(e);
    }
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      void this.check();
    }, wait);
  }

  private clearTimer(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }
}
