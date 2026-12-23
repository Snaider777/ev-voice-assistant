export interface MessageDraft {
  id: string;
  to: string; // recipient e.g. "Juan", email, phone
  channel?: string; // whatsapp, email, telegram, etc.
  text: string;
  createdAt: Date;
  createdBy: string; // userId
  /** "unconfirmed": it left the text box but the send could not be verified, so it is never retried alone. */
  status: "draft" | "sending" | "sent" | "unconfirmed" | "cancelled";
  url?: string; // browser url where draft was prepared
  /** Exact chat found for the recipient. */
  chat?: string;
}

export interface PendingConfirmation {
  id: string;
  userId: string;
  action: string; // e.g. "send_message"
  payload: unknown;
  createdAt: Date;
  message: string; // human-readable confirmation prompt
}

/** Real messaging channel. Both calls throw a BrowserError unless the result was read back from the page. */
export interface WhatsAppMessenger {
  /** Finds the chat and leaves the text written, without sending. Returns the exact name of the chat. */
  writeDraft(userId: string, to: string, text: string, signal?: AbortSignal): Promise<{ chat: string }>;
  /** Sends that text in that chat. Resolves only when WhatsApp shows it as sent. */
  send(userId: string, chat: { chat: string; to: string }, text: string, signal?: AbortSignal): Promise<void>;
}
