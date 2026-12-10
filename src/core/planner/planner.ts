import { randomUUID } from "node:crypto";
import type { TaskPlan, TaskStep, TaskStatus } from "./types.js";

export class Planner {
  /**
   * Heuristic planner for FASE 8 §36.
   * Detects multi-step intents and returns a TaskPlan.
   * Real LLM planner would be injected later; this keeps tests deterministic.
   */
  plan(goal: string, userId: string): TaskPlan {
    const lower = goal.toLowerCase();
    const steps: TaskStep[] = [];

    // Example: "investiga tres laptops para programación, compara precios y déjame abiertas las páginas."
    if (/investiga\s+tres\s+laptops/i.test(goal) || (/investiga/i.test(goal) && /laptops/i.test(goal) && /compara/i.test(goal))) {
      steps.push(
        { id: randomUUID(), title: "Buscar laptops para programación", tool: "web_search", args: { query: "laptops para programación 2024 comparativa" }, status: "pending" as TaskStatus },
        { id: randomUUID(), title: "Comparar precios y specs", tool: "web_search", args: { query: "comparativa precios laptops programación" }, status: "pending" as TaskStatus },
        { id: randomUUID(), title: "Abrir páginas de las 3 mejores opciones", tool: "browser_search", args: { query: "laptops programación comprar" }, status: "pending" as TaskStatus },
        { id: randomUUID(), title: "Resumir comparativa", status: "pending" as TaskStatus }
      );
      return { goal, steps };
    }

    // Generic multi-step: "busca X, compara y abre"
    if (/busca/i.test(goal) && /compara/i.test(goal)) {
      steps.push(
        { id: randomUUID(), title: "Buscar información", tool: "web_search", args: { query: goal.slice(0, 80) }, status: "pending" },
        { id: randomUUID(), title: "Comparar resultados", status: "pending" },
        { id: randomUUID(), title: "Abrir páginas relevantes", tool: "browser_search", args: { query: goal.slice(0, 60) }, status: "pending" }
      );
      return { goal, steps };
    }

    // Shopping research: "investiga tres opciones y compáralas"
    if (/investiga\s+tres\s+opciones/i.test(goal) || /shopping research/i.test(goal)) {
      steps.push(
        { id: randomUUID(), title: "Buscar 3 opciones", tool: "web_search", args: { query: goal }, status: "pending" },
        { id: randomUUID(), title: "Comparar opciones", status: "pending" },
        { id: randomUUID(), title: "Abrir tabs para revisión", tool: "open_tab", status: "pending" }
      );
      return { goal, steps };
    }

    // Fallback: single step (not multi-step) — caller can treat as simple
    steps.push({ id: randomUUID(), title: goal.slice(0, 80), status: "pending" });
    return { goal, steps };
  }

  isMultiStep(goal: string): boolean {
    const lower = goal.toLowerCase();
    return /investiga.*compara|compara.*precios|déjame abiertas|tres laptops|tres opciones|multi-step/i.test(lower) || this.plan(goal, "test").steps.length > 1;
  }
}
