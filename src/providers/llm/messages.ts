import type { ChatMessage, ToolCall } from "./types.js";

export interface Conversation {
  system: string;
  turns: ChatMessage[];
}

/**
 * Splits out the system prompt and repairs a trimmed history so strict APIs accept it: every tool call keeps its
 * result right after it, results without a call are dropped, and the conversation starts and ends on the user side.
 */
export function toConversation(messages: ChatMessage[]): Conversation {
  const system = messages.filter((m) => m.role === "system" && m.content.trim()).map((m) => m.content).join("\n\n");
  const rest = messages.filter((m) => m.role !== "system");
  const turns: ChatMessage[] = [];

  for (let i = 0; i < rest.length; i++) {
    const m = rest[i]!;
    if (m.role === "tool") continue; // consumed below; anything left here is an orphan
    if (m.role !== "assistant" || !m.toolCalls?.length) {
      if (m.content.trim()) turns.push({ role: m.role, content: m.content });
      continue;
    }
    const results = new Map<string, ChatMessage>();
    while (rest[i + 1]?.role === "tool") {
      const r = rest[++i]!;
      if (r.toolCallId) results.set(r.toolCallId, r);
    }
    const answered: ToolCall[] = m.toolCalls.filter((c) => results.has(c.id));
    if (answered.length > 0) {
      turns.push({ role: "assistant", content: m.content, toolCalls: answered });
      for (const c of answered) turns.push({ ...results.get(c.id)!, toolName: c.name });
    } else if (m.content.trim()) turns.push({ role: "assistant", content: m.content });
  }

  while (turns.length > 0 && turns[0]!.role !== "user") turns.shift();
  while (turns.length > 0 && turns[turns.length - 1]!.role === "assistant") turns.pop();
  return { system, turns };
}
