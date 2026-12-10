import { describe, it, expect } from "vitest";
import { PermissionManager } from "../../src/core/permissions/manager.js";
import type { RiskLevel, PermissionMode } from "../../src/core/permissions/types.js";

describe("PermissionManager", () => {
  const pm = new PermissionManager();

  const cases: Array<[PermissionMode, RiskLevel, string]> = [
    ["SAFE", "READ_ONLY", "allow"],
    ["SAFE", "LOW", "ask"],
    ["SAFE", "MEDIUM", "ask"],
    ["SAFE", "HIGH", "ask"],
    ["SAFE", "CRITICAL", "deny"],
    ["NORMAL", "READ_ONLY", "allow"],
    ["NORMAL", "LOW", "allow"],
    ["NORMAL", "MEDIUM", "ask"],
    ["NORMAL", "HIGH", "ask"],
    ["NORMAL", "CRITICAL", "deny"],
    ["AUTONOMOUS", "READ_ONLY", "allow"],
    ["AUTONOMOUS", "LOW", "allow"],
    ["AUTONOMOUS", "MEDIUM", "allow"],
    ["AUTONOMOUS", "HIGH", "ask"],
    ["AUTONOMOUS", "CRITICAL", "ask"], // never allow without hard boundary
  ];

  for (const [mode, risk, expected] of cases) {
    it(`${mode} + ${risk} => ${expected}`, () => {
      expect(pm.canExecute(risk, { mode })).toBe(expected);
    });
  }

  it("per-user mode differs", () => {
    // Alex NORMAL can do LOW without confirmation, Sam SAFE cannot
    expect(pm.isAllowedWithoutConfirmation("LOW", { mode: "NORMAL" })).toBe(true);
    expect(pm.isAllowedWithoutConfirmation("LOW", { mode: "SAFE" })).toBe(false);
  });

  it("AUTONOMOUS still requires confirmation for HIGH/CRITICAL", () => {
    expect(pm.requiresConfirmation("HIGH", { mode: "AUTONOMOUS" })).toBe(true);
    expect(pm.requiresConfirmation("CRITICAL", { mode: "AUTONOMOUS" })).toBe(true);
    expect(pm.isDenied("CRITICAL", { mode: "SAFE" })).toBe(true);
    expect(pm.isDenied("CRITICAL", { mode: "AUTONOMOUS" })).toBe(false);
  });
});
