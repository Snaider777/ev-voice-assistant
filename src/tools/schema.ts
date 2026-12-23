import { z } from "zod";
import type { ToolSpec } from "../providers/llm/types.js";
import type { EVTool } from "./types.js";

export type JsonSchema = Record<string, unknown>;

/**
 * JSON Schema of what a tool takes, so a model can be told how to call it. A type without an equivalent
 * becomes `{}` ("anything"): the registry validates every call with zod anyway.
 */
export function toJsonSchema(schema: z.ZodType): JsonSchema {
  const { $schema: _version, ...out } = z.toJSONSchema(schema, { target: "draft-7", io: "input", unrepresentable: "any", override: simplify });
  return expandTypes(out) as JsonSchema;
}

/** `{ type: ["string", "null"] }` as `anyOf`: not every provider accepts a list of types. */
function expandTypes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expandTypes);
  if (typeof value !== "object" || value === null) return value;
  const { type, ...rest } = Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, key === "enum" || key === "default" ? inner : expandTypes(inner)]));
  if (type === undefined) return rest;
  return Array.isArray(type) ? { ...rest, anyOf: type.map((t) => ({ type: t as string })) } : { type, ...rest };
}

/** What the model needs to know about a tool. */
export function toToolSpec(tool: Pick<EVTool<never, never>, "name" | "description"> & { inputSchema: z.ZodType }): ToolSpec {
  const parameters = toJsonSchema(tool.inputSchema);
  // Providers require an object at the top level, even for tools without arguments
  return { name: tool.name, description: tool.description, parameters: parameters["type"] === "object" ? parameters : { type: "object", properties: {} } };
}

/** Removes what only makes the prompt longer, and the patterns that JSON Schema cannot express. */
function simplify({ zodSchema, jsonSchema: json }: { zodSchema: z.core.$ZodType; jsonSchema: z.core.JSONSchema.BaseSchema }): void {
  const checks = (zodSchema._zod.def.checks ?? []).map((check) => check._zod.def as { pattern?: RegExp });
  // A pattern has no flags there, and a format already says the same as its own pattern
  if (json.format || checks.some((c) => c.pattern && c.pattern.flags !== "")) {
    delete json.pattern;
    delete json.allOf;
  }
  if (json.type === "integer") {
    if (json.minimum === Number.MIN_SAFE_INTEGER) delete json.minimum;
    if (json.maximum === Number.MAX_SAFE_INTEGER) delete json.maximum;
  }
  if (json.const !== undefined) {
    json.enum = [json.const as string];
    delete json.const;
  }
  if (json.oneOf) {
    json.anyOf = json.oneOf;
    delete json.oneOf;
  }
  delete json.propertyNames;
  delete json.readOnly;
}
