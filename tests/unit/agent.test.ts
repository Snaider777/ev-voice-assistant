import { describe, it, expect } from "vitest";
import { Agent } from "../../src/core/agent/agent.js";
import { Planner } from "../../src/core/planner/planner.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { createGetTimeTool } from "../../src/tools/builtins.js";
import { PermissionManager } from "../../src/core/permissions/manager.js";
import { createLogger } from "../../src/logging/index.js";
import { z } from "zod";

describe("Agent — TaskContext §37, retries §36", () => {
  it("creates task associated with userId (§37)", () => {
    const logger = createLogger({ debugEnabled: false });
    const tools = new ToolRegistry();
    const pm = new PermissionManager();
    const agent = new Agent({ logger, tools, permissions: pm });
    const planner = new Planner();
    const plan = planner.plan("investiga tres laptops para programación, compara precios y déjame abiertas las páginas.", "alex");
    const ctx = agent.createTask("alex", plan);
    expect(ctx.userId).toBe("alex");
    expect(ctx.taskId).toBeDefined();
    expect(ctx.status).toBe("pending");
    expect(agent.listTasks("alex").length).toBe(1);
    expect(agent.listTasks("sam").length).toBe(0);
  });

  it("executes plan step-by-step with tools", async () => {
    const logger = createLogger({ debugEnabled: false });
    const tools = new ToolRegistry();
    tools.register(createGetTimeTool());
    const pm = new PermissionManager();
    const agent = new Agent({ logger, tools, permissions: pm });
    const plan = { goal: "test", steps: [{ id: "1", title: "get time", tool: "get_time", status: "pending" as const }] };
    const ctx = agent.createTask("alex", plan);
    const res = await agent.execute(ctx.taskId);
    expect(res.status).toBe("completed");
    expect(res.plan.steps[0]!.status).toBe("completed");
  });

  it("retries on failure then succeeds", async () => {
    const logger = createLogger({ debugEnabled: false });
    const tools = new ToolRegistry();
    let attempts = 0;
    const flaky = {
      name: "flaky",
      description: "flaky",
      inputSchema: z.object({}),
      riskLevel: "LOW" as const,
      async execute() {
        attempts++;
        if (attempts < 2) return { success: false as const, tool: "flaky", error: { code: "FAIL", message: "first fail" } };
        return { success: true as const, tool: "flaky", data: { ok: true } };
      },
    };
    tools.register(flaky);
    const pm = new PermissionManager();
    const agent = new Agent({ logger, tools, permissions: pm, maxRetries: 2 });
    const plan = { goal: "flaky test", steps: [{ id: "1", title: "flaky step", tool: "flaky", status: "pending" as const }] };
    const ctx = agent.createTask("alex", plan);
    const res = await agent.execute(ctx.taskId);
    expect(res.status).toBe("completed");
    expect(attempts).toBe(2);
  });

  it("fails gracefully after retries exhausted", async () => {
    const logger = createLogger({ debugEnabled: false });
    const tools = new ToolRegistry();
    const alwaysFail = {
      name: "alwaysFail",
      description: "fail",
      inputSchema: z.object({}),
      riskLevel: "LOW" as const,
      async execute() {
        return { success: false as const, tool: "alwaysFail", error: { code: "FAIL", message: "always" } };
      },
    };
    tools.register(alwaysFail);
    const pm = new PermissionManager();
    const agent = new Agent({ logger, tools, permissions: pm, maxRetries: 1 });
    const plan = { goal: "fail test", steps: [{ id: "1", title: "fail step", tool: "alwaysFail", status: "pending" as const }] };
    const ctx = agent.createTask("alex", plan);
    const res = await agent.execute(ctx.taskId);
    expect(res.status).toBe("failed");
    expect(res.plan.steps[0]!.status).toBe("failed");
  });

  it("cancel prevents execution (§36)", async () => {
    const logger = createLogger({ debugEnabled: false });
    const tools = new ToolRegistry();
    tools.register(createGetTimeTool());
    const pm = new PermissionManager();
    const agent = new Agent({ logger, tools, permissions: pm });
    const plan = { goal: "cancel test", steps: [{ id: "1", title: "step", tool: "get_time", status: "pending" as const }] };
    const ctx = agent.createTask("alex", plan);
    agent.cancel(ctx.taskId, "alex");
    expect(agent.getTask(ctx.taskId)?.status).toBe("cancelled");
    const res = await agent.execute(ctx.taskId);
    expect(res.status).toBe("cancelled");
  });

  it("cancel enforces ownership (§37) FORBIDDEN", () => {
    const logger = createLogger({ debugEnabled: false });
    const tools = new ToolRegistry();
    const pm = new PermissionManager();
    const agent = new Agent({ logger, tools, permissions: pm });
    const plan = { goal: "test", steps: [{ id: "1", title: "s", status: "pending" as const }] };
    const ctx = agent.createTask("alex", plan);
    expect(() => agent.cancel(ctx.taskId, "sam")).toThrow(/FORBIDDEN/);
  });

  it("autonomous low-risk only filters HIGH", async () => {
    const logger = createLogger({ debugEnabled: false });
    const tools = new ToolRegistry();
    tools.register(createGetTimeTool());
    const highTool = {
      name: "send_message",
      description: "high",
      inputSchema: z.object({}),
      riskLevel: "HIGH" as const,
      async execute() {
        return { success: true as const, tool: "send_message", data: {} };
      },
    };
    tools.register(highTool);
    const pm = new PermissionManager();
    const agent = new Agent({ logger, tools, permissions: pm });
    const plan = {
      goal: "mixed",
      steps: [
        { id: "1", title: "low", tool: "get_time", status: "pending" as const },
        { id: "2", title: "high", tool: "send_message", status: "pending" as const },
      ],
    };
    const ctx = await agent.executeAutonomous("alex", plan);
    expect(ctx.plan.steps.length).toBe(1);
    expect(ctx.plan.steps[0]!.tool).toBe("get_time");
    expect(ctx.status).toBe("completed");
  });
});
