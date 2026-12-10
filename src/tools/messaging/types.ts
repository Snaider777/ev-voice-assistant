export interface MessageDraft {
  id: string;
  to: string; // recipient e.g. "Juan", email, phone
  channel?: string; // whatsapp, email, telegram, etc.
  text: string;
  createdAt: Date;
  createdBy: string; // userId
  status: "draft" | "sent" | "cancelled";
  url?: string; // browser url where draft was prepared
}

export interface PendingConfirmation {
  id: string;
  userId: string;
  action: string; // e.g. "send_message"
  payload: unknown;
  createdAt: Date;
  message: string; // human-readable confirmation prompt
}
