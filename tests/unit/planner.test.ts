import { describe, it, expect } from "vitest";
import { parseResearchGoal, Planner } from "../../src/core/planner/planner.js";

const planner = new Planner();
const shape = (goal: string) => planner.plan(goal)?.steps.map((s) => (s.kind === "tool" ? (s.args as { query: string }).query : s.kind)) ?? null;

describe("Planner §36", () => {
  it("turns the request into searches, a comparison and the pages", () => {
    expect(shape("EV, investiga tres laptops para programación, compara precios y déjame abiertas las páginas.")).toEqual([
      "laptops para programación",
      "precios laptops para programación",
      "compare",
      "open_sources",
    ]);
    expect(parseResearchGoal("investiga tres laptops para programación, compara precios y déjame abiertas las páginas")!.count).toBe(3);
  });

  it("uses what the user asked for, never a fixed topic", () => {
    expect(shape("investiga React, Vue y Svelte y compáralos")).toEqual(["React", "Vue", "Svelte", "compare"]);
    expect(shape("compara los precios de iPhone 17 y Galaxy S26")).toEqual(["iPhone 17 precios", "Galaxy S26 precios", "compare"]);
    expect(shape("busca hoteles en Madrid y déjame abiertas las páginas")).toEqual(["hoteles en Madrid", "open_sources"]);
    expect(shape("busca recetas de pan y abre la primera")).toEqual(["recetas de pan", "open_sources"]);
    expect(shape("investiga laptops para estudiar y trabajar, compara precios")![0]).toBe("laptops para estudiar y trabajar");
  });

  it("leaves everything else to the model", () => {
    for (const text of [
      "hola EV, ¿cómo estás?",
      "investiga energía solar",
      "compara Docker con Kubernetes",
      "investiga tres opciones y compáralas", // three options of what?
      "¿cómo comparo dos archivos en Linux?",
      "abre las páginas de ayer",
    ]) {
      expect(planner.isMultiStep(text), text).toBe(false);
      expect(planner.plan(text), text).toBeNull();
    }
  });
});
