import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { EXAMPLE_PROFILES, ProfileConfigSchema } from "../core/users/defaults.js";

// Load .env if present (non-fatal)
dotenv.config();

export const LLMProviderSchema = z.enum(["mock", "openai", "anthropic", "gemini", "ollama", "openai-compatible"]);
export const STTProviderSchema = z.enum(["mock", "whisper", "faster-whisper", "vosk"]);
export const TTSProviderSchema = z.enum(["mock", "piper", "kokoro", "edge-tts", "microsoft", "windows-tts", "google-tts"]);
export const SearchProviderSchema = z.enum(["mock", "brave", "fetch"]);
export const PermissionModeSchema = z.enum(["SAFE", "NORMAL", "AUTONOMOUS"]);

export const GeminiAccountSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  accountIndex: z.number().int().nonnegative(),
  url: z.string().min(1),
});

/** Música: plataforma por defecto, modo de playlist y playlist de Spotify por usuario (§9 preferencias por usuario). */
export const MusicConfigSchema = z.object({
  defaultPlatform: z.enum(["spotify", "youtube"]).default("spotify"),
  defaultPlaylistMode: z.enum(["shuffle", "linear", "default"]).default("shuffle"),
  playlists: z
    .record(z.string(), z.string().regex(/^https:\/\/open\.spotify\.com\/playlist\/[A-Za-z0-9]+/, "Debe ser un enlace de playlist de open.spotify.com"))
    .default({}),
});

export const AppConfigSchema = z.object({
  llm: z.object({
    provider: LLMProviderSchema,
    model: z.string().min(1),
    baseUrl: z.string().nullable().optional(),
    apiKey: z.string().optional(),
  }),
  stt: z.object({ provider: STTProviderSchema }),
  tts: z.object({
    provider: TTSProviderSchema,
    voice: z.string().min(1),
    speed: z.number().min(0.25).max(4),
    pitch: z.number().min(0.5).max(2),
    volume: z.number().min(0).max(1),
  }),
  wakeWord: z.object({
    phrases: z.array(z.string().min(1)).min(1),
    sensitivity: z.number().min(0).max(1),
  }),
  browser: z.object({
    profileBase: z.string().min(1),
    allowPersonalBrowser: z.boolean(),
  }),
  permissions: z.object({
    defaultMode: PermissionModeSchema,
  }),
  search: z
    .object({
      provider: SearchProviderSchema,
      apiKey: z.string().nullable().optional(),
    })
    .default({ provider: "mock", apiKey: null }),
  memory: z.object({
    enabled: z.boolean(),
    basePath: z.string().min(1),
  }),
  language: z.string().min(2),
  debugLogging: z.boolean(),
  autoStart: z.boolean(),
  /** Household profiles (§5, §59). config/local.json replaces this list with the real users. */
  profiles: z.array(ProfileConfigSchema).min(1).default(() => EXAMPLE_PROFILES.map((p) => ({ ...p }))),
  /** Profile ids, derived from `profiles` (kept for older configs and callers). */
  users: z.array(z.string().min(1)).optional(),
  /** BCP 47 locale for dates and times, e.g. "es-ES" or "es-MX". */
  locale: z.string().min(2).default("es"),
  /** IANA time zone, e.g. "America/Mexico_City". Empty means the system time zone. */
  timeZone: z.string().optional(),
  /** Extra TTS pronunciations (§17), e.g. { "PostgreSQL": "Postgres" }. */
  pronunciations: z.record(z.string(), z.string()).default({}),
  assistant: z
    .object({
      /** Private household context for the LLM (who lives here, region). Keep it in config/local.json. */
      sharedContext: z.string().default(""),
    })
    .default({}),
  antigravity: z
    .object({
      /** Folders where EV looks for projects to open in Antigravity / VS Code. */
      projectRoots: z.array(z.string().min(1)).default([]),
    })
    .default({}),
  /** Vocabulary hint for Whisper. Profile names are appended automatically. */
  whisperPrompt: z.string().optional(),
  geminiAccounts: z
    .array(GeminiAccountSchema)
    .default([{ id: "gemini-primary", label: "principal", accountIndex: 0, url: "https://gemini.google.com/app" }]),
  music: MusicConfigSchema.default({}),
});

export type AppConfig = z.infer<typeof AppConfigSchema> & { users: string[] };

/** Local overrides next to the default config: config/local.json (ignored by git). */
export function localConfigPath(configPath: string): string | null {
  const fromEnv = process.env["EV_LOCAL_CONFIG"];
  if (fromEnv !== undefined) return fromEnv.trim() === "" || fromEnv === "none" ? null : path.resolve(fromEnv);
  return path.join(path.dirname(configPath), "local.json");
}

/** Time zone to use for dates: configured one, else the system's. */
export function resolveTimeZone(config: Pick<AppConfig, "timeZone">): string {
  return config.timeZone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function envOverrides(): Partial<AppConfig> {
  const pick = (k: string) => process.env[k];
  const overrides: Record<string, unknown> = {};

  if (pick("EV_LLM_PROVIDER")) overrides.llm = { provider: pick("EV_LLM_PROVIDER"), model: pick("EV_LLM_MODEL") ?? "mock-model" };
  if (pick("EV_LLM_MODEL") && !overrides.llm) overrides.llm = { provider: "mock" as const, model: pick("EV_LLM_MODEL") };
  if (pick("EV_LLM_BASE_URL")) {
    const llm = (overrides.llm as Record<string, unknown>) ?? {};
    llm["baseUrl"] = pick("EV_LLM_BASE_URL");
    overrides.llm = llm;
  }
  if (pick("EV_LLM_API_KEY")) {
    const llm = (overrides.llm as Record<string, unknown>) ?? { provider: "mock", model: "mock-model" };
    llm["apiKey"] = pick("EV_LLM_API_KEY");
    overrides.llm = llm;
  }
  if (pick("EV_STT_PROVIDER")) overrides.stt = { provider: pick("EV_STT_PROVIDER") };
  if (pick("EV_TTS_PROVIDER")) overrides.tts = { provider: pick("EV_TTS_PROVIDER"), voice: "default", speed: 1, pitch: 1, volume: 1 };
  if (pick("EV_WAKE_WORD_SENSITIVITY")) {
    overrides.wakeWord = { phrases: ["EV", "Hola EV", "Hey EV"], sensitivity: Number(pick("EV_WAKE_WORD_SENSITIVITY")) };
  }
  // Solo se fija profileBase; allowPersonalBrowser se resuelve aparte (antes se forzaba a false según el orden de las variables)
  if (pick("EV_BROWSER_PROFILE")) overrides.browser = { profileBase: pick("EV_BROWSER_PROFILE") } as never;
  if (pick("EV_ALLOW_PERSONAL_BROWSER")) {
    const b = (overrides.browser as Record<string, unknown>) ?? {};
    b["allowPersonalBrowser"] = pick("EV_ALLOW_PERSONAL_BROWSER") === "true";
    overrides.browser = b;
  }
  if (pick("EV_PERMISSIONS_MODE")) overrides.permissions = { defaultMode: pick("EV_PERMISSIONS_MODE") };
  if (pick("EV_SEARCH_PROVIDER")) overrides.search = { provider: pick("EV_SEARCH_PROVIDER"), apiKey: pick("EV_SEARCH_API_KEY") ?? null };
  if (pick("EV_SEARCH_API_KEY") && !(overrides as Record<string, unknown>)["search"]) overrides.search = { provider: "brave", apiKey: pick("EV_SEARCH_API_KEY") };
  if (pick("EV_MEMORY_ENABLED")) overrides.memory = { enabled: pick("EV_MEMORY_ENABLED") === "true", basePath: "./data/memory" };
  if (pick("EV_LANGUAGE")) overrides.language = pick("EV_LANGUAGE");
  if (pick("EV_DEBUG_LOGGING")) overrides.debugLogging = pick("EV_DEBUG_LOGGING") === "true";
  if (pick("EV_AUTO_START")) overrides.autoStart = pick("EV_AUTO_START") === "true";

  // deep merge-like: only top-level; nested handled above
  return overrides as Partial<AppConfig>;
}

function deepMerge<T extends Record<string, unknown>>(base: T, patch: Partial<T>): T {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined && v !== null && typeof v === "object" && !Array.isArray(v) && typeof base[k] === "object" && base[k] !== null) {
      out[k] = { ...(base[k] as Record<string, unknown>), ...(v as Record<string, unknown>) };
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out as T;
}

export function loadConfig(configPath = path.resolve("config/default.json")): AppConfig {
  let fileConfig: unknown = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, "utf-8");
    fileConfig = JSON.parse(raw);
  }

  // Personal data (names, playlists, accounts, private context) lives in config/local.json
  const localPath = localConfigPath(configPath);
  if (localPath && fs.existsSync(localPath)) {
    const local = JSON.parse(fs.readFileSync(localPath, "utf-8")) as Record<string, unknown>;
    fileConfig = deepMerge(fileConfig as Record<string, unknown>, local);
  }

  const overrides = envOverrides();
  // fileConfig may be partial; merge with overrides then validate
  const merged = deepMerge(fileConfig as Record<string, unknown>, overrides as Record<string, unknown>) as unknown;

  // Fill apiKey from env if not in file
  const llmPart = (merged as Record<string, unknown>)["llm"] as Record<string, unknown> | undefined;
  if (llmPart && !llmPart["apiKey"] && process.env["EV_LLM_API_KEY"]) {
    llmPart["apiKey"] = process.env["EV_LLM_API_KEY"];
  }

  const parsed = AppConfigSchema.parse(merged);
  return { ...parsed, users: parsed.profiles.map((p) => p.id) };
}
