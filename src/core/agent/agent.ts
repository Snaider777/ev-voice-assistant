import { randomUUID } from "node:crypto";
import type { Logger } from "../../logging/index.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { PermissionManager } from "../permissions/manager.js";
import type { TaskContext, TaskPlan, TaskStep, TaskStatus } from "../planner/types.js";

export interface AgentOptions {
  logger: Logger;
  tools: ToolRegistry;
  permissions: PermissionManager;
  maxRetries?: number; // per step
}

export class Agent {
  private logger: Logger;
  private tools: ToolRegistry;
  private permissions: PermissionManager;
  private maxRetries: number;
  private tasks = new Map<string, TaskContext>();
  private cancelled = new Set<string>();

  constructor(opts: AgentOptions) {
    this.logger = opts.logger.child("agent");
    this.tools = opts.tools;
    this.permissions = opts.permissions;
    this.maxRetries = opts.maxRetries ?? 1;
  }

  createTask(userId: string, plan: TaskPlan): TaskContext {
    const ctx: TaskContext = {
      taskId: randomUUID(),
      userId,
      startedAt: new Date(),
      status: "pending",
      plan: { goal: plan.goal, steps: plan.steps.map((s) => ({ ...s, status: "pending" as TaskStatus })) },
    };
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

  cancel(taskId: string, userId: string): boolean {
    const ctx = this.tasks.get(taskId);
    if (!ctx) return false;
    if (ctx.userId !== userId) throw new Error(`FORBIDDEN: task ${taskId} belongs to ${ctx.userId}`);
    if (ctx.status === "completed" || ctx.status === "cancelled" || ctx.status === "failed") return false;
    ctx.status = "cancelled";
    this.cancelled.add(taskId);
    // Mark remaining pending steps as cancelled
    for (const s of ctx.plan.steps) if (s.status === "pending" || s.status === "running") s.status = "cancelled";
    this.logger.info("Task cancelled", { taskId, userId });
    return true;
  }

  private isCancelled(taskId: string): boolean {
    return this.cancelled.has(taskId);
  }

  /**
   * Execute plan step-by-step §36.
   * Each step: check permission, execute tool (with retries), handle failure (retry/alternative/ask).
   * Task is associated with userId (§37) — prevents cross-user contamination.
   */
  async execute(taskId: string): Promise<TaskContext> {
    const ctx = this.tasks.get(taskId);
    if (!ctx) throw new Error(`TASK_NOT_FOUND: ${taskId}`);
    if (ctx.status === "cancelled") return ctx;
    ctx.status = "running";

    for (const step of ctx.plan.steps) {
      if (this.isCancelled(taskId)) {
        ctx.status = "cancelled";
        return ctx;
      }
      step.status = "running";
      step.retries = 0;

      // If step has no tool, it's a summary/synthetic step — mark completed directly
      if (!step.tool) {
        step.status = "completed";
        step.result = `Paso "${step.title}" completado (sin herramienta).`;
        continue;
      }

      const tool = this.tools.get(step.tool);
      if (!tool) {
        step.status = "failed";
        step.error = `Tool not found: ${step.tool}`;
        ctx.status = "failed";
        this.logger.warn("Step failed - tool not found", { step: step.title, tool: step.tool });
        // Try alternative? For FASE 8, fail fast
        return ctx;
      }

      // Permission check is done outside Agent for now; Agent respects that tools are already gated.
      // But we still log risk.
      let lastError: string | undefined;
      let succeeded = false;

      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        if (this.isCancelled(taskId)) {
          step.status = "cancelled";
          ctx.status = "cancelled";
          return ctx;
        }
        try {
          const result = await this.tools.execute(step.tool, (step.args ?? {}) as never);
          if (result.success) {
            step.status = "completed";
            step.result = (result as { data: unknown }).data;
            succeeded = true;
            break;
          } else {
            lastError = (result as { error: { message: string } }).error.message;
            step.retries = attempt + 1;
            this.logger.warn("Step attempt failed", { step: step.title, attempt, error: lastError });
            if (attempt < this.maxRetries) await this.delay(10);
          }
        } catch (e) {
          lastError = (e as Error).message;
          step.retries = attempt + 1;
          this.logger.warn("Step exception", { step: step.title, error: lastError });
          if (attempt < this.maxRetries) await this.delay(10);
        }
      }

      if (!succeeded) {
        step.status = "failed";
        step.error = lastError ?? "unknown";
        ctx.status = "failed";
        this.logger.error("Step failed after retries", { step: step.title, error: lastError });
        // Do not silently fail §36 — return with failed status
        return ctx;
      }
    }

    if (!this.isCancelled(taskId)) {
      ctx.status = "completed";
    }
    this.logger.info("Task completed", { taskId, status: ctx.status });
    return ctx;
  }

  /** Autonomous low-risk workflows §36 — only READ_ONLY/LOW without confirmation */
  async executeAutonomous(userId: string, plan: TaskPlan): Promise<TaskContext> {
    // Filter to only low-risk steps
    const lowPlan: TaskPlan = {
      goal: plan.goal,
      steps: plan.steps.filter((s) => {
        if (!s.tool) return true;
        const tool = this.tools.get(s.tool);
        if (!tool) return false;
        return tool.riskLevel === "READ_ONLY" || tool.riskLevel === "LOW";
      }),
    };
    const ctx = this.createTask(userId, lowPlan);
    return this.execute(ctx.taskId);
  }

  private delay(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }
}
