import { describe, it, expect } from "vitest";
import { Planner } from "../../src/core/planner/planner.js";

describe("Planner §36", () => {
  it("detects multi-step for laptops example", () => {
    const p = new Planner();
    const goal = "EV, investiga tres laptops para programación, compara precios y déjame abiertas las páginas.";
    expect(p.isMultiStep(goal)).toBe(true);
    const plan = p.plan(goal, "alex");
    expect(plan.steps.length).toBe(4);
    expect(plan.steps[0]!.tool).toBe("web_search");
    expect(plan.steps[2]!.tool).toBe("browser_search");
  });

  it("single step for simple", () => {
    const p = new Planner();
    const goal = "hola EV, ¿cómo estás?";
    expect(p.isMultiStep(goal)).toBe(false);
    const plan = p.plan(goal, "alex");
    expect(plan.steps.length).toBe(1);
  });

  it("shopping research generates 3 steps", () => {
    const p = new Planner();
    const plan = p.plan("investiga tres opciones y compáralas", "sam");
    expect(plan.steps.length).toBe(3);
  });
});
