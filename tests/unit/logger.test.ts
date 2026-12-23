import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, redactSecrets } from "../../src/logging/index.js";

afterEach(() => vi.restoreAllMocks());

function logged(msg: string, meta?: unknown): string {
  const spy = vi.spyOn(console, "info").mockImplementation(() => {});
  createLogger({}).info(msg, meta);
  return String(spy.mock.calls[0]![0]);
}

describe("Logger redaction", () => {
  it("hides credentials by key, whatever the spelling", () => {
    const out = logged("cfg", { apiKey: "uno-secreto", nested: { apikey: "dos-secreto", Authorization: "tres-secreto", "set-cookie": "cuatro-secreto", access_key: "cinco-secreto" } });
    expect(out).not.toContain("secreto");
  });
  it("hides credentials inside messages and values", () => {
    const google = `AIza${"x".repeat(35)}`;
    const out = logged(`401 for sk-ant-api03-abcdefghijk`, { error: `Bearer abcdefgh12345678 rejected, https://x.test/?key=${google}&a=1` });
    expect(out).not.toMatch(/abcdefgh|AIza/);
    expect(out).toContain("a=1");
  });
  it("keeps what is not secret", () => {
    expect(logged("ok", { promptTokens: 12, user: "alex", error: "sin conexión" })).toMatch(/12.*alex.*sin conexión/);
    expect(redactSecrets("abre la carpeta key notes")).toBe("abre la carpeta key notes");
  });
  it("logs circular objects and errors without failing", () => {
    const a: Record<string, unknown> = { e: new Error("falló Bearer abcdefgh12345678") };
    a.self = a;
    expect(logged("x", a)).toMatch(/falló Bearer \[REDACTED\].*Circular/);
  });
});
