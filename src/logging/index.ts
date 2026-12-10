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

const SENSITIVE_KEYS = ["apiKey", "api_key", "token", "password", "secret", "cookie"];

function sanitize(value: unknown): unknown {
  if (typeof value === "string") {
    // rudimentary redaction for long tokens
    if (value.length > 40 && /^(sk-|api_|Bearer )/.test(value)) return "[REDACTED]";
    return value;
  }
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.some((s) => k.toLowerCase().includes(s))) out[k] = "[REDACTED]";
      else out[k] = sanitize(v);
    }
    return out;
  }
  return value;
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
    return `[${ts}] [${this.prefix}] [${level.toUpperCase()}] ${msg}${metaStr}`;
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
