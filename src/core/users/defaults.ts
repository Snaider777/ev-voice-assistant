import { z } from "zod";
import type { PermissionMode } from "../permissions/types.js";
import type { UserProfile } from "./types.js";

/**
 * Profiles come from configuration (§59): `config/default.json` ships two neutral example
 * profiles and `config/local.json` (ignored by git) replaces them with the real household.
 */
export const ProfileConfigSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/, "El id del perfil debe ir en minúsculas, sin espacios"),
  displayName: z.string().min(1),
  spokenName: z.string().min(1).optional(),
  language: z.string().min(2).optional(),
  responseStyle: z.enum(["concise", "detailed"]).optional(),
  voice: z.string().min(1).optional(),
  speechRate: z.number().min(0.25).max(4).optional(),
  preferredBrowser: z.string().min(1).optional(),
  permissionsMode: z.enum(["SAFE", "NORMAL", "AUTONOMOUS"]).optional(),
  aliases: z.array(z.string().min(1)).optional(),
  persona: z.string().optional(),
  greetingFollowUp: z.string().optional(),
});

export type ProfileConfig = z.infer<typeof ProfileConfigSchema>;

/** Neutral example household used when no local configuration exists. */
export const EXAMPLE_PROFILES: readonly ProfileConfig[] = Object.freeze([
  { id: "alex", displayName: "Alex", spokenName: "Álex", responseStyle: "concise", permissionsMode: "NORMAL" },
  { id: "sam", displayName: "Sam", spokenName: "Sam", responseStyle: "detailed", permissionsMode: "SAFE" },
]);

/** `fallbackMode` is `permissions.defaultMode` of the configuration, for profiles without their own mode. */
export function profileFromConfig(cfg: ProfileConfig, fallbackLanguage = "es", fallbackMode: PermissionMode = "NORMAL"): UserProfile {
  const parsed = ProfileConfigSchema.parse(cfg);
  const language = parsed.language ?? fallbackLanguage;
  const mode = parsed.permissionsMode ?? fallbackMode;
  const profile: UserProfile = {
    id: parsed.id,
    displayName: parsed.displayName,
    spokenName: parsed.spokenName ?? parsed.displayName,
    language,
    preferences: {
      language,
      responseStyle: parsed.responseStyle ?? "concise",
      voice: parsed.voice ?? "default",
      speechRate: parsed.speechRate ?? 1.0,
      preferredBrowser: parsed.preferredBrowser ?? "edge",
      confirmationMode: mode.toLowerCase(),
    },
    memoryNamespace: parsed.id,
    permissions: { mode },
  };
  if (parsed.aliases?.length) profile.aliases = [...parsed.aliases];
  if (parsed.persona) profile.persona = parsed.persona;
  if (parsed.greetingFollowUp) profile.greetingFollowUp = parsed.greetingFollowUp;
  return profile;
}

export function profilesFromConfig(list: readonly ProfileConfig[], fallbackLanguage = "es", fallbackMode: PermissionMode = "NORMAL"): UserProfile[] {
  return list.map((p) => profileFromConfig(p, fallbackLanguage, fallbackMode));
}

function withOverrides(base: UserProfile, overrides: Partial<UserProfile>): UserProfile {
  return {
    ...base,
    ...overrides,
    preferences: { ...base.preferences, ...(overrides.preferences ?? {}) },
    permissions: overrides.permissions ?? base.permissions,
  };
}

/** First example profile ("Alex", spoken "Álex", NORMAL). Handy for tests and demos. */
export function createPrimaryProfile(overrides: Partial<UserProfile> = {}): UserProfile {
  return withOverrides(profileFromConfig(EXAMPLE_PROFILES[0]!), overrides);
}

/** Second example profile ("Sam", SAFE, detailed answers). Handy for tests and demos. */
export function createSecondaryProfile(overrides: Partial<UserProfile> = {}): UserProfile {
  return withOverrides(profileFromConfig(EXAMPLE_PROFILES[1]!), overrides);
}
