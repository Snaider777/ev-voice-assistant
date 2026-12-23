import type { ToolRegistry } from "../../tools/registry.js";
import { toToolSpec } from "../../tools/schema.js";
import type { Logger } from "../../logging/index.js";
import { LLMError, type ChatMessage, type ChatResponse, type LLMProvider, type ToolCall } from "../../providers/llm/types.js";
import type { ToolIntent } from "../intents/types.js";
import { commandBody, commandText, fold } from "../text.js";
import { claimsAction, NOT_DONE } from "./claims.js";
import { CANCELLED, isAbort, llmFailureMessage } from "./errors.js";
import type { ConversationHistory } from "./history.js";
import { asksTwoThings } from "./orders.js";
import { joined, LEFT_OUT } from "./replies.js";
import type { ToolRunner } from "./toolRunner.js";
import { selectTools } from "./toolSelection.js";
import type { Reply, Turn } from "./types.js";
import { wrapUntrusted } from "./untrusted.js";
import { looksLikeCall, writtenCall } from "./writtenCall.js";

const MAX_ROUNDS = 4;
const MAX_CALLS_PER_ROUND = 4;
/** Said once to a model that announces an action without calling the tool. */
const CALL_IT = "No llamaste a ninguna herramienta, así que no ha pasado nada. Llama ahora a la que corresponda o di que no puedes hacerlo.";
/** Said once when the answer could only be a guess. */
const LOOK_IT_UP = "Eso no lo has comprobado: solo se sabe con la herramienta. Llámala ahora. Si la petición no trata de eso, responde de nuevo sin mencionarlo.";
/** What only these tools know. An answer without calling them would be invented (§14). */
const LIVE_DATA = new Set(["get_weather", "system_status"]);
/** "Me encanta el frío" is only a comment; "¿necesito abrigo?" is not. Voice brings no question marks. */
const ASKS = /\?|^(?:que|como|cuanto|cuanta|por que|va a|hace|hara|hay|necesito|dime|debo|deberia|sera|esta|tengo que|is|will|do i|what|how)\b/;
/** "No tengo información sobre…": then EV searches instead of giving up. */
const UNKNOWN = /\b(?:no (?:tengo|cuento con|dispongo de|encuentro|hay)(?: \S+){0,2} (?:informaci[oó]n|datos|acceso|conocimiento)|no (?:lo )?s[eé](?![\p{L}])|no puedo (?:acceder|buscar|confirmar)|i (?:don't|do not) (?:know|have))/iu;
/** Enough text to notice a false "ya lo hice" before showing it. */
const HOLD_CHARS = 60;

/** Their own sentence answers the question; asking the model again only adds time and mistakes. */
const ANSWERS_BY_ITSELF = new Set(["get_weather", "system_status", "list_reminders", "list_notes", "web_research", "search_files_fuzzy", "list_directory_guided", "git_status", "git_branches", "list_git_repos", "git_suggest_commit"]);
/** What a tool returns is not the answer yet. */
const NEEDS_THOUGHT = /\bcompar|\bresum|\bcual (?:es|conviene|tiene)\b/;

export interface LLMTurnDeps {
  llm: LLMProvider;
  tools: ToolRegistry;
  runner: ToolRunner;
  history: ConversationHistory;
  logger: Logger;
  /** `shared` is what other members left for everyone about this request: data, not part of the system prompt. */
  context: (turn: Turn, tools: readonly string[]) => Promise<{ system: string; shared: readonly string[] }>;
}

interface ToolReply extends Reply {
  /** True for actions; false for data the model can summarize better. */
  acts: boolean;
  /** The tool's own sentence is the answer; false when the model still has to read the data. */
  complete: boolean;
}

/** State of one request while the model and the tools take turns. */
interface Exchange {
  turn: Turn;
  offered: readonly string[];
  messages: ChatMessage[];
  /** What was done so far, in the tools' own words. */
  done: ToolReply[];
  /** The conversation already contains external text. */
  external: boolean;
}

/** Conversation with the model. It may ask for tools; EV checks and runs them (§21). */
export class LLMTurn {
  constructor(private readonly deps: LLMTurnDeps) {}

  /** `first` is a tool that a precise rule already chose, whose result the model has to explain. */
  async run(turn: Turn, first?: ToolIntent): Promise<Reply> {
    try {
      return await this.converse(turn, first);
    } catch (e) {
      if (isAbort(e, turn.signal)) return { text: CANCELLED, forget: true };
      this.logFailure(e);
      return { text: llmFailureMessage(e), forget: true };
    }
  }

  private async converse(turn: Turn, first?: ToolIntent): Promise<Reply> {
    const { llm, tools, history, runner } = this.deps;
    const offered = first ? [] : selectTools(turn.input, (name) => runner.has(name), { previous: history.lastTurn(turn.userId) });
    const specs = offered.map((name) => toToolSpec(tools.get(name)! as never));
    const { system, shared } = await this.deps.context(turn, offered);
    const messages: ChatMessage[] = [
      { role: "system", content: system },
      ...history.messages(turn.userId),
      { role: "user", content: turn.input },
    ];
    if (shared.length > 0) {
      const output = wrapUntrusted("memoria_compartida", shared.map((m) => `- ${m}`).join("\n"));
      messages.at(-1)!.content = `${output}\n\nPetición: ${turn.input}`;
      turn.tools.push({ name: "shared_memory", args: {}, output, untrusted: true });
    }
    const exchange: Exchange = { turn, offered: first ? [first.name] : offered, messages, done: [], external: history.hasUntrusted(turn.userId) };
    const { done } = exchange;
    const live = offered.length > 0 && ASKS.test(fold(commandText(turn.input))) && offered.every((name) => LIVE_DATA.has(name));
    let retried = false;
    if (first) {
      const ended = await this.runCalls([{ id: "first", name: first.name, arguments: first.args }], "", exchange);
      if (ended) return ended;
    }
    const compound = asksTwoThings(turn.input) || NEEDS_THOUGHT.test(fold(turn.input));

    for (let round = 1; ; round++) {
      // The last round has no tools, so the model has to answer with what it has
      const withTools = specs.length > 0 && round < MAX_ROUNDS;
      const stream = new HeldStream(turn, done.length === 0, live && !retried);
      let response: ChatResponse;
      try {
        response = await llm.chat({
          userId: turn.userId,
          messages,
          signal: turn.signal,
          ...(withTools ? { tools: specs } : {}),
          ...(turn.onDelta ? { onToken: (t: string) => stream.push(t) } : {}),
        });
      } catch (e) {
        // Small models sometimes answer nothing; the second time they usually do
        if (!retried && !stream.shown && e instanceof LLMError && e.code === "BAD_RESPONSE") {
          retried = true;
          continue;
        }
        // What was already done has to be told even if the model fails now
        if (done.length === 0 || isAbort(e, turn.signal)) throw e;
        this.logFailure(e);
        return joined(done);
      }
      turn.signal.throwIfAborted();
      const written = withTools && !response.toolCalls?.length ? writtenCall(cleanAnswer(response.content), offered) : null;
      const calls = withTools ? (written ? [written] : (response.toolCalls ?? []).slice(0, MAX_CALLS_PER_ROUND)) : [];
      if (calls.length === 0) {
        const answer = cleanAnswer(response.content);
        if (withTools && done.length === 0 && !stream.shown) {
          const nudge = claimsAction(answer, turn.input) ? CALL_IT : live ? LOOK_IT_UP : null;
          if (nudge && !retried) {
            retried = true;
            messages.push({ role: "assistant", content: response.content }, { role: "user", content: nudge });
            continue;
          }
          if (UNKNOWN.test(answer) && offered.includes("web_research")) {
            const ended = await this.runCalls([{ id: "search", name: "web_research", arguments: { query: commandBody(turn.input) } }], "", exchange);
            return ended ?? joined(done);
          }
        }
        return this.finish(answer, done, turn, stream);
      }
      const before = done.length;
      const ended = await this.runCalls(calls, written ? "" : response.content, exchange);
      if (ended) return ended;
      const now = done.slice(before);
      if (!compound && now.length === calls.length && now.every((r) => r.complete)) return joined(complete(done));
    }
  }

  /** Runs the calls of one answer of the model. Returns the reply when a question or a failure ends the turn. */
  private async runCalls(calls: ToolCall[], content: string, exchange: Exchange): Promise<Reply | null> {
    const { turn, messages, done, offered, external } = exchange;
    messages.push({ role: "assistant", content, toolCalls: calls });
    const mustAsk = () => external || turn.tools.some((t) => t.untrusted);
    // What needs no permission goes first, so that a question does not leave it undone
    const asks = (call: ToolCall) => Number(offered.includes(call.name) && this.deps.runner.needsPermission(call.name, call.arguments ?? {}, turn, { mustAsk: mustAsk() }));
    let undone = 0;
    let ending: Reply | null = null;
    for (const call of [...calls].sort((a, b) => asks(a) - asks(b))) {
      if (ending) {
        undone++;
        continue;
      }
      const outcome = await this.call(call, offered, turn, mustAsk());
      if (outcome.stop) ending = outcome.reply!;
      else {
        if (outcome.reply) done.push(outcome.reply);
        else undone++;
        messages.push({ role: "tool", toolCallId: call.id, toolName: call.name, content: outcome.output });
      }
    }
    return ending ? joined([...complete(done), ...(undone > 0 ? [LEFT_OUT] : []), ending]) : null;
  }

  /** `reply` tells the user what happened; without it, the call could not be run and `output` tells the model why. */
  private async call(call: ToolCall, offered: readonly string[], turn: Turn, mustAsk: boolean): Promise<{ output: string; reply?: ToolReply; stop?: boolean }> {
    const { tools, runner, logger } = this.deps;
    const tool = offered.includes(call.name) ? tools.get(call.name) : undefined;
    if (!tool) return { output: `Error: la herramienta "${call.name}" no existe. Usa solo las ofrecidas.` };
    const parsed = tool.inputSchema.safeParse(call.arguments ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "datos"}: ${i.message}`).join("; ");
      logger.info("Model sent invalid tool arguments", { tool: call.name, issues });
      return { output: `Error en los datos: ${issues}. Corrígelos o pregunta al usuario lo que falte.` };
    }
    const outcome = await runner.perform(call.name, parsed.data, turn, { mustAsk });
    const acts = tool.riskLevel !== "READ_ONLY";
    const { outcome: _how, result, ...said } = outcome;
    const reply: ToolReply = { ...said, acts, complete: acts || ANSWERS_BY_ITSELF.has(call.name) };
    // A question or a failure ends the turn in the tool's own words, never in the model's
    if (outcome.outcome !== "done" || !result?.success) return { output: "", reply, stop: true };
    return { output: turn.tools.at(-1)!.output, reply };
  }

  private logFailure(e: unknown): void {
    this.deps.logger.error("LLM error", { code: e instanceof LLMError ? e.code : "UNKNOWN", error: (e as Error).message?.slice(0, 200) });
  }

  private finish(text: string, done: ToolReply[], turn: Turn, stream: HeldStream): Reply {
    if (done.length === 0) {
      if (!text) return { text: "No se me ocurrió una respuesta. ¿Me lo dices de otra forma?" };
      if (claimsAction(text, turn.input) || looksLikeCall(text)) return { text: NOT_DONE };
      stream.release(text);
      return { text };
    }
    // What the tools report is the truth; the model only adds what it concludes from their data
    if (!text || claimsAction(text) || looksLikeCall(text) || done.every((r) => r.acts)) return joined(done);
    stream.release(text);
    const sources = done.filter((r) => !r.acts && r.spoken).map((r) => r.text.slice(r.spoken!.length)).join("");
    return joined([...done.filter((r) => r.acts), { text: `${text}${sources}`, spoken: text, usedTool: done.at(-1)!.usedTool! }]);
  }
}

/** Without the raw data that only the model needed. */
function complete(done: readonly ToolReply[]): ToolReply[] {
  return done.filter((r) => r.complete);
}

/** Removes what must not be read aloud: reasoning blocks and markdown marks. */
export function cleanAnswer(content: string): string {
  return content
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .trim();
}

/** Shows the answer as it is written, but holds the start until it is clear that it is really the answer. */
class HeldStream {
  private held = "";
  private open: boolean;

  /** `hold` keeps the start back; `keep` also keeps the rest until the answer has been checked. */
  constructor(
    private readonly turn: Turn,
    hold: boolean,
    private readonly keep: boolean,
  ) {
    this.open = !hold;
  }

  /** Something was already shown, so the answer cannot be replaced by another one. */
  get shown(): boolean {
    return this.open && this.turn.onDelta !== undefined;
  }

  push(delta: string): void {
    if (this.open) {
      this.turn.onDelta?.(delta);
      return;
    }
    this.held += delta;
    // "<think>" and tool calls written as text are not part of the answer
    const isAnswer = !/^\s*[<{[]/.test(this.held) && !looksLikeCall(this.held) && !claimsAction(this.held, this.turn.input) && !UNKNOWN.test(this.held);
    if (!this.keep && this.held.length >= HOLD_CHARS && isAnswer) this.release(this.held);
  }

  /** `text` is what has not been shown yet: the answer already clean, or the part that was held. */
  release(text: string): void {
    if (this.open) return;
    this.open = true;
    if (text) this.turn.onDelta?.(text);
  }
}
