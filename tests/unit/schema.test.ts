import { describe, it, expect } from "vitest";
import { z } from "zod";
import { toJsonSchema, toToolSpec } from "../../src/tools/schema.js";
import { Allowlist } from "../../src/security/allowlist.js";
import { createSystemTools, createDefaultSystemState } from "../../src/tools/system/tools.js";
import { createWeatherTool } from "../../src/tools/weather/index.js";
import { createGetTimeTool } from "../../src/tools/builtins.js";

describe("toJsonSchema", () => {
  it.each<[string, z.ZodTypeAny, unknown]>([
    ["string", z.string(), { type: "string" }],
    ["string limits", z.string().trim().min(1).max(5), { type: "string", minLength: 1, maxLength: 5 }],
    ["string length", z.string().length(3), { type: "string", minLength: 3, maxLength: 3 }],
    ["formats", z.string().url(), { type: "string", format: "uri" }],
    ["email", z.string().email(), { type: "string", format: "email" }],
    ["uuid", z.string().uuid(), { type: "string", format: "uuid" }],
    ["datetime", z.string().datetime(), { type: "string", format: "date-time" }],
    ["regex", z.string().regex(/^a+$/), { type: "string", pattern: "^a+$" }],
    ["regex with flags", z.string().regex(/^a+$/i), { type: "string" }],
    ["number limits", z.number().min(0).max(100), { type: "number", minimum: 0, maximum: 100 }],
    ["exclusive limits", z.number().gt(0).lt(1), { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 }],
    ["integer", z.number().int().multipleOf(5), { type: "integer", multipleOf: 5 }],
    ["boolean", z.boolean(), { type: "boolean" }],
    ["enum", z.enum(["a", "b"]), { type: "string", enum: ["a", "b"] }],
    ["literal", z.literal(3), { type: "number", enum: [3] }],
    ["array", z.array(z.string()).min(1).max(3), { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 }],
    ["array length", z.array(z.number()).length(2), { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 }],
    ["record", z.record(z.string(), z.number()), { type: "object", additionalProperties: { type: "number" } }],
    ["union", z.union([z.string(), z.number()]), { anyOf: [{ type: "string" }, { type: "number" }] }],
    ["nullable", z.string().nullable(), { anyOf: [{ type: "string" }, { type: "null" }] }],
    ["default", z.number().default(4), { type: "number", default: 4 }],
    ["refine", z.string().refine((v) => v !== "x"), { type: "string" }],
    ["transform", z.string().transform((v) => v.length), { type: "string" }],
    ["pipe", z.string().pipe(z.coerce.number()), { type: "string" }],
    ["readonly", z.string().readonly(), { type: "string" }],
    ["unknown", z.unknown(), {}],
    ["unsupported", z.date(), {}],
  ])("%s", (_name, schema, expected) => {
    expect(toJsonSchema(schema)).toEqual(expected);
  });

  it("objects: optional and defaulted fields are not required, descriptions are kept", () => {
    const schema = z.object({
      a: z.string().describe("el nombre"),
      b: z.number().optional().describe("opcional"),
      c: z.boolean().default(true),
      d: z.string().describe("dentro").optional(),
      e: z.object({ x: z.string() }).strict(),
    });
    expect(toJsonSchema(schema)).toEqual({
      type: "object",
      properties: {
        a: { type: "string", description: "el nombre" },
        b: { type: "number", description: "opcional" },
        c: { type: "boolean", default: true },
        d: { type: "string", description: "dentro" },
        e: { type: "object", properties: { x: { type: "string" } }, required: ["x"], additionalProperties: false },
      },
      required: ["a", "e"],
    });
  });

  it("discriminated unions list every option", () => {
    const schema = z.discriminatedUnion("kind", [z.object({ kind: z.literal("a") }), z.object({ kind: z.literal("b"), n: z.number() })]);
    expect((toJsonSchema(schema)["anyOf"] as unknown[]).length).toBe(2);
  });
});

describe("toToolSpec", () => {
  it("describes real tools with an object at the top", () => {
    const tools = [...Object.values(createSystemTools(new Allowlist(), createDefaultSystemState())), createWeatherTool(), createGetTimeTool()];
    for (const tool of tools) {
      const spec = toToolSpec(tool);
      expect(spec.name).toBe(tool.name);
      expect(spec.parameters["type"]).toBe("object");
      expect(spec.parameters["properties"]).toBeDefined();
    }
    const volume = toToolSpec(tools.find((t) => t.name === "set_volume")!);
    expect(volume.parameters["required"]).toBeUndefined();
    expect((volume.parameters["properties"] as Record<string, unknown>)["level"]).toMatchObject({ type: "number", minimum: 0, maximum: 100 });
  });

  it("wraps schemas that are not objects", () => {
    expect(toToolSpec({ name: "x", description: "y", inputSchema: z.unknown() }).parameters).toEqual({ type: "object", properties: {} });
  });
});
