import type { Logger } from "../../logging/index.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { EVTool, ToolResult } from "../../tools/types.js";
import { clockAnswer, clockLocale, clockQuestion } from "../intents/clock.js";
import { addressesIn, comparable } from "./addresses.js";
import { CANCELLED } from "./errors.js";
import type { FoundFile, FoundFiles } from "./foundFiles.js";
import type { ActionGate, GateOptions, GateResult } from "./gate.js";
import type { ConversationHistory } from "./history.js";
import type { AssistantEvent, Reply, Turn } from "./types.js";
import { isUntrusted, outputForModel } from "./untrusted.js";

export interface ToolRunnerDeps {
  tools: ToolRegistry;
  gate: ActionGate;
  history: ConversationHistory;
  foundFiles: FoundFiles;
  logger: Logger;
  emit: (event: AssistantEvent) => void;
  dateFormat: () => { locale: string; timeZone: string };
}

export interface ToolOutcome extends GateResult {
  /** Missing when the tool did not run (question, no permission, unknown tool). */
  result?: ToolResult;
}

/** Shown while a slow tool works (§52). */
const ACTIVITY: Record<string, string> = {
  web_research: "Buscando en internet…",
  web_search: "Buscando en internet…",
  research_and_open: "Buscando en internet…",
  read_webpage: "Leyendo la página…",
  search_files_fuzzy: "Buscando en tus archivos…",
  get_weather: "Consultando el clima…",
  prepare_message: "Abriendo WhatsApp Web…",
  send_message: "Enviando el mensaje…",
};

/** Tools whose answer offers the next step: "¿Quieres que lo envíe?" and then "sí". */
const NEXT_STEP: Record<string, (data: never) => { name: string; args: unknown } | null> = {
  prepare_message: (d: { draftId: string }) => ({ name: "send_message", args: { draftId: d.draftId } }),
  fill_form: () => ({ name: "submit_form", args: {} }),
  search_files_fuzzy: (d: { results: Array<{ fullPath: string }> }) => (d.results.length === 1 ? { name: "open_file", args: { path: d.results[0]!.fullPath } } : null),
  upload_file_to_ai: (d: { target: string }) => ({ name: "send_prompt", args: { target: d.target } }),
};

/** Searches whose results the model may open. The addresses written inside a page do not count. */
const SEARCHES = new Set(["web_search", "web_research"]);

/** Messages written for the log, not for the user. */
const TECHNICAL_ERRORS = new Set(["TOOL_NOT_FOUND", "INVALID_INPUT", "TOOL_EXECUTION_ERROR"]);

/** Runs tools for a user: permission, owner, history and an answer that only says what happened. */
export class ToolRunner {
  constructor(private readonly deps: ToolRunnerDeps) {}

  has(name: string): boolean {
    return this.deps.tools.has(name);
  }

  needsPermission(name: string, args: unknown, turn: Turn, options: GateOptions = {}): boolean {
    const tool = this.deps.tools.get(name);
    return tool !== undefined && this.deps.gate.decide(tool.riskLevel, turn, this.gateOptions(tool, args, turn, options)) === "ask";
  }

  private gateOptions(tool: EVTool, args: unknown, turn: Turn, options: GateOptions): GateOptions {
    const all = { mustAsk: options.mustAsk, unknownAddress: this.contactsUnknown(tool, args, turn) };
    // The tool looks at the disk to answer, so it is only asked when the profile would let the call through
    if (!tool.mustAsk || this.deps.gate.decide(tool.riskLevel, turn, all) !== "allow") return all;
    const input = tool.inputSchema.safeParse(args);
    return input.success && tool.mustAsk(input.data) ? { ...all, mustAsk: true } : all;
  }

  /** True when the call contacts an address that neither the user nor a search gave: it could carry data out (§53). */
  private contactsUnknown(tool: EVTool, args: unknown, turn: Turn): boolean {
    const input = tool.egress ? tool.inputSchema.safeParse(args) : undefined;
    if (!input?.success) return false;
    const known = [...addressesIn(turn.input), ...turn.tools.flatMap((t) => t.links ?? []), ...this.deps.history.knownAddresses(turn.userId)];
    return !known.includes(comparable(tool.egress!(input.data)) ?? "");
  }

  /** Asks for permission if needed and runs the tool. */
  async perform(name: string, args: unknown, turn: Turn, options: GateOptions & { question?: string } = {}): Promise<ToolOutcome> {
    const tool = this.deps.tools.get(name);
    const input = tool?.inputSchema.safeParse(args);
    if (!tool || !input?.success) return { outcome: "denied", text: "No pude hacer eso: me faltan datos o no tengo esa función." };
    let result: ToolResult | undefined;
    const done = await this.deps.gate.perform(
      {
        name,
        args: input.data,
        risk: tool.riskLevel,
        question: options.question ?? questionFor(tool, input.data),
        run: async (t) => {
          const ran = await this.execute(name, input.data, t);
          result = ran.result;
          return ran.reply;
        },
      },
      turn,
      this.gateOptions(tool, input.data, turn, options),
    );
    return { ...done, ...(result ? { result } : {}) };
  }

  /** Runs without asking: only for something the user has just confirmed, or that the gate allowed. */
  async execute(name: string, args: unknown, turn: Turn): Promise<{ result: ToolResult; reply: Reply }> {
    const { tools, logger, emit } = this.deps;
    if (ACTIVITY[name]) emit({ type: "activity", text: ACTIVITY[name], userId: turn.userId });
    const result = await tools.execute(name, args, { userId: turn.userId, signal: turn.signal });
    logger.info("Tool executed", { tool: name, userId: turn.userId, success: result.success, ...(result.success ? {} : { code: result.error.code }) });
    const untrusted = result.success && isUntrusted(name, result.data, turn.userId);
    turn.tools.push({
      name,
      args,
      output: outputForModel(name, result.success ? result.data : { error: result.error.message }, turn.userId),
      untrusted,
      ...(result.success && SEARCHES.has(name) ? { links: linksOf(result.data) } : {}),
    });
    if (!result.success) {
      const technical = TECHNICAL_ERRORS.has(result.error.code);
      const text = turn.signal.aborted ? CANCELLED : technical ? "No pude completar esa acción." : result.error.message;
      return { result, reply: { text } };
    }
    const external = untrusted && tools.get(name)?.riskLevel === "READ_ONLY";
    const described = this.describe(name, result.data, args, turn);
    const offer = this.nextStep(name, result.data, described.text);
    return { result, reply: { ...described, usedTool: name, ...(external ? { external } : {}), ...(offer ? { offer } : {}) } };
  }

  /** What "sí" would do now. The question is only open once the user gets this text, not another one written by the model. */
  private nextStep(name: string, data: unknown, message: string): Reply["offer"] {
    const next = NEXT_STEP[name]?.(data as never);
    if (!next || !this.has(next.name) || !/\?\s*$/.test(message)) return undefined;
    return { toolName: next.name, args: next.args, message, run: async (t) => (await this.execute(next.name, next.args, t)).reply };
  }

  private describe(name: string, data: unknown, args: unknown, turn: Turn): Reply {
    if (name === "get_time") {
      const format = this.deps.dateFormat();
      return { text: clockAnswer(clockQuestion(turn.input) ?? "date", new Date(), { ...format, locale: clockLocale(turn.input, format.locale) }) };
    }
    if (name === "search_files_fuzzy") {
      const found = data as { results: Array<{ name: string; fullPath: string }> };
      return { text: describeFiles(this.deps.foundFiles.remember(turn.userId, found.results)) };
    }
    const tool = this.deps.tools.get(name) as EVTool | undefined;
    const known = data as { summary?: unknown; sources?: Array<{ title: string; url: string }> } | null;
    const text = tool?.describe?.(data, args) ?? (typeof known?.summary === "string" ? known.summary : "Listo.");
    return withSources(text, known?.sources);
  }
}

function linksOf(data: unknown): string[] {
  const { sources, otherResults } = (data ?? {}) as { sources?: unknown; otherResults?: unknown };
  const results = [sources, otherResults].flatMap((list) => (Array.isArray(list) ? (list as Array<{ url?: unknown }>) : []));
  return results.flatMap(({ url }) => (typeof url === "string" ? (comparable(url) ?? []) : []));
}

/** Sources are written on screen; reading addresses aloud helps nobody (§23). */
export function withSources(text: string, sources?: ReadonlyArray<{ title: string; url: string }>): Reply {
  if (!Array.isArray(sources) || sources.length === 0) return { text };
  return { text: `${text}\n\nFuentes:\n${sources.map((s, i) => `${i + 1}. ${s.title} — ${s.url}`).join("\n")}`, spoken: text };
}

function questionFor(tool: EVTool, input: unknown): string {
  try {
    const question = tool.confirmation?.(input);
    if (question) return question;
  } catch {
    // fall through to the generic question
  }
  return `Voy a usar "${tool.name}". ¿Confirmas?`;
}

function describeFiles(files: FoundFile[]): string {
  if (files.length === 0) return "No encontré ningún archivo que coincida. ¿Quieres que busque en otra carpeta o con otro nombre?";
  if (files.length === 1) return `Encontré "${files[0]!.name}" en ${files[0]!.folder}. ¿Lo abro?`;
  const shown = files.slice(0, 3).map((f, i) => `${i + 1}. "${f.name}" en ${f.folder}`).join(", ");
  return `Encontré ${files.length} archivos: ${shown}. ¿Cuál abro?`;
}
