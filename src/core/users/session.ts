import type { UserSession } from "./types.js";
import { randomUUID } from "node:crypto";

/** Phrases that announce who is speaking or ask to change profile (§11). */
const SWITCH_PHRASE = /\b(?:soy|cambia\s+a|cambiar\s+a|ahora\s+est[aá]|recuerda\s+que\s+soy|i\s+am|i'm|switch\s+to)(?=[\s,.:;!?]|$)/i;

/** Minimal view of the user registry needed to resolve a name. */
export interface UserMatcher {
  matchInText(text: string): string | null;
}

/**
 * Detects switching intents §11: "soy Alex", "cambia a Sam", "ahora está Sam".
 * Only names of registered profiles (or their configured aliases) count, so
 * "soy programador" never switches profiles.
 */
export function detectUserSwitchIntent(text: string, users: UserMatcher): string | null {
  const m = SWITCH_PHRASE.exec(text);
  if (!m) return null;
  return users.matchInText(text.slice(m.index));
}

export class SessionManager {
  private activeUserId: string | null = null;
  private sessions = new Map<string, UserSession>();

  constructor(initialUserId?: string) {
    if (initialUserId) this.switchUser(initialUserId);
  }

  getActiveUserId(): string | null {
    return this.activeUserId;
  }

  getSession(userId: string): UserSession | undefined {
    return this.sessions.get(userId);
  }

  getActiveSession(): UserSession | undefined {
    if (!this.activeUserId) return undefined;
    return this.sessions.get(this.activeUserId);
  }

  /** Switch to user — isolates previous context, creates new session §11 */
  switchUser(userId: string): UserSession {
    const now = new Date();
    const session: UserSession = {
      userId,
      startedAt: now,
      lastActivityAt: now,
      contextId: randomUUID(),
    };
    this.sessions.set(userId, session);
    this.activeUserId = userId;
    return session;
  }

  touch(): void {
    if (!this.activeUserId) return;
    const s = this.sessions.get(this.activeUserId);
    if (s) s.lastActivityAt = new Date();
  }

  /** Active user check — returns clarification message if none */
  requireActiveUser(): string {
    if (!this.activeUserId) {
      throw new Error("NO_ACTIVE_USER: No pude identificarte con suficiente confianza. ¿Quién eres?");
    }
    return this.activeUserId;
  }

  listSessions(): UserSession[] {
    return [...this.sessions.values()];
  }
}
