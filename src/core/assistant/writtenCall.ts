import type { ToolCall } from "../../providers/llm/types.js";

const CALL_LIKE = /^\s*(?:```(?:json)?\s*)?(?:<tool_call>|[a-z]+(?:_[a-z]+)+\s*[({]|\{\s*"name"\s*:)/i;

/** True for text that was meant for EV and not for the user. */
export function looksLikeCall(content: string): boolean {
  return CALL_LIKE.test(content);
}

/**
 * Small models sometimes write the call instead of making it: `create_note {"text":"pan"}` or
 * `<tool_call>{"name":"create_note","arguments":{…}}</tool_call>`. It is checked like any other call.
 */
export function writtenCall(content: string, offered: readonly string[]): ToolCall | null {
  const text = content.replace(/<\/?tool_call>|```(?:json)?/g, " ").trim();
  const named = /^([a-z_]+)\s*\(?\s*(\{[\s\S]*\})\s*\)?$/i.exec(text);
  const data = parse(named ? named[2]! : text);
  if (!data) return null;
  const name = named ? named[1]!.toLowerCase() : data["name"];
  const args = named ? data : (data["arguments"] ?? data["parameters"] ?? {});
  return typeof name === "string" && offered.includes(name) ? { id: "written", name, arguments: args } : null;
}

function parse(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
