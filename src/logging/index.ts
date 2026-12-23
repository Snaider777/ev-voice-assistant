export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

export interface LoggerOptions {
  level?: LogLevel;
  debugEnabled?: boolean;
  prefix?: string;
}

const REDACTED = "[REDACTED]";

/** Compared against the key in lower case and without separators. */
const SENSITIVE_KEYS = ["apikey", "accesskey", "authorization", "bearer", "credential", "token", "password", "passwd", "contrasena", "secret", "cookie"];

/** Counters such as `promptTokens` or `maxTokens` are not secrets. */
const COUNTER_KEYS = /^(?:prompt|completion|total|max|input|output)?tokens$/;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/([?&](?:api_?key|key|access_token|token)=)[^&\s"']+/gi, `$1${REDACTED}`],
  [/\bapi_[A-Za-z0-9_-]{24,}/g, REDACTED],
];

/** Hides credentials inside any text (error bodies, URLs, headers). */
export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((out, [re, replacement]) => out.replace(re, replacement), text);
}

function isSensitiveKey(key: string): boolean {
  const k = key.toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");
  return !COUNTER_KEYS.test(k) && SENSITIVE_KEYS.some((s) => k.includes(s));
}

function sanitize(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (value instanceof Error) return { name: value.name, message: redactSecrets(value.message) };
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map((v) => sanitize(v, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isSensitiveKey(k) ? REDACTED : sanitize(v, seen);
  }
  return out;
}

export class Logger {
  private level: LogLevel;
  private prefix: string;

  constructor(opts: LoggerOptions = {}) {
    // if debugEnabled false, floor at info
    const baseLevel = opts.level ?? (opts.debugEnabled ? "debug" : "info");
    this.level = opts.debugEnabled === false && baseLevel === "debug" ? "info" : baseLevel;
    this.prefix = opts.prefix ?? "EV";
  }

  private shouldLog(level: LogLevel): boolean {
    return LEVEL_ORDER[level] >= LEVEL_ORDER[this.level];
  }

  private fmt(level: LogLevel, msg: string, meta?: unknown): string {
    const ts = new Date().toISOString();
    const metaStr = meta !== undefined ? ` ${JSON.stringify(sanitize(meta))}` : "";
    return `[${ts}] [${this.prefix}] [${level.toUpperCase()}] ${redactSecrets(msg)}${metaStr}`;
  }

  debug(msg: string, meta?: unknown): void {
    if (!this.shouldLog("debug")) return;
    console.debug(this.fmt("debug", msg, meta));
  }
  info(msg: string, meta?: unknown): void {
    if (!this.shouldLog("info")) return;
    console.info(this.fmt("info", msg, meta));
  }
  warn(msg: string, meta?: unknown): void {
    if (!this.shouldLog("warn")) return;
    console.warn(this.fmt("warn", msg, meta));
  }
  error(msg: string, meta?: unknown): void {
    if (!this.shouldLog("error")) return;
    console.error(this.fmt("error", msg, meta));
  }

  child(prefix: string): Logger {
    return new Logger({ level: this.level, prefix: `${this.prefix}:${prefix}` });
  }
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  return new Logger(opts);
}
