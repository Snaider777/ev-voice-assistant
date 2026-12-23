import type { UserSession } from "./types.js";
import { randomUUID } from "node:crypto";
import { commandText, fold } from "../text.js";

/** Sentences that say who is speaking: "soy Sam", "no soy Alex, soy Sam", "te habla Sam". */
const INTRODUCES = "(?:no\\s+soy\\s+\\p{L}+[\\s,.]+)?(?:ahora\\s+)?(?:yo\\s+)?soy|(?:ahora\\s+)?(?:te\\s+)?habla|aqu[ií]\\s+habla|recuerda\\s+que\\s+soy|i\\s+am|i'm|this\\s+is";
/** Sentences that ask to change profile: "cambia a Sam", "ahora está Sam". */
const CHANGES =
  "aqu[ií]\\s+est[aá]|ahora\\s+est[aá]|(?:c[aá]mbia(?:me|te)?|cambiar|p[aá]sa(?:me|te)?)\\s+(?:al\\s+(?:perfil|usuario)\\s+(?:de\\s+)?|a\\s+)|switch\\s+to";
/** The name must come right after: "soy amigo de Sam" and "no soy Sam" never open Sam's profile (§11). */
const SWITCH_SENTENCE = new RegExp(
  "^(?:(?:hola|buenas|buenos\\s+d[ií]as|buenas\\s+(?:tardes|noches)|hello|hi)[\\s,.!]+(?:ev[\\s,.!]+)?)?" + `(?:(${INTRODUCES})|(?:${CHANGES}))\\s*(?:el\\s+|la\\s+)?(.+)$`,
  "isu",
);
/** How a request starts, for voice, which brings no commas: "soy Sam qué hora es". Compared without accents. */
const REQUEST_STARTS = new RegExp(
  "^(?:(?:por|a|de|en|con)\\s+)?(?:que|cual(?:es)?|quien(?:es)?|como|cuando|donde|cuant[oa]s?|what|who|when|where|how|can|please)\\b|" +
    "^(?:por\\s+favor|quiero|quisiera|necesito|puedes|podrias|me\\s+(?:puedes|podrias|gustaria)|sabes|hay|tengo)\\b|" +
    "^(?:abre|busca|investiga|pon|quita|dime|da|haz|crea|anota|apunta|recuerda|avisa|lee|muestra|ensena|manda|envia|escribe|cierra|sube|baja|pausa|reanuda|reproduce|" +
    "silencia|explica|cuenta|borra|elimina|olvida|compara|resume|traduce|ayuda|revisa|calcula|open|search|play|tell|remind)(?:me|nos|le|lo|la)?\\b",
);

/** Minimal view of the user registry needed to resolve a name. */
export interface UserMatcher {
  /** Id of the profile whose name or alias is exactly this text. */
  matchName(text: string): string | null;
  /** Who the text begins with, and where that name ends. */
  matchStart(text: string): { userId: string; end: number } | null;
}

export interface UserSwitch {
  userId: string;
  /** What was said after the name: "soy Sam, ¿qué hora es?" → "¿qué hora es?" */
  rest: string;
  /**
   * "clear": the name ends the sentence or a comma follows. "likely": a request comes right after it.
   * "doubtful": "soy Sam" and then something that may be part of the same idea.
   */
  certainty: "clear" | "likely" | "doubtful";
}

/** "Me llamo Sam" is common in dictated text, so it only introduces someone while EV does not know who is speaking. */
export function readIntroduction(text: string, users: UserMatcher): UserSwitch | null {
  return readUserSwitch(text.replace(/(?<!\p{L})(?:me\s+llamo|mi\s+nombre\s+es)(?!\p{L})/iu, "soy"), users);
}

/** Only names of registered profiles (or their configured aliases) count, so "soy programador" is nothing. */
export function readUserSwitch(text: string, users: UserMatcher): UserSwitch | null {
  const m = SWITCH_SENTENCE.exec(commandText(text));
  const name = m && users.matchStart(m[2]!);
  if (!name) return null;
  const { userId } = name;
  const after = m[2]!.slice(name.end).replace(/^\s+(?:por\s+favor|please)(?=\s*(?:[,.;:!?¿¡]|$))/i, "");
  const separated = /^\s*(?:[,.;:!?¿¡]+\s*(.*))?$/s.exec(after);
  if (separated) return { userId, rest: (separated[1] ?? "").trim(), certainty: "clear" };
  if (!/^\s/.test(after)) return null;
  const rest = after.trim().replace(/^y\s+/i, "");
  const joined = rest !== after.trim();
  if (REQUEST_STARTS.test(fold(rest)) || (m[1] && joined)) return { userId, rest, certainty: "likely" };
  // "Cambia a Sam el turno del lunes" is about a shift, not about the profile
  return m[1] ? { userId, rest, certainty: "doubtful" } : null;
}

/** The change of profile that the sentence asks for, when there is no doubt. */
export function parseUserSwitch(text: string, users: UserMatcher): UserSwitch | null {
  const said = readUserSwitch(text, users);
  return said?.certainty === "doubtful" ? null : said;
}

export function detectUserSwitchIntent(text: string, users: UserMatcher): string | null {
  return parseUserSwitch(text, users)?.userId ?? null;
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
