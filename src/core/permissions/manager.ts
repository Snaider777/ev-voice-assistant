import type { RiskLevel, PermissionMode, PermissionProfile } from "./types.js";

export type PermissionDecision = "allow" | "ask" | "deny";

const POLICY: Record<PermissionMode, Record<RiskLevel, PermissionDecision>> = {
  SAFE: {
    READ_ONLY: "allow",
    LOW: "ask",
    MEDIUM: "ask",
    HIGH: "ask",
    CRITICAL: "deny",
  },
  NORMAL: {
    READ_ONLY: "allow",
    LOW: "allow",
    MEDIUM: "ask",
    HIGH: "ask",
    CRITICAL: "deny",
  },
  AUTONOMOUS: {
    READ_ONLY: "allow",
    LOW: "allow",
    MEDIUM: "allow",
    HIGH: "ask",
    // Even autonomous never auto-allows CRITICAL — hard boundary §33
    CRITICAL: "ask",
  },
};

export class PermissionManager {
  canExecute(risk: RiskLevel, profile: PermissionProfile): PermissionDecision {
    const mode = profile.mode;
    const table = POLICY[mode];
    if (!table) throw new Error(`Unknown permission mode: ${mode}`);
    const decision = table[risk];
    if (!decision) throw new Error(`Unknown risk level: ${risk}`);
    return decision;
  }

  /** Returns true if execution may proceed without confirmation */
  isAllowedWithoutConfirmation(risk: RiskLevel, profile: PermissionProfile): boolean {
    return this.canExecute(risk, profile) === "allow";
  }

  /** Returns whether the risk requires explicit confirmation */
  requiresConfirmation(risk: RiskLevel, profile: PermissionProfile): boolean {
    return this.canExecute(risk, profile) === "ask";
  }

  isDenied(risk: RiskLevel, profile: PermissionProfile): boolean {
    return this.canExecute(risk, profile) === "deny";
  }
}
