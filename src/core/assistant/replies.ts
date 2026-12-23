import type { Reply } from "./types.js";

/** Said when a question or a failure stopped the rest of what the user asked for. */
export const LEFT_OUT: Reply = { text: "Lo demás que pediste no lo hice; pídemelo aparte." };

/** Several results of one request, told as one answer. */
export function joined(replies: readonly Reply[]): Reply {
  if (replies.length === 1) return replies[0]!;
  const last = replies.at(-1)!;
  const offer = replies.map((r) => r.offer).filter(Boolean).at(-1);
  return {
    text: replies.map((r) => r.text).join("\n\n"),
    spoken: replies.map((r) => r.spoken ?? r.text).join(" "),
    ...(last.usedTool ? { usedTool: last.usedTool } : {}),
    ...(replies.some((r) => r.external) ? { external: true } : {}),
    ...(offer ? { offer } : {}),
  };
}
