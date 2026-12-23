import { fold } from "../text.js";
import type { UserProfile } from "./types.js";

/** Lowercase and strip accents so "Álex", "alex" and "ALEX" compare equal. */
export const foldName = fold;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type Where = "whole" | "start" | "inside";

/** Builds the matchers for one profile: id, display name, spoken name and configured aliases. */
function profileMatchers(profile: UserProfile, where: Where): RegExp[] {
  const anchored = (source: string): RegExp => new RegExp(where === "whole" ? `^(?:${source})$` : `^(?:${source})(?![a-z0-9])`);
  const literal = (word: string): RegExp => {
    const source = escapeRegExp(word).replace(/\s+/g, "\\s+");
    return where === "inside" ? new RegExp(`\\b${source}\\b`) : anchored(source);
  };
  const words = new Set([profile.id, profile.displayName, profile.spokenName].map(foldName));
  const out = [...words].filter(Boolean).map(literal);
  for (const alias of profile.aliases ?? []) {
    const folded = foldName(alias);
    const looksLikeRegex = /[\\()[\]|?*+]/.test(alias);
    try {
      out.push(!looksLikeRegex ? literal(folded) : where === "inside" ? new RegExp(folded) : anchored(folded));
    } catch {
      // Invalid alias pattern: ignore it instead of breaking voice recognition
    }
  }
  return out;
}

export class UserRegistry {
  private profiles = new Map<string, UserProfile>();

  register(profile: UserProfile): void {
    if (this.profiles.has(profile.id)) {
      throw new Error(`Profile already exists: ${profile.id}`);
    }
    this.profiles.set(profile.id, structuredClone(profile));
  }

  upsert(profile: UserProfile): void {
    this.profiles.set(profile.id, structuredClone(profile));
  }

  get(id: string): UserProfile | undefined {
    const p = this.profiles.get(id);
    return p ? structuredClone(p) : undefined;
  }

  getAll(): UserProfile[] {
    return [...this.profiles.values()].map((p) => structuredClone(p));
  }

  ids(): string[] {
    return [...this.profiles.keys()];
  }

  has(id: string): boolean {
    return this.profiles.has(id);
  }

  delete(id: string): boolean {
    return this.profiles.delete(id);
  }

  count(): number {
    return this.profiles.size;
  }

  /** Returns the id of the registered user whose name (or alias) appears in the text, or null. */
  matchInText(text: string): string | null {
    return this.match(text, "inside")?.userId ?? null;
  }

  /** Same, but the text must be the name and nothing else. */
  matchName(text: string): string | null {
    return this.match(text.trim(), "whole")?.userId ?? null;
  }

  /** Who the text begins with, and where that name ends: "Sam qué hora es" → sam, 3. */
  matchStart(text: string): { userId: string; end: number } | null {
    const match = this.match(text, "start");
    // Without its accents the text may have another length, and then the position is of no use
    return match && foldName(text).length === text.length ? match : null;
  }

  /** The first profile that matches; at the start of a sentence, the one with the longest name. */
  private match(text: string, where: Where): { userId: string; end: number } | null {
    const folded = foldName(text);
    let best: { userId: string; end: number } | null = null;
    for (const profile of this.profiles.values()) {
      const ends = profileMatchers(profile, where).flatMap((re) => re.exec(folded)?.[0].length ?? []);
      if (ends.length > 0 && Math.max(...ends) > (best?.end ?? -1)) best = { userId: profile.id, end: Math.max(...ends) };
      if (best && where !== "start") return best;
    }
    return best;
  }

  /** "¿Eres Alex o Sam?" built from the registered profiles (§6). */
  whoAreYouQuestion(): string {
    const names = [...this.profiles.values()].map((p) => p.displayName);
    if (names.length === 0) return "¿Quién eres?";
    if (names.length === 1) return `¿Eres ${names[0]}?`;
    return `¿Eres ${names.slice(0, -1).join(", ")} o ${names[names.length - 1]}?`;
  }
}
