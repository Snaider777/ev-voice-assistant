import type { UserProfile } from "../core/users/types.js";
import { reminderAnnouncement, type Reminder } from "../tools/productivity/index.js";
import type { Conversation } from "../voice/conversation.js";

export interface ReminderAnnouncerDeps {
  conversation: Pick<Conversation, "announce" | "notify" | "hasQuestion">;
  getActiveUserId: () => string | null;
  getProfile: (userId: string) => UserProfile | undefined;
  timeZone?: string;
  now?: () => number;
}

/**
 * Tells a reminder only to its owner. With someone else at the PC it says once that there is one, without its
 * content, and returns false so the scheduler keeps it until the owner is back. It also waits while EV has a
 * question open: "vale" said to the reminder would answer the question.
 */
export function createReminderAnnouncer(deps: ReminderAnnouncerDeps): (reminder: Reminder) => boolean {
  const hinted = new Set<string>();
  return (reminder) => {
    if (deps.conversation.hasQuestion()) return false;
    if (deps.getActiveUserId() === reminder.ownerId) {
      hinted.delete(reminder.id);
      const text = reminderAnnouncement(reminder, { now: (deps.now ?? Date.now)(), timeZone: deps.timeZone });
      deps.conversation.announce({ text, userId: reminder.ownerId });
      return true;
    }
    if (!hinted.has(reminder.id)) {
      hinted.add(reminder.id);
      const owner = deps.getProfile(reminder.ownerId)?.displayName;
      if (owner) deps.conversation.notify(`Hay un recordatorio para ${owner}.`);
    }
    return false;
  };
}
