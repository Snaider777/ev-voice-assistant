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
    .prefault({}),
});

/** Empty means the usual address of the provider. */
const BaseUrlSchema = z
  .string()
  .refine((v) => v.trim() === "" || (/^https?:\/\//i.test(v.trim()) && URL.canParse(v)), "debe ser una dirección completa, como http://127.0.0.1:11434/v1")
  .nullable()
  .optional();

/** Backup model, tried in order when the main one is unreachable. */
export const LLMFallbackSchema = z.object({
  provider: LLMProviderSchema,
  model: z.string().min(1),
  baseUrl: BaseUrlSchema,
  apiKey: z.string().optional(),
});

export const AppConfigSchema = z.object({
  llm: z.object({
    provider: LLMProviderSchema,
    model: z.string().min(1),
    baseUrl: BaseUrlSchema,
    apiKey: z.string().optional(),
    timeoutMs: z.number().int().positive().optional(),
    fallbacks: z.array(LLMFallbackSchema).default([]),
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
  voice: z
    .object({
      /** Whole phrases such as "siguiente canción" work without the wake word. */
      mediaWithoutWakeWord: z.boolean().default(true),
      /** After answering, EV keeps listening this long without the wake word. */
      followUpMs: z.number().int().min(0).max(120_000).default(15_000),
      /** After "Oye EV" alone, EV waits this long for the order before asking what is needed. */
      callWaitMs: z.number().int().min(0).max(5000).default(700),
      /** A spoken turn that takes longer than this gets a short acknowledgement (§56). */
      acknowledgeAfterMs: z.number().int().min(1000).max(60_000).default(6000),
      /** Hard limit for one turn, so a stuck task never blocks the next ones. */
      turnTimeoutMs: z.number().int().min(10_000).max(1_800_000).default(240_000),
    })
    .prefault({}),
  weather: z
    .object({
      /** City used when the question names no place, e.g. "San José, Costa Rica". */
      defaultPlace: z.string().default(""),
    })
    .prefault({}),
  browser: z.object({
    profileBase: z.string().min(1),
    allowPersonalBrowser: z.boolean(),
  }),
  permissions: z.object({
    /** Mode for every profile without its own `permissionsMode`. */
    defaultMode: PermissionModeSchema,
  }),
  search: z
    .object({
      provider: SearchProviderSchema,
      apiKey: z.string().nullable().optional(),
    })
    .default({ provider: "fetch", apiKey: null }),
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
  pronunciations: z.record(z.string(), z.string()).prefault({}),
  assistant: z
    .object({
      /** Private household context for the LLM (who lives here, region). Keep it in config/local.json. */
      sharedContext: z.string().default(""),
    })
    .prefault({}),
  antigravity: z
    .object({
      /** Folders where EV looks for projects to open in Antigravity / VS Code. */
      projectRoots: z.array(z.string().min(1)).default([]),
    })
    .prefault({}),
  /** Vocabulary hint for Whisper. Profile names are appended automatically. */
  whisperPrompt: z.string().optional(),
  geminiAccounts: z
    .array(GeminiAccountSchema)
    .default([{ id: "gemini-primary", label: "principal", accountIndex: 0, url: "https://gemini.google.com/app" }]),
  music: MusicConfigSchema.prefault({}),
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

function parseBoolean(value: string): boolean | undefined {
  if (/^(?:true|1|yes|si|sí|on)$/i.test(value)) return true;
  if (/^(?:false|0|no|off)$/i.test(value)) return false;
  return undefined;
}

/** "ollama:qwen2.5:7b, gemini:gemini-2.5-flash" → backup models. Only the first colon separates. */
function parseFallbacks(value: string): Array<{ provider: string; model: string }> {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const [provider = "", ...model] = item.split(":");
      return { provider: provider.trim(), model: model.join(":").trim() };
    });
}

/** Each variable sets only its own key: the rest of the section keeps its value from the config files. */
const ENV_SETTINGS: Array<{ env: string[]; path: [string, string?]; parse?: (value: string) => unknown }> = [
  { env: ["EV_LLM_PROVIDER"], path: ["llm", "provider"] },
  { env: ["EV_LLM_MODEL"], path: ["llm", "model"] },
  { env: ["EV_LLM_BASE_URL"], path: ["llm", "baseUrl"] },
  { env: ["EV_LLM_API_KEY"], path: ["llm", "apiKey"] },
  { env: ["EV_LLM_TIMEOUT_MS"], path: ["llm", "timeoutMs"], parse: Number },
  { env: ["EV_LLM_FALLBACKS"], path: ["llm", "fallbacks"], parse: parseFallbacks },
  { env: ["EV_STT_PROVIDER"], path: ["stt", "provider"] },
  { env: ["EV_TTS_PROVIDER"], path: ["tts", "provider"] },
  { env: ["EV_TTS_VOICE", "EV_VOICE"], path: ["tts", "voice"] },
  { env: ["EV_SPEECH_VOLUME"], path: ["tts", "volume"], parse: Number },
  { env: ["EV_WAKE_WORD_SENSITIVITY"], path: ["wakeWord", "sensitivity"], parse: Number },
  {
    env: ["EV_WAKE_WORDS"],
    path: ["wakeWord", "phrases"],
    parse: (v) => {
      const phrases = v.split(",").map((p) => p.trim()).filter(Boolean);
      return phrases.length > 0 ? phrases : undefined;
    },
  },
  { env: ["EV_BROWSER_PROFILE"], path: ["browser", "profileBase"] },
  { env: ["EV_ALLOW_PERSONAL_BROWSER"], path: ["browser", "allowPersonalBrowser"], parse: parseBoolean },
  { env: ["EV_PERMISSIONS_MODE"], path: ["permissions", "defaultMode"], parse: (v) => v.toUpperCase() },
  { env: ["EV_SEARCH_PROVIDER"], path: ["search", "provider"] },
  { env: ["EV_SEARCH_API_KEY"], path: ["search", "apiKey"] },
  { env: ["EV_MEMORY_ENABLED"], path: ["memory", "enabled"], parse: parseBoolean },
  { env: ["EV_WEATHER_PLACE"], path: ["weather", "defaultPlace"] },
  { env: ["EV_LANGUAGE"], path: ["language"] },
  { env: ["EV_DEBUG_LOGGING"], path: ["debugLogging"], parse: parseBoolean },
  { env: ["EV_AUTO_START"], path: ["autoStart"], parse: parseBoolean },
];

function envOverrides(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const overrides: Record<string, unknown> = {};
  for (const setting of ENV_SETTINGS) {
    const raw = setting.env.map((name) => env[name]?.trim()).find((v) => v);
    if (!raw) continue;
    const value = setting.parse ? setting.parse(raw) : raw;
    if (value === undefined) continue;
    const [section, key] = setting.path;
    if (key === undefined) overrides[section] = value;
    else overrides[section] = { ...((overrides[section] as Record<string, unknown> | undefined) ?? {}), [key]: value };
  }
  return overrides;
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

/** Notepad and PowerShell may save the file with a byte order mark, which JSON.parse rejects. */
function readJson(file: string): Record<string, unknown> {
  const text = fs.readFileSync(file, "utf-8").replace(/^\uFEFF/, "");
  try {
    const data: unknown = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not an object");
    return data as Record<string, unknown>;
  } catch (e) {
    // Only the position: Node's message quotes part of the file, which may hold a key
    const place = /\(line (\d+) column (\d+)\)/.exec((e as Error).message);
    const where = place ? ` (línea ${place[1]}, columna ${place[2]})` : "";
    throw new Error(`CONFIG_INVALID: ${path.join(path.basename(path.dirname(file)), path.basename(file))} no es un JSON válido${where}. Revisa las comas y las comillas.`);
  }
}

export function loadConfig(configPath = path.resolve("config/default.json")): AppConfig {
  let fileConfig = fs.existsSync(configPath) ? readJson(configPath) : {};

  // Personal data (names, playlists, accounts, private context) lives in config/local.json
  const localPath = localConfigPath(configPath);
  if (localPath && fs.existsSync(localPath)) fileConfig = deepMerge(fileConfig, readJson(localPath));

  const merged = deepMerge(fileConfig, envOverrides());

  const result = AppConfigSchema.safeParse(merged);
  if (!result.success) {
    // Names the setting, never its value: it could be a key.
    const problems = result.error.issues
      .map((i) => `${i.path.join(".") || "config"}: ${i.code === "invalid_value" ? `debe ser ${i.values.join(", ")}` : i.message}`)
      .join("; ");
    throw new Error(`CONFIG_INVALID: ${problems}`);
  }
  const parsed = result.data;
  const profiles = parsed.profiles.map((p) => ({ ...p, permissionsMode: p.permissionsMode ?? parsed.permissions.defaultMode }));
  return { ...parsed, profiles, users: profiles.map((p) => p.id) };
}
