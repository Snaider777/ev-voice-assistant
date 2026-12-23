import { describe, it, expect, vi } from "vitest";
import { Agent } from "../../src/core/agent/agent.js";
import { PermissionManager } from "../../src/core/permissions/manager.js";
import { Planner } from "../../src/core/planner/planner.js";
import type { TaskStep } from "../../src/core/planner/types.js";
import { createLogger } from "../../src/logging/index.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import type { ToolResult } from "../../src/tools/types.js";
import { fakeTool } from "../helpers/testAssistant.js";

const NORMAL = { mode: "NORMAL" as const };
const failed = (message: string): ToolResult => ({ success: false, tool: "x", error: { code: "FAIL", message } });
const found = (topic: string): ToolResult => ({ success: true, tool: "web_research", data: { summary: `Resumen de ${topic}`, sources: [{ title: topic, url: `https://${topic}.com` }, { title: "2", url: `https://${topic}.com/2` }] } });
const step = (tool: string, extra: Partial<TaskStep> = {}): TaskStep => ({ id: tool, title: tool, kind: "tool", tool, status: "pending", ...extra });

function setup(...fakes: Array<ReturnType<typeof fakeTool>>) {
  const tools = new ToolRegistry();
  for (const { tool } of fakes) tools.register(tool);
  return new Agent({ logger: createLogger({ level: "error" }), tools, permissions: new PermissionManager(), retryDelayMs: 1 });
}

describe("Agent §36 §37", () => {
  it("a task belongs to its user, and its tools run as that user", async () => {
    const tool = fakeTool("list_notes", { risk: "READ_ONLY" });
    const agent = setup(tool);
    const task = agent.createTask("sam", { goal: "x", steps: [step("list_notes")] });
    expect((await agent.execute(task.taskId, { permissions: NORMAL })).status).toBe("completed");
    expect(tool.calls[0]!.userId).toBe("sam");
    expect(agent.listTasks("alex")).toHaveLength(0);
    expect(() => agent.cancel(task.taskId, "alex")).toThrow(/FORBIDDEN/);
    expect(() => agent.approve(task.taskId, "alex")).toThrow(/FORBIDDEN/);
  });

  it("a tool can ask even in AUTONOMOUS", async () => {
    const commit = fakeTool("git_commit", { risk: "MEDIUM", confirmation: "Incluye claves. ¿Lo hago?" });
    commit.tool.mustAsk = () => true;
    const agent = setup(commit);
    const { taskId } = agent.createTask("sam", { goal: "x", steps: [step("git_commit")] });
    expect((await agent.execute(taskId, { permissions: { mode: "AUTONOMOUS" } })).status).toBe("waiting_confirmation");
    expect(commit.calls).toHaveLength(0);
    agent.approve(taskId, "sam");
    expect((await agent.execute(taskId, { permissions: { mode: "AUTONOMOUS" } })).status).toBe("completed");
  });

  it("repeats a failed read, but never an action", async () => {
    let reads = 0;
    const read = fakeTool("read", { risk: "READ_ONLY", result: () => (++reads < 2 ? failed("x") : { success: true, tool: "read", data: {} }) });
    const act = fakeTool("act", { risk: "LOW", result: failed("No pude.") });
    const agent = setup(read, act);
    const task = await agent.execute(agent.createTask("alex", { goal: "x", steps: [step("read"), step("act"), step("read")] }).taskId, { permissions: NORMAL });
    expect(read.calls).toHaveLength(2);
    expect(act.calls).toHaveLength(1);
    expect(task.status).toBe("failed");
    expect(task.plan.steps.map((s) => s.status)).toEqual(["completed", "failed", "cancelled"]);
    expect(task.plan.steps[1]!.message).toBe("No pude.");
  });

  it("stops at a step that needs permission and goes on after yes", async () => {
    const send = fakeTool("send_message", { risk: "HIGH", confirmation: "Voy a enviarlo. ¿Lo envío?" });
    const agent = setup(send);
    const { taskId } = agent.createTask("alex", { goal: "x", steps: [step("send_message")] });
    expect((await agent.execute(taskId, { permissions: NORMAL })).status).toBe("waiting_confirmation");
    expect(agent.waitingStep(taskId)!.message).toBe("Voy a enviarlo. ¿Lo envío?");
    expect(send.calls).toHaveLength(0);
    // Running it again without an answer still waits
    expect((await agent.execute(taskId, { permissions: NORMAL })).status).toBe("waiting_confirmation");
    agent.approve(taskId, "alex");
    expect((await agent.execute(taskId, { permissions: NORMAL })).status).toBe("completed");
    expect(send.calls).toHaveLength(1);
  });

  it("without the owner's permissions, anything above reading waits", async () => {
    const open = fakeTool("open_tab");
    const agent = setup(open);
    const { taskId } = agent.createTask("alex", { goal: "x", steps: [step("open_tab")] });
    expect((await agent.execute(taskId)).status).toBe("waiting_confirmation");
    expect(open.calls).toHaveLength(0);
  });

  it("cancelling aborts the tool that is running", async () => {
    const slow = fakeTool("slow", { risk: "READ_ONLY", result: (_i, context) => new Promise((resolve) => context!.signal!.addEventListener("abort", () => resolve(failed("cancelado")))) });
    const after = fakeTool("after");
    const agent = setup(slow, after);
    const { taskId } = agent.createTask("alex", { goal: "x", steps: [step("slow"), step("after")] });
    const run = agent.execute(taskId, { permissions: NORMAL });
    await vi.waitFor(() => expect(slow.calls).toHaveLength(1));
    expect(agent.cancel(taskId, "alex")).toBe(true);
    expect((await run).status).toBe("cancelled");
    expect(after.calls).toHaveLength(0);
    expect(agent.cancel(taskId, "alex")).toBe(false);
  });

  it("researches each item, compares what it found and opens one page of each", async () => {
    const research = fakeTool("web_research", { risk: "READ_ONLY", result: (input) => found((input as { query: string }).query) });
    const tabs = fakeTool("open_tabs");
    const agent = setup(research, tabs);
    const plan = new Planner().plan("investiga React y Vue, compáralos y déjame abiertas las páginas")!;
    const synthesize = vi.fn(async () => "React tiene más empleo.");
    const task = await agent.execute(agent.createTask("alex", plan).taskId, { permissions: NORMAL, synthesize });
    expect(task.status).toBe("completed");
    expect(synthesize).toHaveBeenCalledWith(plan.goal, [expect.objectContaining({ summary: "Resumen de React" }), expect.objectContaining({ summary: "Resumen de Vue" })], expect.anything());
    expect(tabs.calls[0]!.input).toEqual({ urls: ["https://React.com", "https://Vue.com"] });
  });

  it("one failed search does not lose the others, and nothing is invented when all fail", async () => {
    const research = fakeTool("web_research", { risk: "READ_ONLY", result: (input) => ((input as { query: string }).query === "Vue" ? failed("Sin resultados.") : found("React")) });
    const agent = setup(research);
    const plan = new Planner().plan("investiga React y Vue y compáralos")!;
    const task = await agent.execute(agent.createTask("alex", plan).taskId, { permissions: NORMAL, synthesize: async () => "Solo encontré React." });
    expect(task.plan.steps.map((s) => s.status)).toEqual(["completed", "failed", "completed"]);

    const none = setup(fakeTool("web_research", { risk: "READ_ONLY", result: failed("Sin conexión.") }));
    const lost = await none.execute(none.createTask("alex", plan).taskId, { permissions: NORMAL, synthesize: async () => "inventado" });
    expect(lost.status).toBe("failed");
    expect(lost.plan.steps.at(-1)!.result).toBeUndefined();
  });
});
