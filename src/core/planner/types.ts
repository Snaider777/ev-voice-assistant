export type TaskStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export interface TaskStep {
  id: string;
  title: string;
  tool?: string; // e.g. "web_search", "browser_search", "prepare_message"
  args?: unknown;
  riskLevel?: string;
  status: TaskStatus;
  result?: unknown;
  error?: string;
  retries?: number;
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
