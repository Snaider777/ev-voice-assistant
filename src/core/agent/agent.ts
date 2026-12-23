import { randomUUID } from "node:crypto";
import type { Logger } from "../../logging/index.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { ToolResult } from "../../tools/types.js";
import type { PermissionManager } from "../permissions/manager.js";
import type { TaskContext, TaskPlan, TaskStatus, TaskStep } from "../planner/types.js";
import type { AgentOptions, ExecuteOptions, Finding } from "./types.js";

export type { AgentOptions } from "./types.js";

const FINISHED = new Set(["completed", "failed", "cancelled"]);
const MAX_TASKS_PER_USER = 20;

/** Runs plans step by step. A task belongs to the user who asked for it, and so do its tools (§37). */
export class Agent {
  private readonly logger: Logger;
  private readonly tools: ToolRegistry;
  private readonly permissions: PermissionManager;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly tasks = new Map<string, TaskContext>();
  private readonly controllers = new Map<string, AbortController>();

  constructor(opts: AgentOptions) {
    this.logger = opts.logger.child("agent");
    this.tools = opts.tools;
    this.permissions = opts.permissions;
    this.maxRetries = opts.maxRetries ?? 1;
    this.retryDelayMs = opts.retryDelayMs ?? 300;
  }

  createTask(userId: string, plan: TaskPlan): TaskContext {
    const ctx: TaskContext = {
      taskId: randomUUID(),
      userId,
      startedAt: new Date(),
      status: "pending",
      plan: { goal: plan.goal, steps: plan.steps.map((s) => ({ ...s, status: "pending" })) },
    };
    const old = this.listTasks(userId).filter((t) => FINISHED.has(t.status));
    for (const t of old.slice(0, Math.max(0, old.length - MAX_TASKS_PER_USER + 1))) this.tasks.delete(t.taskId);
    this.tasks.set(ctx.taskId, ctx);
    return ctx;
  }

  getTask(taskId: string): TaskContext | undefined {
    return this.tasks.get(taskId);
  }

  listTasks(userId?: string): TaskContext[] {
    const all = [...this.tasks.values()];
    return userId ? all.filter((t) => t.userId === userId) : all;
  }

  /** Tasks that can still be cancelled. */
  activeTasks(userId: string): TaskContext[] {
    return this.listTasks(userId).filter((t) => !FINISHED.has(t.status));
  }

  /** Stops the task and the tool that is running. */
  cancel(taskId: string, userId: string): boolean {
    const ctx = this.owned(taskId, userId);
    if (!ctx || FINISHED.has(ctx.status)) return false;
    ctx.status = "cancelled";
    for (const s of ctx.plan.steps) if (!FINISHED.has(s.status)) s.status = "cancelled";
    this.controllers.get(taskId)?.abort();
    this.logger.info("Task cancelled", { taskId, userId });
    return true;
  }

  /** The owner said yes to the step that was waiting. Call `execute` again to go on. */
  approve(taskId: string, userId: string): boolean {
    const step = this.owned(taskId, userId)?.plan.steps.find((s) => s.status === "waiting_confirmation");
    if (!step) return false;
    step.approved = true;
    step.status = "pending";
    return true;
  }

  /** The step that needs permission, with its question in `message`. */
  waitingStep(taskId: string): TaskStep | undefined {
    return this.tasks.get(taskId)?.plan.steps.find((s) => s.status === "waiting_confirmation");
  }

  /** What the research steps of a task found. */
  findings(taskId: string): Finding[] {
    return (this.tasks.get(taskId)?.plan.steps ?? []).flatMap((s) => {
      const data = s.status === "completed" && s.kind === "tool" ? (s.result as Partial<Finding> | undefined) : undefined;
      return typeof data?.summary === "string" ? [{ title: s.title, summary: data.summary, sources: Array.isArray(data.sources) ? data.sources : [] }] : [];
    });
  }

  /** Runs the pending steps. Stops at a step that needs permission, and goes on after `approve`. */
  async execute(taskId: string, options: ExecuteOptions = {}): Promise<TaskContext> {
    const ctx = this.tasks.get(taskId);
    if (!ctx) throw new Error(`TASK_NOT_FOUND: ${taskId}`);
    if (FINISHED.has(ctx.status)) return ctx;

    const controller = new AbortController();
    this.controllers.set(taskId, controller);
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    ctx.status = "running";
    try {
      for (const step of ctx.plan.steps) {
        if (FINISHED.has(step.status)) continue;
        if (signal.aborted) break;
        step.status = "running";
        options.onStep?.(step);
        const status = await this.runStep(ctx, step, signal, options);
        if (status === "waiting_confirmation") {
          ctx.status = "waiting_confirmation";
          return ctx;
        }
        if (status === "failed" && !canGoOn(ctx, step)) {
          for (const s of ctx.plan.steps) if (s.status === "pending") s.status = "cancelled";
          ctx.status = "failed";
          return ctx;
        }
      }
      if (signal.aborted) this.cancel(taskId, ctx.userId);
      else ctx.status = ctx.plan.steps.some((s) => s.status === "completed") ? "completed" : "failed";
      this.logger.info("Task finished", { taskId, userId: ctx.userId, status: ctx.status });
      return ctx;
    } finally {
      this.controllers.delete(taskId);
    }
  }

  private async runStep(ctx: TaskContext, step: TaskStep, signal: AbortSignal, options: ExecuteOptions): Promise<TaskStatus> {
    if (step.kind === "compare") return this.compare(ctx, step, signal, options);
    const call = step.kind === "open_sources" ? this.openCall(ctx, step) : { name: step.tool ?? "", args: step.args ?? {} };
    if (!call) return fail(step, "No encontré páginas para abrir.");
    const tool = this.tools.get(call.name);
    if (!tool) return fail(step, "Me falta la función para hacer ese paso.");
    step.riskLevel = tool.riskLevel;

    const decision = options.permissions
      ? this.permissions.canExecute(tool.riskLevel, options.permissions)
      : tool.riskLevel === "READ_ONLY"
        ? "allow"
        : "ask";
    if (decision === "deny") return fail(step, "Eso no está permitido en tu perfil.");
    if ((decision === "ask" || tool.mustAsk?.(call.args)) && !step.approved) {
      step.status = "waiting_confirmation";
      step.message = tool.confirmation?.(call.args) ?? `Voy a ${step.title.charAt(0).toLowerCase()}${step.title.slice(1)}. ¿Sigo?`;
      return step.status;
    }

    // Repeating an action could do it twice; repeating a read cannot
    const attempts = tool.riskLevel === "READ_ONLY" ? this.maxRetries + 1 : 1;
    let result: ToolResult | undefined;
    for (step.attempts = 1; ; step.attempts++) {
      result = await this.tools.execute(call.name, call.args, { userId: ctx.userId, signal });
      if (result.success || signal.aborted || step.attempts >= attempts) break;
      this.logger.warn("Step attempt failed", { step: step.title, attempt: step.attempts, code: result.error.code });
      await new Promise((r) => setTimeout(r, this.retryDelayMs));
    }
    if (signal.aborted) return (step.status = "cancelled");
    if (!result.success) return fail(step, result.error.code === "TOOL_EXECUTION_ERROR" ? "No pude completar ese paso." : result.error.message);
    step.status = "completed";
    step.result = result.data;
    const described = tool.describe?.(result.data, call.args);
    if (described) step.message = described;
    return step.status;
  }

  private async compare(ctx: TaskContext, step: TaskStep, signal: AbortSignal, options: ExecuteOptions): Promise<TaskStatus> {
    const findings = this.findings(ctx.taskId);
    if (findings.length === 0) return fail(step, "No encontré información para comparar.");
    if (!options.synthesize) return fail(step, "No tengo un modelo para comparar los resultados.");
    try {
      const text = await options.synthesize(ctx.plan.goal, findings, signal);
      if (!text.trim()) return fail(step, "No pude redactar la comparación.");
      step.result = text;
      return (step.status = "completed");
    } catch (e) {
      if (signal.aborted) return (step.status = "cancelled");
      this.logger.warn("Comparison failed", { error: (e as Error).message?.slice(0, 160) });
      return fail(step, "No pude redactar la comparación porque el modelo no respondió.");
    }
  }

  /** One page of each search first, then the second of each, until `count`. */
  private openCall(ctx: TaskContext, step: TaskStep): { name: string; args: unknown } | null {
    const lists = this.findings(ctx.taskId).map((f) => f.sources.map((s) => s.url).filter((url) => /^https?:\/\//i.test(url)));
    const longest = Math.max(0, ...lists.map((l) => l.length));
    const ordered = Array.from({ length: longest }, (_, i) => lists.flatMap((l) => (l[i] ? [l[i]!] : []))).flat();
    const urls = [...new Set(ordered)].slice(0, step.count ?? 3);
    return urls.length > 0 ? { name: "open_tabs", args: { urls } } : null;
  }

  private owned(taskId: string, userId: string): TaskContext | undefined {
    const ctx = this.tasks.get(taskId);
    if (ctx && ctx.userId !== userId) throw new Error(`FORBIDDEN: task ${taskId} belongs to another user`);
    return ctx;
  }
}

function fail(step: TaskStep, message: string): TaskStatus {
  step.message = message;
  return (step.status = "failed");
}

/** One failed search does not stop the others, and a failed comparison does not stop opening the pages. */
function canGoOn(ctx: TaskContext, step: TaskStep): boolean {
  if (step.kind === "compare") return true;
  if (step.kind !== "tool" || step.riskLevel !== "READ_ONLY") return false;
  const reads = ctx.plan.steps.filter((s) => s.kind === "tool");
  return reads.some((s) => s !== step && s.status !== "failed" && s.status !== "cancelled");
}
