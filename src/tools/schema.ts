import { z } from "zod";
import type { ToolSpec } from "../providers/llm/types.js";
import type { EVTool } from "./types.js";

export type JsonSchema = Record<string, unknown>;

/**
 * Converts the zod 3 schemas used by the tools into JSON Schema, so a model can be told
 * how to call them. A type it does not know becomes `{}` ("anything"): the registry
 * validates every call with zod anyway.
 */
export function toJsonSchema(schema: z.ZodTypeAny): JsonSchema {
  const out = convert(schema);
  return schema.description && !out["description"] ? { ...out, description: schema.description } : out;
}

/** What the model needs to know about a tool. */
export function toToolSpec(tool: Pick<EVTool<never, never>, "name" | "description"> & { inputSchema: z.ZodTypeAny }): ToolSpec {
  const parameters = toJsonSchema(tool.inputSchema);
  // Providers require an object at the top level, even for tools without arguments
  return { name: tool.name, description: tool.description, parameters: parameters["type"] === "object" ? parameters : { type: "object", properties: {} } };
}

function convert(schema: z.ZodTypeAny): JsonSchema {
  if (schema instanceof z.ZodString) return convertString(schema);
  if (schema instanceof z.ZodNumber) return convertNumber(schema);
  if (schema instanceof z.ZodBoolean) return { type: "boolean" };
  if (schema instanceof z.ZodNull) return { type: "null" };
  if (schema instanceof z.ZodLiteral) return { type: literalType(schema.value), enum: [schema.value] };
  if (schema instanceof z.ZodEnum) return { type: "string", enum: [...(schema.options as string[])] };
  if (schema instanceof z.ZodObject) return convertObject(schema);
  if (schema instanceof z.ZodArray) return convertArray(schema);
  if (schema instanceof z.ZodRecord) return { type: "object", additionalProperties: toJsonSchema(schema.valueSchema as z.ZodTypeAny) };
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    return { anyOf: [...(schema.options as Iterable<z.ZodTypeAny>)].map(toJsonSchema) };
  }
  if (schema instanceof z.ZodOptional) return toJsonSchema(schema.unwrap() as z.ZodTypeAny);
  if (schema instanceof z.ZodNullable) return { anyOf: [toJsonSchema(schema.unwrap() as z.ZodTypeAny), { type: "null" }] };
  if (schema instanceof z.ZodDefault) {
    return { ...toJsonSchema(schema.removeDefault() as z.ZodTypeAny), default: schema._def.defaultValue() as unknown };
  }
  // refine / transform: the model must send what goes in
  if (schema instanceof z.ZodEffects) return toJsonSchema(schema.innerType() as z.ZodTypeAny);
  if (schema instanceof z.ZodPipeline) return toJsonSchema(schema._def.in as z.ZodTypeAny);
  if (schema instanceof z.ZodReadonly) return toJsonSchema(schema._def.innerType as z.ZodTypeAny);
  return {};
}

function convertString(schema: z.ZodString): JsonSchema {
  const out: JsonSchema = { type: "string" };
  for (const check of schema._def.checks) {
    if (check.kind === "min") out["minLength"] = check.value;
    else if (check.kind === "max") out["maxLength"] = check.value;
    else if (check.kind === "length") out["minLength"] = out["maxLength"] = check.value;
    else if (check.kind === "url") out["format"] = "uri";
    else if (check.kind === "email") out["format"] = "email";
    else if (check.kind === "uuid") out["format"] = "uuid";
    else if (check.kind === "datetime") out["format"] = "date-time";
    // JSON Schema patterns have no flags, so a regex with flags cannot be expressed
    else if (check.kind === "regex" && check.regex.flags === "") out["pattern"] = check.regex.source;
  }
  return out;
}

function convertNumber(schema: z.ZodNumber): JsonSchema {
  const out: JsonSchema = { type: "number" };
  for (const check of schema._def.checks) {
    if (check.kind === "int") out["type"] = "integer";
    else if (check.kind === "min") out[check.inclusive ? "minimum" : "exclusiveMinimum"] = check.value;
    else if (check.kind === "max") out[check.inclusive ? "maximum" : "exclusiveMaximum"] = check.value;
    else if (check.kind === "multipleOf") out["multipleOf"] = check.value;
  }
  return out;
}

function convertArray(schema: z.ZodArray<z.ZodTypeAny>): JsonSchema {
  const out: JsonSchema = { type: "array", items: toJsonSchema(schema.element) };
  const { minLength, maxLength, exactLength } = schema._def;
  if (minLength) out["minItems"] = minLength.value;
  if (maxLength) out["maxItems"] = maxLength.value;
  if (exactLength) out["minItems"] = out["maxItems"] = exactLength.value;
  return out;
}

function convertObject(schema: z.AnyZodObject): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [key, value] of Object.entries(schema.shape as Record<string, z.ZodTypeAny>)) {
    properties[key] = toJsonSchema(value);
    if (!value.isOptional()) required.push(key);
  }
  const out: JsonSchema = { type: "object", properties };
  if (required.length > 0) out["required"] = required;
  if (schema._def.unknownKeys === "strict") out["additionalProperties"] = false;
  return out;
}

function literalType(value: unknown): string {
  return value === null ? "null" : typeof value;
}
