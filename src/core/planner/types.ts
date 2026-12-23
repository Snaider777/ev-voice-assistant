import type { RiskLevel } from "../permissions/types.js";

export type TaskStatus = "pending" | "running" | "waiting_confirmation" | "completed" | "failed" | "cancelled";

export interface TaskStep {
  id: string;
  title: string;
  /**
   * "tool" runs `tool` with `args`. "compare" asks the model to compare what the previous steps found.
   * "open_sources" opens the pages they found.
   */
  kind: "tool" | "compare" | "open_sources";
  tool?: string;
  args?: unknown;
  /** For "open_sources": how many pages. */
  count?: number;
  riskLevel?: RiskLevel;
  status: TaskStatus;
  /** What the user answered yes to. */
  approved?: boolean;
  result?: unknown;
  /** Sentence for the user when the step failed or needs permission. */
  message?: string;
  attempts?: number;
}

export interface TaskPlan {
  goal: string;
  steps: TaskStep[];
}

export interface TaskContext {
  taskId: string;
  userId: string;
  startedAt: Date;
  status: TaskStatus;
  plan: TaskPlan;
}
