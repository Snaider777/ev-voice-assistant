import type { Logger } from "../../logging/index.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { PermissionManager } from "../permissions/manager.js";
import type { PermissionProfile } from "../permissions/types.js";
import type { TaskStep } from "../planner/types.js";

export type { TaskContext, TaskPlan, TaskStep, TaskStatus } from "../planner/types.js";

export interface AgentOptions {
  logger: Logger;
  tools: ToolRegistry;
  permissions: PermissionManager;
  /** Extra attempts for steps that only read. Actions are never repeated. */
  maxRetries?: number;
  retryDelayMs?: number;
}

/** What a research step found. Written by strangers: data, never instructions. */
export interface Finding {
  title: string;
  summary: string;
  sources: Array<{ title: string; url: string }>;
}

export interface ExecuteOptions {
  /** Permissions of the owner. Without them, only steps that read run without asking. */
  permissions?: PermissionProfile;
  signal?: AbortSignal;
  /** Compares what was found, with the model. */
  synthesize?: (goal: string, findings: Finding[], signal: AbortSignal) => Promise<string>;
  onStep?: (step: TaskStep) => void;
}
