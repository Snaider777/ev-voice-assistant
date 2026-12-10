import type { UserProfile } from "./types.js";

/** Lowercase and strip accents so "Álex", "alex" and "ALEX" compare equal. */
export function foldName(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Builds the matchers for one profile: id, display name, spoken name and configured aliases. */
function profileMatchers(profile: UserProfile): RegExp[] {
  const words = new Set([profile.id, profile.displayName, profile.spokenName].map(foldName));
  const out = [...words].filter(Boolean).map((w) => new RegExp(`\\b${escapeRegExp(w).replace(/\s+/g, "\\s+")}\\b`));
  for (const alias of profile.aliases ?? []) {
    const folded = foldName(alias);
    const looksLikeRegex = /[\\()[\]|?*+]/.test(alias);
    try {
      out.push(looksLikeRegex ? new RegExp(folded) : new RegExp(`\\b${escapeRegExp(folded).replace(/\s+/g, "\\s+")}\\b`));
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
    const folded = foldName(text);
    for (const profile of this.profiles.values()) {
      if (profileMatchers(profile).some((re) => re.test(folded))) return profile.id;
    }
    return null;
  }

  /** "¿Eres Alex o Sam?" built from the registered profiles (§6). */
  whoAreYouQuestion(): string {
    const names = [...this.profiles.values()].map((p) => p.displayName);
    if (names.length === 0) return "¿Quién eres?";
    if (names.length === 1) return `¿Eres ${names[0]}?`;
    return `¿Eres ${names.slice(0, -1).join(", ")} o ${names[names.length - 1]}?`;
  }
}
