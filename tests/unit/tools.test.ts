import { describe, it, expect } from "vitest";
import { ToolRegistry } from "../../src/tools/registry.js";
import { createGetTimeTool, createEchoTool } from "../../src/tools/builtins.js";
import { z } from "zod";

describe("ToolRegistry", () => {
  it("register and execute READ_ONLY tool", async () => {
    const reg = new ToolRegistry();
    reg.register(createGetTimeTool());
    expect(reg.has("get_time")).toBe(true);
    const res = await reg.execute("get_time", {});
    expect(res.success).toBe(true);
    if (res.success) expect((res.data as { iso: string }).iso).toBeDefined();
  });

  it("validates input schema", async () => {
    const reg = new ToolRegistry();
    reg.register(createEchoTool());
    const bad = await reg.execute("echo", {} as unknown);
    expect(bad.success).toBe(false);
    if (!bad.success) expect(bad.error.code).toBe("INVALID_INPUT");
    const ok = await reg.execute("echo", { text: "hola" });
    expect(ok.success).toBe(true);
  });

  it("tool not found", async () => {
    const reg = new ToolRegistry();
    const res = await reg.execute("missing", {});
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("TOOL_NOT_FOUND");
  });

  it("error handling with exception", async () => {
    const reg = new ToolRegistry();
    const badTool = {
      name: "bad",
      description: "throws",
      inputSchema: z.object({}),
      riskLevel: "LOW" as const,
      async execute() {
        throw new Error("boom");
      },
    };
    reg.register(badTool);
    const res = await reg.execute("bad", {});
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("TOOL_EXECUTION_ERROR");
  });

  it("duplicate registration throws", () => {
    const reg = new ToolRegistry();
    reg.register(createGetTimeTool());
    expect(() => reg.register(createGetTimeTool())).toThrow();
  });

  it("structured error shape §51", async () => {
    const reg = new ToolRegistry();
    const res = await reg.execute("nope", {});
    expect(res).toHaveProperty("error.code");
    expect(res).toHaveProperty("error.message");
    expect(res).toHaveProperty("tool");
  });
});
