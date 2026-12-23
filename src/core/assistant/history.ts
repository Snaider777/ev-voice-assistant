import type { ChatMessage } from "../../providers/llm/types.js";
import { truncate } from "../text.js";
import { addressesIn } from "./addresses.js";
import type { ToolTrace } from "./types.js";

export interface HistoryOptions {
  /** Approximate size of the past conversation sent to the model. */
  maxTokens?: number;
  maxTurns?: number;
  /** After this silence a new conversation starts. */
  ttlMs?: number;
}

interface PastTurn {
  user: string;
  assistant: string;
  tools: ToolTrace[];
  at: number;
}

/** Turns that keep the full data of their tools; older ones only keep what EV answered. */
const TURNS_WITH_TOOL_DATA = 2;
const TOOL_DATA_CHARS = 1200;
const CHARS_PER_TOKEN = 3.5;

const tokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);

/** What each user and EV said, tools included. Private to each user (§31). */
export class ConversationHistory {
  private readonly users = new Map<string, PastTurn[]>();
  private readonly maxTokens: number;
  private readonly maxTurns: number;
  private readonly ttlMs: number;

  constructor(options: HistoryOptions = {}) {
    this.maxTokens = options.maxTokens ?? 1200;
    this.maxTurns = options.maxTurns ?? 20;
    this.ttlMs = options.ttlMs ?? 30 * 60_000;
  }

  record(userId: string, turn: { user: string; assistant: string; tools: ToolTrace[] }): void {
    const turns = [...this.recent(userId), { ...turn, at: Date.now() }];
    this.users.set(userId, turns.slice(-this.maxTurns));
  }

  clear(userId: string): void {
    this.users.delete(userId);
  }

  /** Past conversation, oldest first, within the token budget. Whole turns only. */
  messages(userId: string): ChatMessage[] {
    return this.window(userId).flatMap(({ turn, withData }, i): ChatMessage[] => {
      const user: ChatMessage = { role: "user", content: turn.user };
      const answer: ChatMessage = { role: "assistant", content: turn.assistant };
      if (!withData) return [user, answer];
      const calls = turn.tools.map((t, n) => ({ id: `past-${i}-${n}`, name: t.name, arguments: t.args }));
      const results = turn.tools.map((t, n): ChatMessage => ({ role: "tool", toolCallId: `past-${i}-${n}`, toolName: t.name, content: shorten(t.output) }));
      return [user, { role: "assistant", content: "", toolCalls: calls }, ...results, answer];
    });
  }

  /** True while anything written by strangers, or an answer based on it, is still in the conversation. */
  hasUntrusted(userId: string): boolean {
    return this.window(userId).some(({ turn }) => turn.tools.some((t) => t.untrusted));
  }

  /** Addresses that this user said, or that a search found for them. */
  knownAddresses(userId: string): string[] {
    return this.recent(userId).flatMap((turn) => [...addressesIn(turn.user), ...turn.tools.flatMap((t) => t.links ?? [])]);
  }

  /** EV's last sentence asked something, so "sí" may be the answer. */
  endedInQuestion(userId: string): boolean {
    return /\?["»)\s]*$/.test(this.recent(userId).at(-1)?.assistant ?? "");
  }

  lastTurn(userId: string): { user: string; tools: string[] } | null {
    const last = this.recent(userId).at(-1);
    return last ? { user: last.user, tools: last.tools.map((t) => t.name) } : null;
  }

  private recent(userId: string): PastTurn[] {
    const turns = this.users.get(userId) ?? [];
    return turns.length > 0 && Date.now() - turns.at(-1)!.at > this.ttlMs ? [] : turns;
  }

  private window(userId: string): Array<{ turn: PastTurn; withData: boolean }> {
    const out: Array<{ turn: PastTurn; withData: boolean }> = [];
    let left = this.maxTokens;
    let dataTurns = 0;
    for (const turn of [...this.recent(userId)].reverse()) {
      const withData = turn.tools.length > 0 && dataTurns < TURNS_WITH_TOOL_DATA;
      const cost = tokens(turn.user) + tokens(turn.assistant) + (withData ? turn.tools.reduce((sum, t) => sum + tokens(shorten(t.output)), 0) : 0);
      if (cost > left) break;
      left -= cost;
      if (withData) dataTurns++;
      out.unshift({ turn, withData });
    }
    return out;
  }
}

/** Cuts the data but keeps the closing mark that says it is external. */
function shorten(output: string): string {
  if (output.length <= TOOL_DATA_CHARS) return output;
  const end = output.lastIndexOf("\n</datos_externos>");
  return end < 0 ? truncate(output, TOOL_DATA_CHARS) : `${truncate(output.slice(0, end), TOOL_DATA_CHARS)}${output.slice(end)}`;
}
