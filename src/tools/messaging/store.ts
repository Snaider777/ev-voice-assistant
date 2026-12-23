import { randomUUID } from "node:crypto";
import type { MessageDraft, PendingConfirmation } from "./types.js";

export class MessagingStore {
  private drafts = new Map<string, MessageDraft>();
  private pending = new Map<string, PendingConfirmation>();

  // Drafts — §27: drafting allowed without confirmation, isolated per user
  createDraft(params: { to: string; text: string; userId: string; channel?: string; url?: string; chat?: string }): MessageDraft {
    const draft: MessageDraft = {
      id: randomUUID(),
      to: params.to,
      text: params.text,
      channel: params.channel ?? "generic",
      createdAt: new Date(),
      createdBy: params.userId,
      status: "draft",
      url: params.url,
      chat: params.chat,
    };
    this.drafts.set(draft.id, draft);
    return draft;
  }

  getDraft(id: string): MessageDraft | undefined {
    return this.drafts.get(id);
  }

  listDrafts(userId: string): MessageDraft[] {
    return [...this.drafts.values()].filter((d) => d.createdBy === userId && d.status === "draft");
  }

  /** Last message the user prepared and has not sent. */
  latestDraft(userId: string): MessageDraft | undefined {
    return this.listDrafts(userId).at(-1);
  }

  listAllDrafts(): MessageDraft[] {
    return [...this.drafts.values()];
  }

  // Pending confirmations — §27, §33 HIGH requires ask
  createPending(params: { userId: string; action: string; payload: unknown; message: string }): PendingConfirmation {
    const p: PendingConfirmation = {
      id: randomUUID(),
      userId: params.userId,
      action: params.action,
      payload: params.payload,
      createdAt: new Date(),
      message: params.message,
    };
    this.pending.set(p.id, p);
    return p;
  }

  getPending(id: string): PendingConfirmation | undefined {
    return this.pending.get(id);
  }

  consumePending(id: string, userId: string): PendingConfirmation | undefined {
    const p = this.pending.get(id);
    if (!p) return undefined;
    if (p.userId !== userId) throw new Error(`FORBIDDEN: pending ${id} belongs to ${p.userId}`);
    this.pending.delete(id);
    return p;
  }

  cancelPending(id: string, userId: string): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    if (p.userId !== userId) throw new Error(`FORBIDDEN: pending ${id} belongs to ${p.userId}`);
    this.pending.delete(id);
    return true;
  }

  // Isolation check: drafts are private per user, never leak
  getDraftForUser(id: string, userId: string): MessageDraft | undefined {
    const d = this.drafts.get(id);
    if (!d) return undefined;
    if (d.createdBy !== userId) return undefined;
    return d;
  }

  markSent(id: string, userId: string): MessageDraft | undefined {
    return this.setStatus(id, userId, "sent");
  }

  setStatus(id: string, userId: string, status: MessageDraft["status"]): MessageDraft | undefined {
    const d = this.drafts.get(id);
    if (!d) return undefined;
    if (d.createdBy !== userId) throw new Error(`FORBIDDEN: draft ${id} belongs to ${d.createdBy}`);
    d.status = status;
    return d;
  }

  clear(): void {
    this.drafts.clear();
    this.pending.clear();
  }
}
