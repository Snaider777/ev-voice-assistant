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

/** Who asked for the call and how to cancel it. Tools that touch user-owned data must use `userId`, never the active session (§37). */
export interface ToolContext {
  userId: string | null;
  signal?: AbortSignal;
}

export interface EVTool<I = unknown, O = unknown> {
  name: string;
  description: string;
  inputSchema: z.ZodType<I>;
  riskLevel: RiskLevel;
  /** One-line question shown before running, e.g. "Voy a borrar notas.txt. ¿Lo borro?" (§34). */
  confirmation?(input: I): string;
  /** True when this call must be asked about even in AUTONOMOUS mode, e.g. a commit with files that may be private. */
  mustAsk?(input: I): boolean;
  /** Address that the call contacts. After external text, one that the user did not give is asked first (§53). */
  egress?(input: I): string;
  /** Natural Spanish sentence describing a successful result, so EV only says what really happened. */
  describe?(output: O, input: I): string;
  execute(input: I, context?: ToolContext): Promise<ToolResult<O>>;
}

// Re-export RiskLevel for convenience
export type { RiskLevel } from "../core/permissions/types.js";
