import type { RiskLevel } from "../core/permissions/types.js";
import { z } from "zod";

export interface ToolResultSuccess<T = unknown> {
  success: true;
  data: T;
  tool: string;
}

export interface ToolResultError {
  success: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
  tool: string;
}

export type ToolResult<T = unknown> = ToolResultSuccess<T> | ToolResultError;

export interface EVTool<I = unknown, O = unknown> {
  name: string;
  description: string;
  inputSchema: z.ZodType<I>;
  riskLevel: RiskLevel;
  execute(input: I): Promise<ToolResult<O>>;
}

// Re-export RiskLevel for convenience
export type { RiskLevel } from "../core/permissions/types.js";
