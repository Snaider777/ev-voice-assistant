export const RiskLevelValues = ["READ_ONLY", "LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;
export type RiskLevel = (typeof RiskLevelValues)[number];

export const PermissionModeValues = ["SAFE", "NORMAL", "AUTONOMOUS"] as const;
export type PermissionMode = (typeof PermissionModeValues)[number];

export interface PermissionProfile {
  mode: PermissionMode;
}
